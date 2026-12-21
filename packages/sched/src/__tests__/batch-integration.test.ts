/**
 * Integration tests for #523's batch dispatch: REAL spawned fake-agent
 * processes (one per member, one per tail step), a REAL scratch git repo for
 * batch-setup's `git branch`/`push`/`worktree add`, and file-backed ground
 * truth standing in for `ai-dossier runstate` / `gh` — mirroring
 * `integration.test.ts`'s existing harnesses (`tailHarness`,
 * `fileTailGroundTruth`) at batch granularity. No LLM calls anywhere.
 *
 * Covers the issue's required scenarios (AC7): a 3-member happy path through
 * to `done`, one member evicted (batch still ships with the survivors), and a
 * dissolve (>⅓ evicted, no ship).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// #613: not part of the package's public `index.ts` surface — imported
// directly because the regression test below must call it twice against one
// stale `BatchEntry` snapshot, a condition the public `runBatchTick`/
// `resumeBlockedGate` entry points cannot reproduce (both always read state
// fresh from the store).
import {
  type BatchTickResult,
  evictMemberAndContinue,
  MAX_LAND_PUSH_RETRIES,
  memberBranchFor,
  memberDispatchModeFor,
  // #834: same test-only rationale as the other direct `batch-dispatch`
  // imports here — isolates `member_runs[]` tests from the terminal-batch
  // safety net, which reaches a non-kept batch's runs first inside
  // `runBatchTick` (a kept batch's it leaves alone, #855).
  reconcileKeptWorktrees,
  reconcileStaleBlockedBatches,
  // #1284: the fork-point resolver, exercised directly against a separate
  // clone (the pool-claim shape the live engine cannot reproduce here).
  resolveMemberForkPoint,
  tailMembersRefusal,
} from '../batch-dispatch';
import { batchMemberLogPath } from '../dispatch';
import {
  abandonBatch,
  assignToIdleSlot,
  attachBatchPr,
  type BatchDispatchDeps,
  type BatchSuiteContext,
  buildStatusReport,
  type CapabilityGateContext,
  type CapabilityGateResult,
  createBatch,
  createEmptyState,
  createExecFn,
  createSpawnDeps,
  type EngineDeps,
  type EnqueueInput,
  type ExecFn,
  enqueueEntries,
  findBatch,
  type GroundTruth,
  type GroundTruthMilestone,
  type IssueCloseTruth,
  JOURNAL_DEDUP_REANNOUNCE_TICKS,
  Journal,
  KILL_ESCALATION_MS,
  MAX_BATCH_AGENT_RESPAWNS,
  type PrTruth,
  parseMergedPrListJson,
  parsePreambleLine,
  patchBatch,
  patchSlot,
  procStatFields,
  readJsonl,
  requeueParkedMember,
  resolveDispatch,
  resumeBlockedGate,
  resumeLandedBatch,
  resumeUnkillableBatch,
  runBatchTick,
  runnableUnits,
  type SchedConfig,
  type SchedState,
  SchedStore,
  type SpawnDeps,
  type SuiteResult,
  schedRunsLogPath,
  setPaused,
  stopBatch,
  stopIssue,
  tick,
  transitionBatch,
  transitionIssue,
  transitionSlot,
  validateState,
} from '../index';
// Same rationale as the `evictMemberAndContinue` import above: a test-only
// path builder, not part of the package's public `index.ts` surface.
import type { MergeMechanism } from '../merge-mechanism';
import { writeApiErrorLog, writeToolUseLog } from './helpers/dispatch-log';
import { stubGroundTruth } from './helpers/ground-truth';
import { issueCloseTruth } from './helpers/issue-close-truth';
import { memberRun } from './helpers/member-run';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const FAKE_AGENT = path.join(FIXTURES, 'fake-agent.mjs');

const dirs: string[] = [];
const procsToKill: number[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of procsToKill.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already dead
    }
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Wait (bounded) until a real pid is dead — fake agents exit on their own. */
/** Poll `pred` every 50 ms until it holds or `ms` elapses; returns its final value. */
async function waitUntil(pred: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pred();
}

async function waitUntilDead(
  spawnDeps: { isAlive: (pid: number) => boolean },
  pid: number,
  ms = 10_000
): Promise<boolean> {
  return waitUntil(() => !spawnDeps.isAlive(pid), ms);
}

/**
 * File-backed ground truth for batch tests: milestones (member AND anchor —
 * both are just issue numbers) live at `<issue>.json`, PR states at
 * `<pr>.pr.json`. Mirrors `integration.test.ts`'s `fileTailGroundTruth`.
 */
function fileBatchGroundTruth(dir: string): GroundTruth {
  const readJson = (file: string): unknown | undefined => {
    const p = path.join(dir, file);
    if (!fs.existsSync(p)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return undefined;
    }
  };
  return stubGroundTruth({
    // #768: an issue's closure record lives at `<issue>.issue.json`; absent =
    // unreachable, so every pre-#768 test (which writes none) sees the anchor
    // pass and the members-closed evidence stay inert.
    issueCloseTruth: (issue) => {
      const raw = readJson(`${issue}.issue.json`);
      if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
      return raw as IssueCloseTruth;
    },
    latestMilestone: (issue) => {
      const raw = readJson(`${issue}.json`);
      if (raw === undefined || raw === null || typeof raw !== 'object') return null;
      const m = raw as {
        phase: string;
        status: string;
        run: string;
        at: string;
        keys?: Record<string, string>;
      };
      return { phase: m.phase, status: m.status, run: m.run, at: m.at, keys: m.keys ?? {} };
    },
    prState: (pr) => {
      const raw = readJson(`${pr}.pr.json`);
      if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
      const t = raw as Partial<PrTruth>;
      if (t.state !== 'OPEN' && t.state !== 'MERGED' && t.state !== 'CLOSED') return undefined;
      return {
        state: t.state,
        mergedAt: t.mergedAt ?? null,
        mergeable: t.mergeable ?? 'MERGEABLE',
        blocked: t.blocked ?? false,
      };
    },
    // #789: `<branch-slug>.merged-prs.json` holds the raw `gh pr list --state
    // merged` candidate array (`setMergedPrsTruth` below writes it) — parsed
    // with the SAME production parser `createExecGroundTruth` uses, so a
    // fixture bug and a prod bug would show up identically. No fixture file
    // at all = unreachable (undefined), matching every other fixture here —
    // most tests never call `setMergedPrsTruth` and must see the pre-#789
    // behavior (this signal never fires).
    mergedPrForBranch: (branch, base, createdAtOrAfter) => {
      const raw = readJson(`merged-prs.${mergedPrFixtureSlug(branch)}.json`);
      if (raw === undefined) return undefined;
      return parseMergedPrListJson(JSON.stringify(raw), branch, base, createdAtOrAfter);
    },
  });
}

/** Filesystem-safe form of a branch name for the `mergedPrForBranch` fixture file. */
function mergedPrFixtureSlug(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Write the `gh pr list --state merged` fixture `mergedPrForBranch` reads for `branch` (#789). */
function setMergedPrsTruth(
  truthDir: string,
  branch: string,
  prs: Array<{
    number: number;
    headRefName?: string;
    baseRefName?: string;
    isCrossRepository?: boolean;
    mergedAt?: string | null;
    createdAt?: string;
  }>
): void {
  fs.writeFileSync(
    path.join(truthDir, `merged-prs.${mergedPrFixtureSlug(branch)}.json`),
    JSON.stringify(prs)
  );
}

/** A scratch repo (bare origin + main worktree) with one pushed commit — batch-setup's real `git` target. */
function scratchRepo(): string {
  const gitRoot = tmpDir('sched-batch-git-');
  const bare = path.join(gitRoot, 'origin.git');
  const work = path.join(gitRoot, 'work');
  fs.mkdirSync(bare);
  fs.mkdirSync(work);
  const git = (args: string[], cwd: string) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git(['init', '--bare', '--initial-branch=main', bare], gitRoot);
  git(['init', '--initial-branch=main', '.'], work);
  git(['config', 'user.email', 'sched@test'], work);
  git(['config', 'user.name', 'sched test'], work);
  git(['remote', 'add', 'origin', bare], work);
  fs.writeFileSync(path.join(work, 'README.md'), 'scratch\n');
  git(['add', '.'], work);
  git(['commit', '-m', 'init'], work);
  git(['push', '-u', 'origin', 'main'], work);
  return work;
}

/** Read-only git probe used by the #677 member-worktree tests (and reusable by any test that needs a `git` answer as a string). */
function gitAt(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** `git add . && git commit -m <message> && git push origin main` against a `scratchRepo()`'s `work` dir — shared tail every seeder function below repeats otherwise. */
function commitAllAndPush(work: string, message: string): void {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git(['add', '.']);
  git(['commit', '-m', message]);
  git(['push', 'origin', 'main']);
}

/** The authenticated gh user the fake `gh api user` reports (#768). */
const FAKE_GH_LOGIN = 'sched-bot';

/** An issue's comments in the fake GitHub, with their authors (#768). */
function readComments(dir: string, issue: number): Array<{ author: string; body: string }> {
  const file = path.join(dir, `${issue}.comments.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

/**
 * AC5 (#562): a scratch repo seeded with a REAL `.dossier/automation/manifest.yaml`
 * declaring `test.full` — same shape as this repo's own manifest — so a batch
 * worktree branched off it can run a genuine `ai-dossier cap run test.full`
 * (no mocking of `spawnSync`, `cap`, or the manifest parser).
 */
function scratchRepoWithRealSuite(): string {
  const work = scratchRepo();
  fs.mkdirSync(path.join(work, '.dossier', 'automation'), { recursive: true });
  fs.writeFileSync(
    path.join(work, '.dossier', 'automation', 'manifest.yaml'),
    'version: 1\ncapabilities:\n  test.full:\n    command: make test\n    lifecycle: active\n'
  );
  fs.writeFileSync(
    path.join(work, 'Makefile'),
    'test:\n\t@echo "Running tests..."\n\t@echo "OK"\n'
  );
  commitAllAndPush(work, 'seed real cap manifest + Makefile');
  return work;
}

/**
 * #561: a scratch repo seeded with a `package.json` declaring a `file:`
 * dependency on a local vendored package — no network access needed, but a
 * real `npm install` still has something to actually put in `node_modules`
 * (an empty `dependencies: {}` creates no `node_modules` directory at all,
 * which would make the regression test pass vacuously).
 */
function scratchRepoWithPackageJson(): string {
  const work = scratchRepo();
  const vendorDir = path.join(work, 'vendor', 'dummy-dep');
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.writeFileSync(
    path.join(vendorDir, 'package.json'),
    JSON.stringify({ name: 'dummy-dep', version: '1.0.0' })
  );
  fs.writeFileSync(
    path.join(work, 'package.json'),
    JSON.stringify({
      name: 'scratch-batch-warmup',
      version: '1.0.0',
      dependencies: { 'dummy-dep': 'file:vendor/dummy-dep' },
    })
  );
  commitAllAndPush(work, 'seed package.json for batch-warmup regression test');
  return work;
}

/**
 * The default gate stub: `test.focused` reports task-failed, every other capability passes
 * — the shape every incremental-gate test in this file needs.
 */
const FOCUSED_GATE_FAILS: (worktree: string, id: string) => CapabilityGateResult = (
  _worktree,
  id
) => (id === 'test.focused' ? { outcome: 'task-failed' } : { outcome: 'ok' });

/** An empty `BatchTickResult`, for the tests that call the eviction rail directly. */
function noResult(): BatchTickResult {
  return { spawned: [], completed: [], parked: [], mergeAccepted: [], failed: [], blocked: [] };
}

/**
 * A real `runBatchSuite` (AC5, #562) — shells the actual `ai-dossier cap run
 * test.full` in the batch worktree, exactly what `cli/src/batch-suite-runner.ts`'s
 * tier 1 does, rather than a canned mock result.
 */
function realCapRunSuite(worktree: string): SuiteResult {
  const spawned = spawnSync('ai-dossier', ['cap', 'run', 'test.full'], {
    cwd: worktree,
    encoding: 'utf-8',
    timeout: 60_000,
  });
  const lastLine = (spawned.stdout ?? '').trim().split('\n').pop() ?? '';
  const envelope = JSON.parse(lastLine) as { outcome?: string };
  return { ok: envelope.outcome === 'ok', failing: [], readable: true, detail: lastLine };
}

/**
 * `ai-dossier runstate mint`/`post` stubbed as file writes into the same
 * ground-truth directory the test's `GroundTruth` reads from — everything
 * else (`git ...`) runs for real against `repoDir`. Mirrors the
 * `stubbedExec` pattern `integration.test.ts` already uses for `gh`.
 *
 * `npx ... claim` (the pool-claim attempt in `runBatchSetup`, #561) is also
 * intercepted rather than left to fall through to `realExec`: none of these
 * scratch repos has a pool configured, so a real `npx` call here would be
 * genuinely slow/network-dependent for every existing test in this file, not
 * just the new pool-specific ones. `poolClaimPath` defaults to `null` — "no
 * warm spares available", which is what every scratch repo's real state
 * actually is — and a test opts into a simulated warm claim by passing a path.
 */
function fakeBatchExec(
  milestonesDir: string,
  realExec: ExecFn,
  poolClaimPath: string | null = null,
  /** #561: force this bin (e.g. `npm`) to report failure — for the `batch-warmup-failed` regression case, without depending on some real npm invocation's exact failure conditions. */
  failCommand: string | null = null
): ExecFn {
  // #677: claims are STATEFUL — a real pool never hands the same warm spare
  // to two callers, so only the FIRST claim (batch-setup's) gets
  // `poolClaimPath`; later claims (member-worktree prep) read as "no warm
  // spares" and take the cold path, exactly like a real single-spare pool.
  let claimsServed = 0;
  return (file, args, cwd) => {
    if (failCommand && file === failCommand) return null;
    // Argv position, not `includes` — a branch/path argument could otherwise
    // coincidentally equal 'claim'/'status'/'return' and misroute.
    if (file === 'npx' && args[2] === 'claim') {
      return ++claimsServed === 1 ? poolClaimPath : null;
    }
    if (file === 'npx' && args[2] === 'status' && poolClaimPath) {
      return JSON.stringify({ worktrees: [] });
    }
    if (file === 'npx' && args[2] === 'return' && poolClaimPath) {
      return JSON.stringify({ verification: { entry_status: 'warm' } });
    }
    // #768: the anchor close's `gh` calls, against the same file-backed
    // ground truth — never the real GitHub. The authenticated user is
    // `FAKE_GH_LOGIN`; comments are stored with their author so the marker's
    // author filter is exercised. Every `gh issue` call is logged to
    // `gh-calls.jsonl` so a test can assert what was (not) posted; an
    // `<issue>.close-fail` flag file makes the next close fail once, and
    // `<issue>.close-fail-always` makes every close fail.
    if (file === 'gh' && args[0] === 'api' && args[1] === 'user') return FAKE_GH_LOGIN;
    if (file === 'gh' && args[0] === 'issue') {
      const issue = args[2];
      expect(args[3]).toBe('-R'); // never resolved from the cwd
      fs.mkdirSync(milestonesDir, { recursive: true });
      fs.appendFileSync(
        path.join(milestonesDir, 'gh-calls.jsonl'),
        `${JSON.stringify({ verb: args[1], issue, args })}\n`
      );
      const comments = readComments(milestonesDir, Number(issue));
      if (args[1] === 'view') {
        const jq = args[args.indexOf('--jq') + 1];
        const login = /author\.login == "([^"]+)"/.exec(jq)?.[1];
        return JSON.stringify(comments.filter((c) => c.author === login).map((c) => c.body));
      }
      if (args[1] === 'comment') {
        comments.push({ author: FAKE_GH_LOGIN, body: args[args.indexOf('--body') + 1] });
        fs.writeFileSync(
          path.join(milestonesDir, `${issue}.comments.json`),
          JSON.stringify(comments)
        );
        return '';
      }
      if (args[1] === 'close') {
        if (fs.existsSync(path.join(milestonesDir, `${issue}.close-fail-always`))) return null;
        const failFlag = path.join(milestonesDir, `${issue}.close-fail`);
        if (fs.existsSync(failFlag)) {
          fs.rmSync(failFlag);
          return null;
        }
        const truthFile = path.join(milestonesDir, `${issue}.issue.json`);
        const truth = JSON.parse(fs.readFileSync(truthFile, 'utf8')) as IssueCloseTruth;
        fs.writeFileSync(
          truthFile,
          JSON.stringify({ ...truth, state: 'CLOSED', stateReason: 'COMPLETED' })
        );
        return '';
      }
      return null;
    }
    if (file === 'ai-dossier') {
      if (args[0] === 'runstate' && args[1] === 'mint') {
        const issue = args[args.indexOf('--issue') + 1];
        return `r-${issue}-fake`;
      }
      if (args[0] === 'runstate' && args[1] === 'post') {
        const get = (flag: string): string | undefined => {
          const i = args.indexOf(flag);
          return i === -1 ? undefined : args[i + 1];
        };
        const issue = get('--issue');
        const phase = get('--phase');
        const status = get('--status');
        const run = get('--run');
        const keys: Record<string, string> = {};
        args.forEach((a, i) => {
          if (a === '--kv') {
            const pair = args[i + 1];
            const eq = pair.indexOf('=');
            if (eq > 0) keys[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        });
        fs.mkdirSync(milestonesDir, { recursive: true });
        fs.writeFileSync(
          path.join(milestonesDir, `${issue}.json`),
          JSON.stringify({ phase, status, run, at: new Date().toISOString(), keys })
        );
        return '';
      }
      return null;
    }
    return realExec(file, args, cwd);
  };
}

interface BatchHarness {
  deps: EngineDeps;
  config: SchedConfig;
  store: SchedStore;
  spawnDeps: EngineDeps['spawnDeps'];
  truthDir: string;
  /** Isolated `~/.dossier` stand-in (#564) — without this, `recordMemberRunLog` would append to the REAL user's `~/.dossier/runs.jsonl`. */
  homeDir: string;
  tick: () => ReturnType<typeof tick>;
  enqueue: (inputs: EnqueueInput[]) => void;
  state: () => ReturnType<SchedStore['load']>;
}

function batchHarness(
  repoDir: string,
  agentArgs: string[],
  opts?: {
    maxSlots?: number;
    suite?: (worktree: string, ctx?: BatchSuiteContext) => SuiteResult;
    capability?: (worktree: string, capabilityId: string) => CapabilityGateResult;
    /** #561: simulated `npx worktree-pool claim` result — null = no warm spares (default, matches every scratch repo's real state). */
    poolClaimPath?: string | null;
    /** #561: force this bin to fail — for the `batch-warmup-failed` regression case. */
    failWarmupCommand?: string;
    /** #768: omit `anchorRepo` — the cwd could not be verified as the project's repository. */
    noAnchorRepo?: boolean;
    /**
     * #707: named dispatch profiles merged under
     * `config.dispatch.dispatch_profiles`. A factory of the harness's
     * truthDir so profile commands can include the fake agent's
     * `--milestones-dir` (a profile REPLACES the default template — it must
     * stay runnable end-to-end).
     */
    profiles?: (
      truthDir: string
    ) => Record<string, { command?: string[]; tier_models?: Record<string, string> }>;
    /**
     * #809: `SchedConfig.member_parallelism`. Defaults to 1 (serial) so the
     * suites written against the serial member rail keep exercising it; the
     * #809 parallel suite passes `undefined` explicitly via `parallel: true`.
     */
    memberParallelism?: number;
    parallel?: boolean;
  }
): BatchHarness {
  const store = new SchedStore(tmpDir('sched-batch-'));
  const truthDir = tmpDir('sched-batch-truth-');
  const homeDir = tmpDir('sched-batch-home-');
  const realExec: ExecFn = (file, args, cwd) => {
    try {
      return execFileSync(file, args, {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
    } catch {
      return null;
    }
  };
  const deps: EngineDeps = {
    store,
    journal: new Journal(store.dir),
    groundTruth: fileBatchGroundTruth(truthDir),
    spawnDeps: createSpawnDeps(),
    now: () => new Date(),
    repoDir,
    homeDir,
    teardownExec: realExec,
    batchExec: fakeBatchExec(
      truthDir,
      realExec,
      opts?.poolClaimPath ?? null,
      opts?.failWarmupCommand ?? null
    ),
    runBatchSuite: opts?.suite ?? (() => ({ ok: true, failing: [] })),
    ...(opts?.capability ? { runBatchCapability: opts.capability } : {}),
    // #768: the verified project repository the anchor close writes to.
    ...(opts?.noAnchorRepo ? {} : { anchorRepo: 'test-org/test-repo' }),
  };
  const config: SchedConfig = {
    max_slots: opts?.maxSlots ?? 2,
    ...(opts?.parallel
      ? opts.memberParallelism !== undefined
        ? { member_parallelism: opts.memberParallelism }
        : {}
      : { member_parallelism: opts?.memberParallelism ?? 1 }),
    dispatch: {
      command: ['node', FAKE_AGENT, ...agentArgs, `--milestones-dir=${truthDir}`],
      prompt: 'placeholder — every builder below (member/tail/report/fix) renders its own prompt',
      ...(opts?.profiles !== undefined ? { dispatch_profiles: opts.profiles(truthDir) } : {}),
    },
  };
  return {
    deps,
    config,
    store,
    spawnDeps: deps.spawnDeps,
    truthDir,
    homeDir,
    tick: () => tick(deps, config),
    enqueue: (inputs) =>
      store.withLock((state) => ({
        state: enqueueEntries(state, inputs, new Date()),
        result: null,
      })),
    state: () => store.load(),
  };
}

function batchSlotPid(h: BatchHarness, batchId: string): number | undefined {
  const slot = h.state().slots.find((s) => s.unit === `batch:${batchId}`);
  return slot?.pid ?? undefined;
}

describe('#1245 terminal quarantine engine boundary', () => {
  it.each([
    'member_runs',
    'blocked_reason',
    'member_gates',
    'members',
  ] as const)('advances unrelated work around malformed %s without executing any quarantined target or PID', (field) => {
    const h = batchHarness(scratchRepo(), []);
    h.enqueue([{ issue: 1000, mode: 'full' }]);
    const state = h.state();
    state.batches.push({
      ...createBatch('damaged', [], new Date()),
      status: 'dissolved',
      member_runs: [memberRun({ issue: 901, worktree: '/untrusted/quarantine-target' })],
      worktree: '/untrusted/batch-target',
      member_worktree: '/untrusted/member-target',
      anchor: 999,
    });
    if (field !== 'member_runs') {
      state.batches[0].member_runs = [];
      if (field === 'members') {
        const entries = enqueueEntries(
          createEmptyState(),
          [{ issue: 674, mode: 'slot', batch: 'damaged' }],
          new Date()
        ).entries;
        entries[0].status = 'done';
        state.entries.push(...entries);
      } else
        Object.assign(
          state.batches[0],
          field === 'blocked_reason' ? { blocked_reason: 7 } : { member_gates: { '674': null } }
        );
    }
    h.store.save(state);
    const effects: unknown[][] = [];
    h.deps.spawnDeps = {
      spawn: (...args) => {
        effects.push(['spawn', ...args]);
        return 99999999;
      },
      kill: (...args) => {
        effects.push(['kill', ...args]);
        return true;
      },
      isAlive: () => true,
      processStart: () => null,
    };
    h.deps.batchExec = (file, args, cwd) => {
      effects.push(['batch-exec', file, args, cwd]);
      return null;
    };
    h.deps.teardownExec = (file, args, cwd) => {
      effects.push(['teardown-exec', file, args, cwd]);
      return null;
    };
    h.tick();
    expect(h.state().entries.find((entry) => entry.issue === 1000)?.status).toBe('dispatched');
    expect(effects.filter(([kind]) => kind === 'spawn')).toHaveLength(1);
    expect(effects.filter(([kind]) => kind === 'kill')).toEqual([]);
    expect(JSON.stringify(effects)).not.toContain('/untrusted/');
    expect(JSON.stringify(effects)).not.toMatch(
      /worktree.*remove|worktree-pool.*return|issue.*close/
    );
    expect(h.state().batches[0].member_runs).toEqual([]);
    const evidence = fs
      .readdirSync(path.join(h.store.dir, 'quarantine'))
      .find((file) => !file.includes('manifest'));
    if (!evidence) throw new Error('missing quarantine fixture evidence');
    expect(fs.readFileSync(path.join(h.store.dir, 'quarantine', evidence), 'utf8')).toContain(
      '/untrusted/batch-target'
    );
  });
});

/** `BatchDispatchDeps` sliced from a `batchHarness`'s `EngineDeps` (#583 `sched resume --batch` tests) — mirrors `engine.ts`'s own `EngineDeps → BatchDispatchDeps` mapping. */
function batchDispatchDepsFrom(
  h: BatchHarness,
  capability: (worktree: string, id: string) => CapabilityGateResult
): BatchDispatchDeps {
  return {
    store: h.deps.store,
    journal: h.deps.journal,
    groundTruth: h.deps.groundTruth,
    spawnDeps: h.deps.spawnDeps,
    now: h.deps.now,
    repoDir: h.deps.repoDir,
    exec: h.deps.batchExec as ExecFn,
    runSuite: h.deps.runBatchSuite as BatchDispatchDeps['runSuite'],
    runCapability: capability,
  };
}

describe('integration #523: batch dispatch (real git worktree, real spawned fake agents)', () => {
  it('admits a member during validation and reruns the member rail before final PR review (#714)', async () => {
    const repo = scratchRepo();
    let h!: BatchHarness;
    let admitted = false;
    h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      suite: () => {
        if (!admitted) {
          admitted = true;
          h.enqueue([{ issue: 602, mode: 'slot', batch: 'b-late', tier: 'mid' }]);
        }
        return { ok: true, failing: [] };
      },
    });
    h.enqueue([{ issue: 601, mode: 'slot', batch: 'b-late', anchor: 600, tier: 'mid' }]);

    h.tick();
    let pid = batchSlotPid(h, 'b-late') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    const afterFirst = h.tick();
    let batch = findBatch(h.state(), 'b-late');
    expect(batch).toMatchObject({ status: 'executing', executing_member: 2, members: [601, 602] });
    expect(afterFirst.spawned).toEqual(['batch:b-late']);

    pid = batchSlotPid(h, 'b-late') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    batch = findBatch(h.state(), 'b-late');
    expect(batch?.status).toBe('reviewing');
  });

  it('3-member happy path: setup → 3 serial members → validate → tail → merge → report → done', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([
      { issue: 601, mode: 'slot', batch: 'b-happy', anchor: 600, tier: 'mid' },
      { issue: 602, mode: 'slot', batch: 'b-happy', tier: 'mid' },
      { issue: 603, mode: 'slot', batch: 'b-happy', tier: 'mid' },
    ]);
    // b-happy is already sealed forming → ready by enqueueEntries

    // Tick 1: claims the batch, runs REAL batch-setup (branch+worktree+push
    // against the scratch repo), spawns member 1.
    let result = h.tick();
    expect(result.spawned).toEqual(['batch:b-happy']);
    let batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(1);
    expect(batch?.branch).toBe(
      `batch/b-happy-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`
    );
    expect(batch?.worktree).toBeTruthy();
    expect(fs.existsSync(batch?.worktree as string)).toBe(true);
    expect(batch?.run_id).toBe('r-600-fake');

    // Member 1 posts review done and exits; the engine advances to member 2.
    let pid = batchSlotPid(h, 'b-happy') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    result = h.tick();
    expect(result.completed).toEqual(['batch:b-happy']);
    expect(result.spawned).toEqual(['batch:b-happy']); // member 2 dispatched same tick
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    // #840: member 1 LANDED — its tree is gone, but its remote branch stays
    // until the batch ships or dissolves (an aggregate-suite eviction parks
    // the member on it).
    expect(gitAt(['ls-remote', 'origin', 'batch/b-happy-m1-601'], repo).trim()).not.toBe('');

    // Member 2.
    pid = batchSlotPid(h, 'b-happy') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    result = h.tick();
    expect(result.spawned).toEqual(['batch:b-happy']); // member 3
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.executing_member).toBe(3);

    // Member 3 (the last): completing it runs the (fake, injected) aggregate
    // suite inline and — green — spawns the tail agent.
    pid = batchSlotPid(h, 'b-happy') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    result = h.tick();
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('reviewing');
    expect(result.spawned).toEqual(['batch:b-happy']); // the tail agent

    // The tail agent posts batch-review done then batch-ship awaiting-merge
    // (pr=9000) and exits — a verified park, zero slots held (AC5).
    pid = batchSlotPid(h, 'b-happy') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    result = h.tick();
    expect(result.parked).toEqual(['batch:b-happy']);
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('awaiting-merge');
    expect(batch?.pr).toBe(9000);
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true); // AC5

    // The PR merges — the watcher accepts it, members ship, the batch report
    // agent is dispatched.
    fs.writeFileSync(
      path.join(h.truthDir, '9000.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: new Date().toISOString() })
    );
    result = h.tick();
    expect(result.mergeAccepted).toEqual(['batch:b-happy']);
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('deployed');
    for (const issue of [601, 602, 603]) {
      expect(h.state().entries.find((e) => e.issue === issue)?.status).toBe('done');
    }

    // deployed with no live slot → the report agent claims one next tick.
    result = h.tick();
    expect(result.spawned).toEqual(['batch:b-happy']);
    pid = batchSlotPid(h, 'b-happy') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    // batch-report done → reported → done, worktree torn down for real.
    result = h.tick();
    expect(result.completed).toEqual(['batch:b-happy']);
    batch = findBatch(h.state(), 'b-happy');
    expect(batch?.status).toBe('done');
    expect(fs.existsSync(batch?.worktree as string)).toBe(false);
    // #840: the batch shipped — batch teardown deletes the landed members' branches.
    for (const [i, issue] of [601, 602, 603].entries()) {
      expect(gitAt(['ls-remote', 'origin', `batch/b-happy-m${i + 1}-${issue}`], repo).trim()).toBe(
        ''
      );
    }

    // #564: every completed member recorded its OWN runs.jsonl entry,
    // attributed to `issue:<memberIssue>` — the same unit scheme ordinary
    // engine-dispatched issues use, so it shows up in the default `sched
    // stats` view with no batch-aware read-side needed. The fake agent's
    // stdout isn't Claude-CLI-shaped JSON, so tokens degrade to null
    // (`usage=missing`, #564 AC2) rather than a thrown error or a dropped row.
    const runsLog = path.join(h.homeDir, '.dossier', 'runs.jsonl');
    const lines = fs
      .readFileSync(runsLog, 'utf-8')
      .trim()
      .split('\n')
      .map(
        (l) => JSON.parse(l) as { unit: string; input_tokens: number | null; tier: string | null }
      );
    for (const issue of [601, 602, 603]) {
      const entry = lines.find((l) => l.unit === `issue:${issue}`);
      expect(entry).toBeTruthy();
      expect(entry?.input_tokens).toBeNull();
      // #564 AC1 re-verification: `tier` (enqueued as 'mid' for all three
      // members) must reach the written entry, not just the in-memory
      // `RunLogEntry` a unit test hand-builds — this is the actual write path.
      expect(entry?.tier).toBe('mid');
    }
  }, 60_000);

  it('one member evicted (RFC F.1): batch continues with the survivors and still ships', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--evict-members=702'], { maxSlots: 1 });
    h.enqueue([
      { issue: 701, mode: 'slot', batch: 'b-evict', anchor: 700, tier: 'mid' },
      { issue: 702, mode: 'slot', batch: 'b-evict', tier: 'mid' },
      { issue: 703, mode: 'slot', batch: 'b-evict', tier: 'mid' },
    ]);
    // b-evict is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup + member 1
    let pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // member 1 green → member 2 (the evicted one)
    expect(findBatch(h.state(), 'b-evict')?.executing_member).toBe(2);

    // Member 2 posts `status=blocked mode=slot` — evicted directly, no
    // attribution/revert (RFC F.1: it never went green, nothing to revert).
    pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const result = h.tick();
    let batch = findBatch(h.state(), 'b-evict');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 702, reason: 'test-failures' });
    // 1/3 evicted does NOT cross the >⅓ dissolve threshold — the batch
    // continues to member 3, not dissolved.
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(3);
    expect(result.spawned).toContain('batch:b-evict'); // member 3 dispatched
    // #810: the member's own `blocked` milestone is a HAND-BACK — parked
    // `handed-back` with its batch kept, never requeued full-cycle.
    expect(batch?.evictions[0]?.kind).toBe('handed-back');
    expect(h.state().entries.find((e) => e.issue === 702)).toMatchObject({
      status: 'handed-back',
      mode: 'slot',
      batch: 'b-evict',
      reason: 'test-failures',
    });

    // #564: a blocked/evicted member still recorded its own dispatch cost —
    // it consumed real tokens before self-reporting blocked, so its entry
    // must exist same as a completed member's (AC2: never silently omitted).
    const runsLog = path.join(h.homeDir, '.dossier', 'runs.jsonl');
    const evictedEntry = fs
      .readFileSync(runsLog, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { unit: string })
      .find((l) => l.unit === 'issue:702');
    expect(evictedEntry).toBeTruthy();

    // Member 3 green — last member — validate (green) → tail.
    pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    batch = findBatch(h.state(), 'b-evict');
    expect(batch?.status).toBe('reviewing');

    // Tail parks the PR — the batch ships with the 2 surviving members.
    pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const parked = h.tick();
    expect(parked.parked).toEqual(['batch:b-evict']);
    expect(findBatch(h.state(), 'b-evict')?.status).toBe('awaiting-merge');
  }, 60_000);

  it('a member that exits with no milestone at all (agent-exited-unverified) is evicted with last_tool attributed (#591/#620 AC4)', async () => {
    const repo = scratchRepo();
    // No package.json, so batch-setup's warmup step never creates
    // `node_modules/<require-dep>` — the member's first action (resolving it
    // under the worktree) fails and it `process.exit(1)`s having posted NO
    // milestone at all: the `dead && !blockedNow` branch of
    // `reconcileMemberSlot`, distinct from every other eviction test in this
    // file (which all evict via a SELF-REPORTED `blocked` milestone).
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=totally-missing-pkg-620'], {
      maxSlots: 1,
    });
    h.enqueue([{ issue: 901, mode: 'slot', batch: 'b-unverified', anchor: 900, tier: 'mid' }]);
    // b-unverified is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup + member 1 spawns, then dies before posting anything
    const pid = batchSlotPid(h, 'b-unverified') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    expect(fs.existsSync(path.join(h.truthDir, '901.json'))).toBe(false); // no milestone posted

    // The agent's own log has no Claude-CLI-shaped output (it's a plain
    // stderr line), so nothing is parseable yet — append one tool_use event
    // the same shape a real headless agent's dispatch log carries, mirroring
    // exactly what `engine.ts`'s equivalent regression test does for the
    // full-cycle path.
    writeToolUseLog(batchMemberLogPath(h.deps.store.runsDir, 'b-unverified', 1, 901));

    const result = h.tick(); // reconciles the dead member: no milestone → agent-exited-unverified
    expect(result.failed).toContain('batch:b-unverified');
    const batch = findBatch(h.state(), 'b-unverified');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 901, reason: 'agent-exited-unverified' });

    const failedEvent = h.deps.journal
      .read()
      .find((e) => e.event === 'unit-failed' && e.issue === 901);
    expect(failedEvent?.reason).toBe('agent-exited-unverified');
    expect(failedEvent?.last_tool).toBe('Monitor');
  }, 60_000);

  it('#629: a member dying on a confirmed provider API error is NOT evicted — it is recorded against the shared pause and retried in place', async () => {
    const repo = scratchRepo();
    // Same dead-before-any-milestone shape as the test above (a missing
    // require-dep kills the member before it can post anything) — the only
    // difference is what the member's own log says about WHY it died.
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=totally-missing-pkg-629'], {
      maxSlots: 1,
    });
    h.enqueue([{ issue: 901, mode: 'slot', batch: 'b-api-error', anchor: 900, tier: 'mid' }]);

    h.tick(); // batch-setup + member 1 spawns, then dies before posting anything
    const pid = batchSlotPid(h, 'b-api-error') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    expect(fs.existsSync(path.join(h.truthDir, '901.json'))).toBe(false);

    // A confirmed 429, not a real crash — the exact shape #629's own incident
    // captured.
    writeApiErrorLog(batchMemberLogPath(h.deps.store.runsDir, 'b-api-error', 1, 901));

    const result = h.tick(); // reconciles the dead member: confirmed API error, not agent-exited-unverified
    const batch = findBatch(h.state(), 'b-api-error');
    expect(batch?.evictions).toHaveLength(0); // NEVER evicted — real work is not thrown away for a wall
    expect(result.failed).not.toContain('batch:b-api-error');

    const failureEvent = h.deps.journal
      .read()
      .find((e) => e.event === 'dispatch-failure' && e.unit === 'batch:b-api-error');
    expect(failureEvent).toBeDefined();
    expect(failureEvent?.detail).toContain('spend limit');
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
    expect(h.deps.journal.read().some((e) => e.event === 'unit-failed' && e.issue === 901)).toBe(
      false
    );

    // The member keeps its position — `runBatchTick`'s "same wedge" retry
    // (`spawnMemberContinuation`) respawns it in place on the next tick.
    const retryResult = h.tick();
    expect(retryResult.spawned).toEqual(['batch:b-api-error']);
    expect(findBatch(h.state(), 'b-api-error')?.executing_member).toBe(1);
  }, 60_000);

  it("#629: a SECOND dead exit with no result event is NOT misclassified against the first attempt's stale 429 — log_offset_at_spawn fences the classification", async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=totally-missing-pkg-629b'], {
      maxSlots: 1,
    });
    h.enqueue([{ issue: 902, mode: 'slot', batch: 'b-api-error-2', anchor: 900, tier: 'mid' }]);

    // First attempt: dies, gets classified as a confirmed API error (as above).
    h.tick();
    let pid = batchSlotPid(h, 'b-api-error-2') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    writeApiErrorLog(batchMemberLogPath(h.deps.store.runsDir, 'b-api-error-2', 1, 902));
    h.tick();
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
    expect(findBatch(h.state(), 'b-api-error-2')?.evictions).toHaveLength(0);

    // Second attempt (the retry `runBatchTick` dispatched): dies again, but
    // THIS time writes nothing at all — a genuine crash, exactly the
    // #629-incident shape (killed, OOM, no result event). Without offset
    // fencing, `readDispatchApiError` would re-read the FIRST attempt's
    // 429 result (still the last `type:"result"` line in the append-mode
    // file) and wrongly classify this as a SECOND confirmed API error
    // instead of evicting a member that never posted anything.
    h.tick();
    pid = batchSlotPid(h, 'b-api-error-2') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const result = h.tick();

    expect(result.failed).toContain('batch:b-api-error-2');
    const batch = findBatch(h.state(), 'b-api-error-2');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 902, reason: 'agent-exited-unverified' });
    // The confirmed-api-error streak was NOT incremented a second time —
    // this exit correctly read as "no signal", not "another 429".
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
  }, 60_000);

  it('#629: while paused, runBatchTick does not claim a READY batch or respawn a wedge — sched resume unwedges it', async () => {
    const repo = scratchRepo();
    // maxSlots: 2 — both the held retry and the other ready batch have their
    // OWN slot once resumed, so this test's assertion isolates "did the
    // pause hold them" from "did they have to wait a tick for capacity".
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=totally-missing-pkg-629c'], {
      maxSlots: 2,
    });
    h.enqueue([{ issue: 903, mode: 'slot', batch: 'b-api-error-3', anchor: 900, tier: 'mid' }]);

    h.tick();
    let pid = batchSlotPid(h, 'b-api-error-3') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    writeApiErrorLog(batchMemberLogPath(h.deps.store.runsDir, 'b-api-error-3', 1, 903));
    h.tick(); // count=1, not yet paused — slot released, no respawn THIS tick
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
    expect(h.state().paused).toBe(false);

    h.tick(); // `runBatchTick`'s "same wedge" retry spawns attempt 2
    pid = batchSlotPid(h, 'b-api-error-3') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    writeApiErrorLog(batchMemberLogPath(h.deps.store.runsDir, 'b-api-error-3', 1, 903));
    h.tick(); // dead again — count=2, threshold reached, paused

    expect(h.state().paused).toBe(true);
    expect(h.state().consecutive_dispatch_api_errors).toBe(2);

    // A second, unrelated ready batch must not be claimed while paused
    // either — `claimAndSetup` is a provider dispatch (`batch-setup`) too.
    h.enqueue([{ issue: 950, mode: 'slot', batch: 'b-other', anchor: 951, tier: 'mid' }]);
    const heldResult = h.tick();
    expect(findBatch(h.state(), 'b-other')?.status).toBe('ready'); // never claimed
    expect(heldResult.spawned).not.toContain('batch:b-other');
    expect(heldResult.spawned).not.toContain('batch:b-api-error-3');

    // `sched resume` is the unwedge path for both.
    h.store.withLock((s) => ({ state: setPaused(s, false), result: null }));
    const resumed = h.tick();
    expect(resumed.spawned).toContain('batch:b-api-error-3');
  }, 60_000);

  it('#810 evidence 1: two hand-backs never dissolve the batch — the validated member keeps its landing and the batch ships it', async () => {
    // b-20260924-02: #4333's member handed back (a blocked milestone with a
    // reason) and was counted as an EVICTION, tipping 2 > threshold 1 into a
    // dissolve that requeued the already-validated #4137 full-cycle with its
    // profile lost. A hand-back is not a batch failure.
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--evict-members=802,803'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 801, mode: 'slot', batch: 'b-dissolve', anchor: 800, tier: 'mid' },
      { issue: 802, mode: 'slot', batch: 'b-dissolve', tier: 'mid' },
      { issue: 803, mode: 'slot', batch: 'b-dissolve', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (801, validates)
    let pid = batchSlotPid(h, 'b-dissolve') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // member 1 green → member 2 (802, hands back)
    expect(h.state().entries.find((e) => e.issue === 801)?.status).toBe('validated');

    pid = batchSlotPid(h, 'b-dissolve') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 802 hands back → member 3 (803, hands back)
    pid = batchSlotPid(h, 'b-dissolve') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 803 hands back → 2 hand-backs, 0 evictions: no dissolve → validate

    const batch = findBatch(h.state(), 'b-dissolve');
    expect(batch?.status).not.toBe('dissolved');
    expect(batch?.status).toBe('reviewing');
    expect(batch?.evictions.map((e) => [e.issue, e.kind])).toEqual([
      [802, 'handed-back'],
      [803, 'handed-back'],
    ]);
    const entries = h.state().entries;
    // The validated member was neither requeued nor discarded.
    expect(entries.find((e) => e.issue === 801)).toMatchObject({
      status: 'validated',
      mode: 'slot',
      batch: 'b-dissolve',
    });
    // Both hand-backs are parked with their reason, never auto-requeued.
    for (const issue of [802, 803]) {
      expect(entries.find((e) => e.issue === issue)).toMatchObject({
        status: 'handed-back',
        mode: 'slot',
        batch: 'b-dissolve',
        reason: 'test-failures',
      });
    }
    const events = h.deps.journal.read();
    expect(events.filter((e) => e.event === 'member-handed-back')).toHaveLength(2);
    expect(events.some((e) => e.event === 'batch-dissolved')).toBe(false);
    // The integration branch still holds the validated member's landing.
    expect(batch?.ranges.map((r) => r.issue)).toEqual([801]);
  }, 60_000);

  it('#810: real evictions past the threshold with a VALIDATED member suppress the dissolve — evicted members park with their branch, the batch ships the validated one', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--die-members=812,813'], { maxSlots: 1 });
    h.enqueue([
      { issue: 811, mode: 'slot', batch: 'b-suppress', anchor: 810, tier: 'mid' },
      { issue: 812, mode: 'slot', batch: 'b-suppress', tier: 'mid' },
      { issue: 813, mode: 'slot', batch: 'b-suppress', tier: 'mid' },
    ]);
    h.tick(); // setup + 811
    let pid = batchSlotPid(h, 'b-suppress') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 811 validated → 812
    pid = batchSlotPid(h, 'b-suppress') as number;
    const m2Branch = findBatch(h.state(), 'b-suppress')?.member_branch;
    expect(m2Branch).toBeTruthy();
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 812 exits unverified → evicted (1) → 813
    pid = batchSlotPid(h, 'b-suppress') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 813 exits unverified → 2 > 1 — but 811 is validated: no dissolve

    const batch = findBatch(h.state(), 'b-suppress');
    expect(batch?.status).toBe('reviewing');
    expect(batch?.evictions.map((e) => [e.issue, e.kind, e.reason])).toEqual([
      [812, 'evicted', 'agent-exited-unverified'],
      [813, 'evicted', 'agent-exited-unverified'],
    ]);
    expect(batch?.evictions[0]?.branch).toBe(m2Branch);
    const entries = h.state().entries;
    expect(entries.find((e) => e.issue === 811)?.status).toBe('validated');
    expect(entries.find((e) => e.issue === 812)).toMatchObject({
      status: 'evicted',
      mode: 'slot',
      batch: 'b-suppress',
      failure_evidence: expect.objectContaining({ branch: m2Branch }),
    });
    const events = h.deps.journal.read();
    expect(events.some((e) => e.event === 'dissolve-suppressed')).toBe(true);
    expect(events.some((e) => e.event === 'batch-dissolved')).toBe(false);
  }, 60_000);

  it('dissolve (RFC F.8, #810): >⅓ evicted with nothing validated dissolves — evicted members stay PARKED, only the unstarted member requeues full-cycle', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--die-members=821,822'], { maxSlots: 1 });
    h.enqueue([
      { issue: 821, mode: 'slot', batch: 'b-dis2', anchor: 820, tier: 'mid' },
      { issue: 822, mode: 'slot', batch: 'b-dis2', tier: 'mid' },
      { issue: 823, mode: 'slot', batch: 'b-dis2', tier: 'mid' },
    ]);
    h.tick(); // setup + 821
    let pid = batchSlotPid(h, 'b-dis2') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 821 evicted (1/3) → 822
    pid = batchSlotPid(h, 'b-dis2') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const result = h.tick(); // 822 evicted → 2 > 1, nothing validated → dissolve

    const batch = findBatch(h.state(), 'b-dis2');
    expect(batch?.status).toBe('dissolved');
    expect(result.failed).toContain('batch:b-dis2');
    const entries = h.state().entries;
    for (const issue of [821, 822]) {
      expect(entries.find((e) => e.issue === issue)).toMatchObject({
        status: 'evicted',
        mode: 'slot',
        batch: 'b-dis2',
      });
    }
    // The member that never started has no work to lose — it requeues.
    // (Never dispatched, so it was still `queued` — requeue retags it in place.)
    expect(entries.find((e) => e.issue === 823)).toMatchObject({
      status: 'queued',
      mode: 'full',
      batch: null,
    });
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
    // The dissolved batch's shared worktree is torn down for real.
    expect(fs.existsSync(batch?.worktree as string)).toBe(false);
    // Parked members are never runnable until an operator decides.
    const next = h.tick();
    expect(next.spawned).not.toContain('issue:821');
    expect(next.spawned).not.toContain('issue:822');
  }, 60_000);

  it('#613: two resolutions of the same member against one stale batch snapshot never double-advance or double-journal', async () => {
    // The production defect (#613) is a cross-process race: two scheduler
    // ticks each read `executing_member` before either one's advance lands,
    // so both resolve the SAME member. `runBatchTick`/`resumeBlockedGate`
    // always read state fresh, so the public API cannot reproduce this —
    // proving the guard requires calling the eviction rail directly, twice,
    // against one captured pre-advance snapshot (exactly what two racing
    // reads would each see).
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([
      { issue: 941, mode: 'slot', batch: 'b-race', anchor: 940, tier: 'mid' },
      { issue: 942, mode: 'slot', batch: 'b-race', tier: 'mid' },
      { issue: 943, mode: 'slot', batch: 'b-race', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (941) spawned
    const staleBatch = findBatch(h.state(), 'b-race');
    if (!staleBatch) throw new Error('b-race not found after setup');
    expect(staleBatch.executing_member).toBe(1);
    expect(staleBatch.evictions).toHaveLength(0);

    const dispatch = resolveDispatch(h.config);

    // #677: the eviction rail now tears the member worktree down (real git
    // exec), so the call needs the BatchDispatchDeps slice with `exec` —
    // `h.deps` (EngineDeps) carries batchExec, which is exactly the mapping
    // `engine.ts` uses.
    const dispatchDeps = batchDispatchDepsFrom(h, () => ({ outcome: 'ok' }));

    // First resolution of member 941 — a genuine eviction.
    evictMemberAndContinue(
      dispatchDeps,
      h.config,
      dispatch,
      'b-race',
      staleBatch,
      941,
      { reason: 'test-failures', detail: 'first resolution' },
      new Date(),
      noResult()
    );
    // Second resolution of the SAME member, against the SAME stale snapshot
    // (executing_member still reads 1 here) — what a racing second process
    // would attempt before ever seeing the first process's write.
    evictMemberAndContinue(
      dispatchDeps,
      h.config,
      dispatch,
      'b-race',
      staleBatch,
      941,
      { reason: 'test-failures', detail: 'second (racing) resolution' },
      new Date(),
      noResult()
    );

    const batch = findBatch(h.state(), 'b-race');
    // Pre-fix: the second call re-reads `executing_member` (already advanced
    // to 2 by the first call) and advances it AGAIN to 3 — skipping member
    // 942 entirely without it ever getting its own record — and journals a
    // second `unit-failed`/`member-advanced` naming 941 again. Post-fix: the
    // second resolution is a no-op once `evictMemberDirectly` reports
    // `duplicate: true`.
    expect(batch?.executing_member).toBe(2);
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 941, reason: 'test-failures' });

    const events = h.deps.journal.read();
    const unitFailed = events.filter((e) => e.event === 'unit-failed' && e.unit === 'batch:b-race');
    const memberAdvanced = events.filter(
      (e) => e.event === 'member-advanced' && e.unit === 'batch:b-race'
    );
    expect(unitFailed).toHaveLength(1);
    expect(unitFailed[0]?.issue).toBe(941);
    expect(memberAdvanced).toHaveLength(1);
    expect(memberAdvanced[0]?.issue).toBe(941);
  }, 30_000);

  it('#725: concurrent engine starts process an externally completed batch member once', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([
      { issue: 941, mode: 'slot', batch: 'b-engine-lease', anchor: 940, tier: 'mid' },
      { issue: 942, mode: 'slot', batch: 'b-engine-lease', tier: 'mid' },
    ]);
    h.tick(); // batch setup and member 941 dispatch

    // The member's agent is still running, but its completed milestone arrives
    // from the shared ground-truth source before either engine's next tick.
    fs.writeFileSync(
      path.join(h.truthDir, '941.json'),
      JSON.stringify({
        phase: 'review',
        status: 'done',
        run: 'r-941-external',
        at: new Date().toISOString(),
        keys: { mode: 'slot', batch: 'b-engine-lease' },
      })
    );

    // These are independent engine lifecycles, not two calls through one store
    // object. Their overlapping starts share only the on-disk project state.
    const firstEngine = new SchedStore(h.store.dir);
    const secondEngine = new SchedStore(h.store.dir);
    const startOnce = (store: SchedStore, reconcile: () => void): boolean => {
      const acquisition = store.acquireEngineLease();
      if (!acquisition.acquired) return false;
      try {
        reconcile();
        return true;
      } finally {
        store.releaseEngineLease(acquisition.lease);
      }
    };
    let excludedEngineReconciled = false;
    const winnerStarted = startOnce(firstEngine, () => {
      // Start the second engine while the first lifecycle still owns the lease.
      const loserStarted = startOnce(secondEngine, () => {
        excludedEngineReconciled = true;
        h.tick();
      });
      expect(loserStarted).toBe(false);
      h.tick();
    });

    expect(winnerStarted).toBe(true);
    expect(excludedEngineReconciled).toBe(false);

    const events = h.deps.journal.read();
    expect(
      events.filter((e) => e.event === 'external-advance' && e.unit === 'batch:b-engine-lease')
    ).toHaveLength(1);
    expect(
      events.filter((e) => e.event === 'run-log-recorded' && e.unit === 'batch:b-engine-lease')
    ).toHaveLength(1);
    expect(fs.readFileSync(schedRunsLogPath(h.homeDir), 'utf8').trim().split('\n')).toHaveLength(1);
  }, 30_000);

  it('#613 AC4: a 4-member batch evicting members 1-3 in sequence names each record after its OWN member, never the previously evicted one', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--evict-members=911,912,913'], {
      maxSlots: 1,
    });
    h.enqueue([
      { issue: 910, mode: 'slot', batch: 'b-misattrib', anchor: 909, tier: 'mid' },
      { issue: 911, mode: 'slot', batch: 'b-misattrib', tier: 'mid' },
      { issue: 912, mode: 'slot', batch: 'b-misattrib', tier: 'mid' },
      { issue: 913, mode: 'slot', batch: 'b-misattrib', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (910, survives)
    let pid = batchSlotPid(h, 'b-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // member 1 green → member 2 (911, will be evicted)
    expect(findBatch(h.state(), 'b-misattrib')?.executing_member).toBe(2);

    pid = batchSlotPid(h, 'b-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 911 evicted (1/4 — not over threshold) → member 3 (912, also evicted)
    let batch = findBatch(h.state(), 'b-misattrib');
    expect(batch?.status).toBe('executing');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 911 });
    expect(batch?.executing_member).toBe(3);

    pid = batchSlotPid(h, 'b-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 912 evicted (2/4 — not over threshold) → member 4 (913, also evicted)
    batch = findBatch(h.state(), 'b-misattrib');
    expect(batch?.evictions).toHaveLength(2);
    // #613: each record names its OWN member. Note this tick-driven test does NOT
    // fail against pre-fix code and is not the regression guard — `reconcileMemberSlot`
    // re-derives `memberIssue` from freshly loaded state on every tick, so sequential
    // eviction was already attributed correctly through the public API. The defect is a
    // cross-process race between two ticks that each read `executing_member` before
    // either advance lands; the test above ('two resolutions of the same member against
    // one stale batch snapshot') is the one that encodes it and the one that fails
    // pre-fix. This test guards the ordinary path against a regression in the new claim.
    expect(batch?.evictions[1]).toMatchObject({ issue: 912 });
    expect(batch?.executing_member).toBe(4);

    pid = batchSlotPid(h, 'b-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 913 evicted (3/4 > ⅓) → dissolve
    batch = findBatch(h.state(), 'b-misattrib');
    expect(batch?.evictions).toHaveLength(3);
    expect(batch?.evictions.map((e) => e.issue)).toEqual([911, 912, 913]);
  }, 60_000);

  it('#613: sequential incremental-gate evictions across a 4-member batch each name their own member', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      capability: FOCUSED_GATE_FAILS,
    });
    h.enqueue([
      { issue: 921, mode: 'slot', batch: 'b-gate-misattrib', anchor: 920, tier: 'mid' },
      { issue: 922, mode: 'slot', batch: 'b-gate-misattrib', tier: 'mid' },
      { issue: 923, mode: 'slot', batch: 'b-gate-misattrib', tier: 'mid' },
      { issue: 924, mode: 'slot', batch: 'b-gate-misattrib', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (921)
    let pid = batchSlotPid(h, 'b-gate-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 921 posts review done, gate fails → evicted (1/4) → member 2 (922) spawned
    let batch = findBatch(h.state(), 'b-gate-misattrib');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({ issue: 921 });
    expect(batch?.executing_member).toBe(2);

    pid = batchSlotPid(h, 'b-gate-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 922 posts review done, gate fails → evicted (2/4) → member 3 (923) spawned
    batch = findBatch(h.state(), 'b-gate-misattrib');
    expect(batch?.evictions).toHaveLength(2);
    expect(batch?.evictions[1]).toMatchObject({ issue: 922 });
    expect(batch?.executing_member).toBe(3);

    pid = batchSlotPid(h, 'b-gate-misattrib') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // 923 posts review done, gate fails → evicted (3/4 > ⅓) → dissolve
    batch = findBatch(h.state(), 'b-gate-misattrib');
    expect(batch?.evictions).toHaveLength(3);
    expect(batch?.evictions.map((e) => e.issue)).toEqual([921, 922, 923]);
  }, 60_000);

  it('#562: an unreadable suite report blocks the batch rather than dissolving it — nothing requeued, worktree preserved', async () => {
    const repo = scratchRepo();
    // Simulates the make-delegated-script bug (#562): the runner never got a
    // parseable report at all, distinct from a genuinely red, PARSEABLE
    // suite. `beginAttribution` would read `failing: []` as "nothing to
    // attribute" and dissolve — `readable: false` must route elsewhere.
    const suiteCalls: unknown[][] = [];
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      suite: (worktree, ctx) => {
        suiteCalls.push([worktree, ctx]);
        return {
          ok: false,
          failing: [],
          readable: false,
          detail: "make: unrecognized option '--reporter=json'",
        };
      },
    });
    h.enqueue([{ issue: 901, mode: 'slot', batch: 'b-unreadable', anchor: 900, tier: 'mid' }]);
    // b-unreadable is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup + the (only) member
    const pid = batchSlotPid(h, 'b-unreadable') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    // The member is the last one — completing it runs the (fake, injected)
    // unreadable suite inline. Blocked, not dissolved: no requeue, no revert.
    const result = h.tick();
    const batch = findBatch(h.state(), 'b-unreadable');
    expect(batch?.status).toBe('blocked');
    expect(result.failed).toContain('batch:b-unreadable');
    expect(result.blocked).toEqual([]); // nothing requeued — the whole point of #562

    // #777: the runner is told which batch it gates and the base it branched
    // from, in the batch worktree — the runner hands these to `gate.batch`.
    expect(suiteCalls).toEqual([
      [batch?.worktree, { batchId: 'b-unreadable', baseRef: `origin/${batch?.base_branch}` }],
    ]);

    const entry = h.state().entries.find((e) => e.issue === 901);
    expect(entry?.mode).toBe('slot'); // never flipped to 'full' (no requeue)
    expect(entry?.batch).toBe('b-unreadable'); // still owned by the batch

    // The worktree is preserved (never torn down) — unlike a dissolve, which
    // tears it down — so an operator can fix the suite command and resume.
    expect(batch?.worktree).toBeTruthy();
    expect(fs.existsSync(batch?.worktree as string)).toBe(true);
  }, 60_000);

  it('#562 AC5: a 2-member docs batch ships green end-to-end via a REAL `ai-dossier cap run test.full` (no mocked suite result)', async () => {
    const repo = scratchRepoWithRealSuite();
    // Unlike every other test in this file, `suite` is not a canned result —
    // it shells the real `ai-dossier` binary against the batch worktree,
    // which really does have the manifest+Makefile seeded above (a git
    // worktree of the branch `scratchRepoWithRealSuite` pushed). This is
    // tier 1 of `cli/src/batch-suite-runner.ts`'s resolution order, run for
    // real — the same mechanism that fixes THIS repo's own batch path.
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, suite: realCapRunSuite });
    h.enqueue([
      { issue: 1001, mode: 'slot', batch: 'b-ac5', anchor: 1000, tier: 'mid' },
      { issue: 1002, mode: 'slot', batch: 'b-ac5', tier: 'mid' },
    ]);
    // b-ac5 is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup + member 1
    let pid = batchSlotPid(h, 'b-ac5') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // member 1 green → member 2

    // Member 2 (the last): completing it runs the REAL `cap run test.full`
    // inline against the real batch worktree — green — and spawns the tail.
    pid = batchSlotPid(h, 'b-ac5') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const result = h.tick();
    const batch = findBatch(h.state(), 'b-ac5');
    expect(batch?.status).toBe('reviewing');
    expect(result.spawned).toEqual(['batch:b-ac5']); // the tail agent

    // The tail agent parks the PR — the batch ships with both members,
    // driven by a real green suite run, not a test fixture.
    pid = batchSlotPid(h, 'b-ac5') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const parked = h.tick();
    expect(parked.parked).toEqual(['batch:b-ac5']);
    expect(findBatch(h.state(), 'b-ac5')?.status).toBe('awaiting-merge');
  }, 60_000);

  it('incremental gate (AC2): a member that posts review done but fails cap run test.focused is evicted', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      capability: FOCUSED_GATE_FAILS,
    });
    h.enqueue([
      { issue: 901, mode: 'slot', batch: 'b-gate', anchor: 900, tier: 'mid' },
      { issue: 902, mode: 'slot', batch: 'b-gate', tier: 'mid' },
      { issue: 903, mode: 'slot', batch: 'b-gate', tier: 'mid' },
    ]);
    // b-gate is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-gate') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    // Member 1 posts `review done` for real, but the incremental gate
    // (test.focused) reports `task-failed` — evicted directly, same rail as
    // a self-reported block, never reaching attribution/revert.
    const result = h.tick();
    const batch = findBatch(h.state(), 'b-gate');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({
      issue: 901,
      reason: 'incremental-gate-failed:test.focused',
    });
    // #810: an engine-decided eviction PARKS the member (`evicted`), never
    // requeues it full-cycle from scratch.
    expect(batch?.evictions[0]?.kind).toBe('evicted');
    expect(h.state().entries.find((e) => e.issue === 901)).toMatchObject({
      status: 'evicted',
      mode: 'slot',
    });
    // Only one member left — batch continues to it rather than wedging.
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    expect(result.spawned).toContain('batch:b-gate');
  }, 60_000);

  it('#594 AC4: a task-failed gate outcome with zero test output blocks the batch and does not evict the member', async () => {
    const repo = scratchRepo();
    // The pilot attempt-4 shape (docs/agent-traps.md): a `task-failed` whose
    // captured output is only a wrapper script's own framing plus a `tee`
    // error — no test names, no failure markers.
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused'
        ? {
            outcome: 'task-failed',
            outputTail: 'Running focused suite...\ntee: /dev/stderr: No such device or address\n',
          }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2401, mode: 'slot', batch: 'b-unreadable', anchor: 2400, tier: 'mid' },
      { issue: 2402, mode: 'slot', batch: 'b-unreadable', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-unreadable') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    const result = h.tick();
    const batch = findBatch(h.state(), 'b-unreadable');
    // Not evicted: the member's commit/review stands, nothing requeued —
    // exactly #585's block-the-batch path, joined by an evidence-free
    // task-failed rather than only automation-broken/capability-unavailable.
    expect(batch?.evictions).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 2401)?.mode).toBe('slot');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    expect(batch?.member_gates?.['2401']).toMatchObject({
      capability: 'test.focused',
      outcome: 'task-failed',
    });
    expect(h.state().slots.find((s) => s.unit === 'batch:b-unreadable')).toBeUndefined();
    expect(result.failed).toContain('batch:b-unreadable');

    const events = h.deps.journal.read();
    const inconclusive = events.find(
      (e) => e.event === 'gate-inconclusive' && e.unit === 'batch:b-unreadable'
    );
    // The journal names which of the two branches fired (AC3) — the detail
    // says `task-failed`, not `automation-broken`/`capability-unavailable`,
    // so a later run does not have to re-derive it from the gate log.
    expect(inconclusive?.detail).toContain('reported task-failed');
  }, 60_000);

  it('#594 AC5: a task-failed gate outcome with real failing-test output still evicts the member', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused'
        ? {
            outcome: 'task-failed',
            outputTail: 'FAIL src/foo.test.ts\n  ✗ should do the thing\n',
          }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2501, mode: 'slot', batch: 'b-earned', anchor: 2500, tier: 'mid' },
      { issue: 2502, mode: 'slot', batch: 'b-earned', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-earned') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    const result = h.tick();
    const batch = findBatch(h.state(), 'b-earned');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({
      issue: 2501,
      reason: 'incremental-gate-failed:test.focused',
    });
    expect(h.state().entries.find((e) => e.issue === 2501)?.status).toBe('evicted');
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    expect(result.spawned).toContain('batch:b-earned');
  }, 60_000);

  // #594 review: the evidence bar is per capability. A compiler cannot print
  // `FAIL`/`✗`, so holding `typecheck.run` to test-shaped output would route
  // every genuine build break to the block path — and `sched resume --batch`
  // re-runs the same deterministically failing typecheck, so the batch would
  // wedge there with no automated exit, on a failure the member really caused.
  it('#594: a typecheck failure with compiler output evicts the member — the gate does not wedge on a real build break', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'typecheck.run'
        ? {
            outcome: 'task-failed',
            outputTail:
              "src/a.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error in 1 file.\n",
          }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2601, mode: 'slot', batch: 'b-tsc', anchor: 2600, tier: 'mid' },
      { issue: 2602, mode: 'slot', batch: 'b-tsc', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-tsc') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    h.tick();
    const batch = findBatch(h.state(), 'b-tsc');
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({
      issue: 2601,
      reason: 'incremental-gate-failed:typecheck.run',
    });
    expect(batch?.status).toBe('executing');
  }, 60_000);

  // #594 review: `member_gates` must name the gate the batch was ROUTED on.
  // Recording the raw failure instead would show a `task-failed` member on a
  // batch blocked as inconclusive — and name a different capability than
  // `blocked_reason`, which is the one `sched resume --batch` rechecks.
  it('#594: member_gates records the deciding gate, not the unevidenced failure beside it', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'typecheck.run'
        ? { outcome: 'task-failed', outputTail: 'build wrapper: exited 1\n' }
        : { outcome: 'automation-broken', outputTail: 'pnpm filter matched zero projects' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2701, mode: 'slot', batch: 'b-decisive', anchor: 2700, tier: 'mid' },
      { issue: 2702, mode: 'slot', batch: 'b-decisive', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-decisive') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    h.tick();
    const batch = findBatch(h.state(), 'b-decisive');
    expect(batch?.evictions).toHaveLength(0);
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    expect(batch?.member_gates?.['2701']).toMatchObject({
      capability: 'test.focused',
      outcome: 'automation-broken',
    });
  }, 60_000);

  it('#583 AC1: an automation-broken gate outcome blocks the batch instead of evicting the member', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused'
        ? { outcome: 'automation-broken', outputTail: 'pnpm filter matched zero projects' }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2001, mode: 'slot', batch: 'b-inconclusive', anchor: 2000, tier: 'mid' },
      { issue: 2002, mode: 'slot', batch: 'b-inconclusive', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1
    const pid = batchSlotPid(h, 'b-inconclusive') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    const result = h.tick();
    const batch = findBatch(h.state(), 'b-inconclusive');
    // Not evicted: the member's commit/review stands, nothing requeued.
    expect(batch?.evictions).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 2001)?.mode).toBe('slot');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    expect(batch?.member_gates?.['2001']).toMatchObject({
      capability: 'test.focused',
      outcome: 'automation-broken',
      output_tail: 'pnpm filter matched zero projects',
    });
    // The slot is released — the batch is not silently wedged.
    expect(h.state().slots.find((s) => s.unit === 'batch:b-inconclusive')).toBeUndefined();
    expect(result.failed).toContain('batch:b-inconclusive');

    const events = h.deps.journal.read();
    const inconclusive = events.find(
      (e) => e.event === 'gate-inconclusive' && e.unit === 'batch:b-inconclusive'
    );
    expect(inconclusive?.detail).toContain('pnpm filter matched zero projects');
  }, 60_000);

  it('#625: an UNDECLARED capability does NOT block — the batch proceeds on the checks that exist', async () => {
    // REVERSES this test's original assertion (#583 AC1, "capability-unavailable
    // also blocks the batch"). #583's block-the-batch rail is for a DECLARED
    // capability whose machinery could not be trusted; an id nobody wrote down
    // is not a verdict at all, it is a repo that has not opted into this half
    // of the gate. Blocking on it made batching opt-in per repo behind an
    // undocumented, source-only requirement.
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused' ? { outcome: 'capability-unavailable' } : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2101, mode: 'slot', batch: 'b-unavail', anchor: 2100, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-unavail') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const batch = findBatch(h.state(), 'b-unavail');
    expect(batch?.evictions).toHaveLength(0);
    expect(batch?.status).not.toBe('blocked');
    expect(batch?.blocked_reason).toBeNull();

    // The skip is journalled per member: a gate that silently does not run is
    // its own trap (#594's shape), so silence must never read as a pass.
    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2101);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toBe('gate-skipped:test.focused');
  }, 60_000);

  it('#625: a repo declaring NEITHER gate capability still runs the batch', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = () => ({
      outcome: 'capability-unavailable',
    });
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2111, mode: 'slot', batch: 'b-none', anchor: 2110, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-none') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const batch = findBatch(h.state(), 'b-none');
    expect(batch?.status).not.toBe('blocked');
    expect(batch?.evictions).toHaveLength(0);
    // Both halves skipped, both journalled.
    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2111);
    expect(skipped.map((e) => e.reason).sort()).toEqual([
      'gate-skipped:test.focused',
      'gate-skipped:typecheck.run',
    ]);
  }, 60_000);

  it('#625: a DECLARED capability reporting automation-broken still blocks (#583/#585 intact)', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused'
        ? { outcome: 'automation-broken', reason: 'pnpm not found' }
        : { outcome: 'capability-unavailable' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2121, mode: 'slot', batch: 'b-broken', anchor: 2120, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-broken') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    // The undeclared typecheck.run is skipped; the DECLARED-but-broken
    // test.focused still blocks. Mixed repos get per-capability treatment
    // rather than all-or-nothing.
    const batch = findBatch(h.state(), 'b-broken');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    expect(batch?.evictions).toHaveLength(0);
  }, 60_000);

  it('#681: a timeout-shaped automation-broken SKIPS — recorded capability-unavailable, batch proceeds', async () => {
    // A member touching two workspace roots selects a dependents closure that
    // approaches the whole workspace; test.focused cannot finish inside its
    // deadline and is killed. That is a statement about DURATION, not about
    // the harness's reliability — the gate declines the member (skip; the
    // parent's expensive stage covers it) instead of blocking the batch on a
    // machinery-failure verdict the harness never earned.
    const repo = scratchRepo();
    const selection = 'pnpm --filter ...imboard_be --filter ...@imboard/docs run test';
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused'
        ? {
            outcome: 'automation-broken',
            reason: 'command timed out after 900000ms',
            outputTail: selection,
            durationMs: 901102,
          }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2131, mode: 'slot', batch: 'b-timeout', anchor: 2130, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-timeout') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const batch = findBatch(h.state(), 'b-timeout');
    expect(batch?.status).not.toBe('blocked');
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.evictions).toHaveLength(0);
    // AC1/AC2: the recorded outcome names the DECLINE, and the resolved
    // selection + duration ride beside it so breadth and cost are visible —
    // this record IS the unfavourable change-shape case, recorded.
    expect(batch?.member_gates?.['2131']).toMatchObject({
      capability: 'test.focused',
      outcome: 'capability-unavailable',
      output_tail: selection,
      duration_ms: 901102,
    });
    // The skip is journalled under a DISTINCT slug — "the gate declined, it
    // needed more time" must not read as #625's "never declared", and neither
    // may read as a pass (#594's shape).
    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2131);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toBe('gate-skipped-timeout:test.focused');
    expect(skipped[0]?.detail).toContain('command timed out after 900000ms');
  }, 60_000);

  it('#681: a genuine automation-broken beside a timeout still blocks — on the genuine one', async () => {
    const repo = scratchRepo();
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'typecheck.run'
        ? { outcome: 'automation-broken', reason: 'pnpm not found' }
        : {
            outcome: 'automation-broken',
            reason: 'command timed out after 900000ms',
            durationMs: 901102,
          };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2141, mode: 'slot', batch: 'b-mixed', anchor: 2140, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-mixed') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    // The timeout half skips; the genuine machinery failure still blocks —
    // and #594's invariant holds: member_gates names the gate the batch was
    // ROUTED on (typecheck.run), not the timed-out one beside it.
    const batch = findBatch(h.state(), 'b-mixed');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:typecheck.run');
    expect(batch?.member_gates?.['2141']).toMatchObject({
      capability: 'typecheck.run',
      outcome: 'automation-broken',
    });
  }, 60_000);

  it('#681: sched resume --batch dissolves the block when the recheck classifies a timeout', async () => {
    const repo = scratchRepo();
    // Blocked by the OLD verdict logic on an automation-broken whose shape a
    // newer build can classify as a timeout.
    let testFocusedOutcome: CapabilityGateResult = { outcome: 'automation-broken' };
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused' ? testFocusedOutcome : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2151, mode: 'slot', batch: 'b-resume-timeout', anchor: 2150, tier: 'mid' },
      { issue: 2152, mode: 'slot', batch: 'b-resume-timeout', tier: 'mid' },
    ]);

    h.tick();
    const pid = batchSlotPid(h, 'b-resume-timeout') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    expect(findBatch(h.state(), 'b-resume-timeout')?.status).toBe('blocked');

    const batchDeps = batchDispatchDepsFrom(h, capability);
    const dispatch = resolveDispatch(h.config);

    testFocusedOutcome = {
      outcome: 'automation-broken',
      reason: 'command timed out after 900000ms',
      outputTail: 'pnpm --filter ...imboard_be run test',
      durationMs: 901102,
    };
    const resumed = resumeBlockedGate(
      batchDeps,
      h.config,
      dispatch,
      'b-resume-timeout',
      new Date()
    );
    expect(resumed).toMatchObject({
      outcome: 'skipped',
      capability: 'test.focused',
      skippedBy: 'timeout',
    });
    const batch = findBatch(h.state(), 'b-resume-timeout');
    // The block dissolves: the gate declines, the member's own review stands,
    // and the batch advances exactly as an `ok` recheck would advance it.
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    expect(batch?.member_gates?.['2151']).toMatchObject({
      capability: 'test.focused',
      outcome: 'capability-unavailable',
      duration_ms: 901102,
    });
    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2151);
    expect(skipped.at(-1)?.reason).toBe('gate-skipped-timeout:test.focused');
  }, 60_000);

  it('#1281: a fast exit-3 DECLINE skips the member gate — never gate-inconclusive — and the gate sees the integration ref', async () => {
    // A downstream repo's test.focused declines with exit 3 when the change
    // needs full verification. `cap run` reports that as capability-unavailable
    // WITH the command's exit code; the gate must skip (the batch gate covers
    // the union), not block the batch as `gate-inconclusive:test.focused`.
    const repo = scratchRepo();
    const seen: Array<{
      id: string;
      ctx: CapabilityGateContext | undefined;
      mergeBase: string | null;
    }> = [];
    const capability = (
      worktree: string,
      id: string,
      ctx?: CapabilityGateContext
    ): CapabilityGateResult => {
      seen.push({
        id,
        ctx,
        // #1284: what the fork point must equal, computed where the gate runs.
        mergeBase: ctx?.integrationRef
          ? gitAt(['merge-base', ctx.integrationRef, 'HEAD'], worktree).trim()
          : null,
      });
      return id === 'test.focused'
        ? {
            outcome: 'capability-unavailable',
            exitCode: 3,
            reason: 'command declined: exited 3 (capability-unavailable) after 12ms',
            outputTail: 'root lockfile changed — needs full verification',
            durationMs: 12,
          }
        : { outcome: 'ok' };
    };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2161, mode: 'slot', batch: 'b-decline', anchor: 2160, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-decline') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const batch = findBatch(h.state(), 'b-decline');
    expect(batch?.status).not.toBe('blocked');
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.evictions).toHaveLength(0);
    expect(batch?.member_gates?.['2161']).toMatchObject({
      capability: 'test.focused',
      outcome: 'capability-unavailable',
      duration_ms: 12,
    });
    const events = h.deps.journal.read();
    expect(events.some((e) => e.event === 'gate-inconclusive' && e.issue === 2161)).toBe(false);
    const skipped = events.filter((e) => e.event === 'gate-skipped' && e.issue === 2161);
    expect(skipped).toHaveLength(1);
    // A distinct slug: not #625's "never declared", not #681's timeout.
    expect(skipped[0]?.reason).toBe('gate-skipped-declined:test.focused');
    expect(skipped[0]?.detail).toContain('needs full verification');

    // Both member gates were told which batch they gate and the integration
    // branch the member forked from — not the batch's target branch.
    const gateCalls = seen.filter((c) => c.id === 'typecheck.run' || c.id === 'test.focused');
    expect(gateCalls).toHaveLength(2);
    for (const call of gateCalls) {
      // #1284: plus the member's fork-point SHA, which resolves in any clone.
      expect(call.mergeBase).toMatch(/^[0-9a-f]{40}$/);
      expect(call.ctx).toEqual({
        batchId: 'b-decline',
        integrationRef: batch?.branch,
        forkPoint: call.mergeBase,
        // #1303: the live member gate may reuse a recorded pass of the same step.
        issue: 2161,
        resumable: true,
      });
    }
    expect(batch?.branch).toMatch(/^batch\//);
  }, 60_000);

  it('#1281: an undeclared id (capability-unavailable, no exit code) keeps the #625 slug', async () => {
    const repo = scratchRepo();
    const capability = (_worktree: string, id: string): CapabilityGateResult =>
      id === 'test.focused'
        ? { outcome: 'capability-unavailable', exitCode: null }
        : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([{ issue: 2171, mode: 'slot', batch: 'b-undecl', anchor: 2170, tier: 'mid' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-undecl') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2171);
    expect(skipped.map((e) => e.reason)).toEqual(['gate-skipped:test.focused']);
  }, 60_000);

  it('#1284: the fork point resolves in a separate clone that has only origin/<integration>', () => {
    const repo = scratchRepo();
    gitAt(['checkout', '-b', 'batch/b-fork'], repo);
    fs.writeFileSync(path.join(repo, 'sibling.txt'), 'landed sibling\n');
    gitAt(['add', '.'], repo);
    gitAt(['commit', '-m', 'sibling landed'], repo);
    gitAt(['push', '-u', 'origin', 'batch/b-fork'], repo);
    const integrationTip = gitAt(['rev-parse', 'HEAD'], repo).trim();

    // The pool-claim shape: a SEPARATE clone, member branch re-pointed at
    // origin/<integration>, no local integration branch.
    const origin = gitAt(['remote', 'get-url', 'origin'], repo).trim();
    const clone = path.join(tmpDir('sched-pool-clone-'), 'clone');
    execFileSync('git', ['clone', '--quiet', origin, clone], { stdio: 'ignore' });
    gitAt(['config', 'user.email', 'sched@test'], clone);
    gitAt(['config', 'user.name', 'sched test'], clone);
    gitAt(['checkout', '-B', 'batch/b-fork-m2', 'origin/batch/b-fork'], clone);
    fs.writeFileSync(path.join(clone, 'member.txt'), 'member change\n');
    gitAt(['add', '.'], clone);
    gitAt(['commit', '-m', 'member change'], clone);
    expect(() => gitAt(['rev-parse', '--verify', 'refs/heads/batch/b-fork'], clone)).toThrow();

    const deps = { exec: createExecFn() } as unknown as BatchDispatchDeps;
    expect(resolveMemberForkPoint(deps, clone, 'batch/b-fork')).toBe(integrationTip);

    // A sibling lands on the integration branch AFTER the member forked: the
    // fork point stays the original commit, not the new tip.
    fs.writeFileSync(path.join(repo, 'sibling2.txt'), 'later sibling\n');
    gitAt(['add', '.'], repo);
    gitAt(['commit', '-m', 'later sibling landed'], repo);
    gitAt(['push', 'origin', 'batch/b-fork'], repo);
    gitAt(['fetch', 'origin'], clone);
    const newTip = gitAt(['rev-parse', 'origin/batch/b-fork'], clone).trim();
    expect(newTip).not.toBe(integrationTip);
    expect(resolveMemberForkPoint(deps, clone, 'batch/b-fork')).toBe(integrationTip);
    // The local-branch case resolves the same way in the original repo.
    gitAt(['checkout', '-b', 'batch/b-fork-m3', integrationTip], repo);
    fs.writeFileSync(path.join(repo, 'member3.txt'), 'member three\n');
    gitAt(['add', '.'], repo);
    gitAt(['commit', '-m', 'member three'], repo);
    expect(resolveMemberForkPoint(deps, repo, 'batch/b-fork')).toBe(integrationTip);
    // Neither ref resolves → null (the gate then runs without a fork point).
    expect(resolveMemberForkPoint(deps, clone, 'batch/no-such-branch')).toBeNull();
    // A ref that fails the shape check never reaches git argv.
    expect(resolveMemberForkPoint(deps, clone, '--upload-pack=x')).toBeNull();
  });

  it('#1281: sched resume --batch dissolves a block when the recheck is an exit-3 decline (no integration ref on recheck)', async () => {
    const repo = scratchRepo();
    // Blocked by the pre-#1281 classification: a fast exit 3 under
    // min_duration_ms read as automation-broken.
    let testFocusedOutcome: CapabilityGateResult = {
      outcome: 'automation-broken',
      reason: 'exited 3 after 2968ms — below min_duration_ms=3000ms',
    };
    const recheckCtx: Array<CapabilityGateContext | undefined> = [];
    const capability = (
      _worktree: string,
      id: string,
      ctx?: CapabilityGateContext
    ): CapabilityGateResult => {
      if (id !== 'test.focused') return { outcome: 'ok' };
      recheckCtx.push(ctx);
      return testFocusedOutcome;
    };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2181, mode: 'slot', batch: 'b-resume-decline', anchor: 2180, tier: 'mid' },
      { issue: 2182, mode: 'slot', batch: 'b-resume-decline', tier: 'mid' },
    ]);

    h.tick();
    const pid = batchSlotPid(h, 'b-resume-decline') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    expect(findBatch(h.state(), 'b-resume-decline')?.blocked_reason).toBe(
      'gate-inconclusive:test.focused'
    );

    testFocusedOutcome = {
      outcome: 'capability-unavailable',
      exitCode: 3,
      reason: 'command declined: exited 3 (capability-unavailable) after 2968ms',
      durationMs: 2968,
    };
    const resumed = resumeBlockedGate(
      batchDispatchDepsFrom(h, capability),
      h.config,
      resolveDispatch(h.config),
      'b-resume-decline',
      new Date()
    );

    // #1284: the caller can tell a decline from a timeout.
    expect(resumed).toMatchObject({
      outcome: 'skipped',
      capability: 'test.focused',
      skippedBy: 'declined',
    });
    const batch = findBatch(h.state(), 'b-resume-decline');
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    expect(batch?.member_gates?.['2181']).toMatchObject({
      capability: 'test.focused',
      outcome: 'capability-unavailable',
      duration_ms: 2968,
    });
    const skipped = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-skipped' && e.issue === 2181);
    expect(skipped.at(-1)?.reason).toBe('gate-skipped-declined:test.focused');
    // The recheck names the batch but NOT the integration ref: the member may
    // already have landed, so merge-base(<ref>, HEAD) would be an empty diff.
    // #1303: and never `resumable` — an operator's recheck always runs the gate.
    expect(recheckCtx.at(-1)).toEqual({ batchId: 'b-resume-decline', issue: 2181 });
  }, 60_000);

  it('#583 AC4: sched resume --batch re-runs the gate — still inconclusive stays blocked, then a passing recheck completes the member', async () => {
    const repo = scratchRepo();
    let testFocusedOutcome: CapabilityGateResult = { outcome: 'automation-broken' };
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused' ? testFocusedOutcome : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      capability,
      profiles: (truthDir) => ({
        glm: {
          command: [
            'node',
            FAKE_AGENT,
            '--mode=batch',
            '--profile-member=glm',
            `--milestones-dir=${truthDir}`,
          ],
          tier_models: { mechanical: 'glm-flash', mid: 'glm-5.3', strong: 'glm-strong' },
        },
      }),
    });
    h.enqueue([
      { issue: 2201, mode: 'slot', batch: 'b-resume', anchor: 2200, tier: 'mid', dispatch: 'glm' },
      { issue: 2202, mode: 'slot', batch: 'b-resume', tier: 'mid', dispatch: 'glm' },
    ]);

    h.tick();
    const pid = batchSlotPid(h, 'b-resume') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    expect(findBatch(h.state(), 'b-resume')?.status).toBe('blocked');

    const batchDeps = batchDispatchDepsFrom(h, capability);
    const dispatch = resolveDispatch(h.config);

    testFocusedOutcome = { outcome: 'automation-broken', outputTail: 'still cannot run the suite' };
    const stillBlocked = resumeBlockedGate(batchDeps, h.config, dispatch, 'b-resume', new Date());
    expect(stillBlocked).toMatchObject({
      outcome: 'still-blocked',
      capability: 'test.focused',
      // Which branch blocked it: the capability could not reach a verdict —
      // distinct from a task-failed it could not evidence (#594), which needs
      // a different fix from the operator.
      blockedBy: 'inconclusive',
    });
    expect(findBatch(h.state(), 'b-resume')?.status).toBe('blocked');
    // A still-blocked recheck is not silent (#583 review) — it leaves the
    // same audit trail (journal + member_gates) the live gate does.
    expect(findBatch(h.state(), 'b-resume')?.member_gates?.['2201']).toMatchObject({
      capability: 'test.focused',
      outcome: 'automation-broken',
      output_tail: 'still cannot run the suite',
    });
    const inconclusiveEvents = h.deps.journal
      .read()
      .filter((e) => e.event === 'gate-inconclusive' && e.unit === 'batch:b-resume');
    // The resume recheck's own event, not the original live-gate block.
    expect(inconclusiveEvents.at(-1)?.detail).toContain('still cannot run the suite');

    testFocusedOutcome = { outcome: 'ok' };
    const resumed = resumeBlockedGate(batchDeps, h.config, dispatch, 'b-resume', new Date());
    expect(resumed).toMatchObject({ outcome: 'completed', capability: 'test.focused' });
    const batch = findBatch(h.state(), 'b-resume');
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.status).toBe('executing');
    expect(batch?.executing_member).toBe(2);
    // member_gates reflects the resolution, not the stale pre-resume verdict.
    expect(batch?.member_gates?.['2201']).toMatchObject({
      capability: 'test.focused',
      outcome: 'ok',
    });
    const nextMember = h.deps.journal
      .read()
      .find((event) => event.event === 'spawned' && event.issue === 2202);
    expect(nextMember?.cmd).toContain('--profile-member=glm');
  }, 60_000);

  it('#583 AC4: sched resume --batch evicts the member when the recheck confirms a real task-failed', async () => {
    const repo = scratchRepo();
    let testFocusedOutcome: CapabilityGateResult = { outcome: 'automation-broken' };
    const capability: (worktree: string, id: string) => CapabilityGateResult = (_worktree, id) =>
      id === 'test.focused' ? testFocusedOutcome : { outcome: 'ok' };
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, capability });
    h.enqueue([
      { issue: 2301, mode: 'slot', batch: 'b-resume-evict', anchor: 2300, tier: 'mid' },
      { issue: 2302, mode: 'slot', batch: 'b-resume-evict', tier: 'mid' },
    ]);

    h.tick();
    const pid = batchSlotPid(h, 'b-resume-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    expect(findBatch(h.state(), 'b-resume-evict')?.status).toBe('blocked');

    const batchDeps = batchDispatchDepsFrom(h, capability);
    const dispatch = resolveDispatch(h.config);

    testFocusedOutcome = { outcome: 'task-failed' };
    const resumed = resumeBlockedGate(batchDeps, h.config, dispatch, 'b-resume-evict', new Date());
    expect(resumed).toMatchObject({ outcome: 'evicted', capability: 'test.focused' });
    const batch = findBatch(h.state(), 'b-resume-evict');
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.evictions).toHaveLength(1);
    expect(batch?.evictions[0]).toMatchObject({
      issue: 2301,
      reason: 'incremental-gate-failed:test.focused',
    });
    expect(batch?.status).toBe('executing');
    // member_gates reflects the recheck's task-failed verdict, not the
    // stale automation-broken it was blocked on.
    expect(batch?.member_gates?.['2301']).toMatchObject({
      capability: 'test.focused',
      outcome: 'task-failed',
    });
  }, 60_000);

  it('#561 AC1/AC3: a cold batch worktree is warmed (node_modules present) before member 1 dispatches', async () => {
    const repo = scratchRepoWithPackageJson();
    // `--require-dep=dummy-dep`: member 1's FIRST action resolves
    // `node_modules/dummy-dep` under the worktree the prompt names — AC3's
    // "a member's first command depends on `node_modules` and passes",
    // literally, not just a precondition check from outside the member.
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=dummy-dep'], { maxSlots: 1 });
    h.enqueue([{ issue: 1101, mode: 'slot', batch: 'b-warm', anchor: 1100, tier: 'mid' }]);
    // b-warm is already sealed forming → ready by enqueueEntries

    // Tick 1: batch-setup (no warm spares available — `poolClaimPath` defaults
    // to null — so this is the cold `git worktree add` path) runs a REAL `npm
    // install` against the worktree before member 1 is spawned in the SAME
    // synchronous call, then member 1 dispatches.
    const result = h.tick();
    expect(result.spawned).toEqual(['batch:b-warm']);
    const batch = findBatch(h.state(), 'b-warm');
    expect(batch?.pool_claimed).toBe(false);
    expect(fs.existsSync(path.join(batch?.worktree as string, 'node_modules', 'dummy-dep'))).toBe(
      true
    );
    // AC1: the warm step is journaled with the elapsed time appended to `detail`.
    const events = h.deps.journal.read();
    const warmupDone = events.find(
      (e) => e.event === 'batch-warmup-done' && e.unit === 'batch:b-warm'
    );
    expect(warmupDone?.detail).toMatch(/^pm:npm:1cmds \d+ms$/);

    const pid = batchSlotPid(h, 'b-warm') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    // The member's own first-command dependency check passed — it posted
    // `review done`, not a died-before-doing-anything env-cold exit (AC3/AC4).
    const milestone = JSON.parse(fs.readFileSync(path.join(h.truthDir, '1101.json'), 'utf8'));
    expect(milestone).toMatchObject({ phase: 'review', status: 'done' });
  }, 60_000);

  it('#561: a failed warm command blocks batch-setup (reason names the failing step) and cleans up the branch/worktree', async () => {
    const repo = scratchRepoWithPackageJson();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, failWarmupCommand: 'npm' });
    h.enqueue([{ issue: 1301, mode: 'slot', batch: 'b-warmfail', anchor: 1300, tier: 'mid' }]);
    // b-warmfail is already sealed forming → ready by enqueueEntries

    const result = h.tick(); // batch-setup: cold path, `npm install` forced to fail
    expect(result.failed).toContain('batch:b-warmfail');
    const batch = findBatch(h.state(), 'b-warmfail');
    expect(batch?.status).toBe('ready'); // never left `ready` — setup did not land
    expect(batch?.worktree).toBeNull();

    const events = h.deps.journal.read();
    const warmupFailed = events.find(
      (e) => e.event === 'batch-warmup-failed' && e.unit === 'batch:b-warmfail'
    );
    expect(warmupFailed?.detail).toMatch(/^pm:1\/1:npm \d+ms$/);
    const setupFailed = events.find(
      (e) => e.event === 'batch-setup-failed' && e.unit === 'batch:b-warmfail'
    );
    expect(setupFailed?.detail).toBe('warmup-failed:pm:1/1:npm');

    // Cleanup restores the "all-or-nothing" contract: the branch pushed and
    // worktree created before the warm step ran are both gone, so a retry
    // does not deterministically die at `branch-create-failed` forever.
    const branch = `batch/b-warmfail-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
    const remoteBranches = execFileSync('git', ['branch', '-r'], { cwd: repo, encoding: 'utf8' });
    expect(remoteBranches).not.toContain(branch);
    const worktreeList = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
    expect(worktreeList).not.toContain(`batch-b-warmfail`);
  }, 60_000);

  // --- #677: per-member worktrees off the integration branch (RFC-0001 §J.3) ---

  it('#677 AC5: each member is dispatched into its OWN worktree on its OWN branch off the integration branch, and lands there when verified', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=member-work.txt'], {
      maxSlots: 1,
    });
    h.enqueue([
      { issue: 1501, mode: 'slot', batch: 'b-members', anchor: 1500, tier: 'mid' },
      { issue: 1502, mode: 'slot', batch: 'b-members', tier: 'mid' },
    ]);

    // Tick 1: batch-setup + member 1 dispatched into its OWN worktree.
    h.tick();
    let batch = findBatch(h.state(), 'b-members');
    expect(batch?.status).toBe('executing');
    const integrationBranch = batch?.branch as string;
    const m1Worktree = batch?.member_worktree as string;
    const m1Branch = batch?.member_branch as string;
    // The member branch is per-member and NOT the integration branch.
    expect(m1Branch).toBe(memberBranchFor('b-members', 1, 1501));
    expect(m1Branch).not.toBe(integrationBranch);
    // The worktree exists, is ON the member branch, and is clean — the three
    // git preconditions member-cycle's Step 0 asserts.
    expect(fs.existsSync(m1Worktree)).toBe(true);
    expect(gitAt(['branch', '--show-current'], m1Worktree).trim()).toBe(m1Branch);
    expect(gitAt(['status', '--porcelain'], m1Worktree).trim()).toBe('');
    // The member branch was cut OFF the integration branch (identical tip at
    // spawn time — the serial model's cut-from-tip invariant), and was pushed
    // so the member can commit to it.
    const integrationTip = gitAt(['rev-parse', integrationBranch], repo).trim();
    expect(gitAt(['rev-parse', m1Branch], repo).trim()).toBe(integrationTip);
    expect(gitAt(['ls-remote', 'origin', m1Branch], repo)).toContain(m1Branch);

    // The member agent commits INTO THE WORKTREE THE PROMPT NAMED (the fake
    // agent parses `worktree=` from its prompt, exactly like a real agent
    // cd-ing in) — on the member branch, never the integration branch.
    let pid = batchSlotPid(h, 'b-members') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    expect(fs.existsSync(path.join(m1Worktree, 'member-work.txt'))).toBe(true);
    expect(gitAt(['log', '--format=%s', '-1', m1Branch], m1Worktree)).toContain('(#1501)');

    // Member 1 completes → its work LANDS on the integration branch
    // (fast-forward) → member 2 dispatched into a DIFFERENT worktree.
    h.tick();
    batch = findBatch(h.state(), 'b-members');
    expect(batch?.executing_member).toBe(2);
    const integrationLog = gitAt(['log', '--format=%s', `origin/main..${integrationBranch}`], repo);
    expect(integrationLog).toContain('(#1501)');
    // Member 1's own tree is gone (landed → torn down, fields cleared).
    expect(fs.existsSync(m1Worktree)).toBe(false);
    // Member 2's context is already recorded by its spawn.
    const m2Worktree = batch?.member_worktree as string;
    const m2Branch = batch?.member_branch as string;
    expect(m2Worktree).not.toBe(m1Worktree);
    expect(fs.existsSync(m2Worktree)).toBe(true);
    expect(m2Branch).toBe(memberBranchFor('b-members', 2, 1502));
    // Member 2 branched off the INTEGRATION TIP THAT INCLUDES member 1 — the
    // serial model's "members see prior members' work" invariant.
    expect(gitAt(['rev-parse', m2Branch], repo).trim()).toBe(
      gitAt(['rev-parse', integrationBranch], repo).trim()
    );

    // Member 2 (the last) completes → lands → aggregate suite → tail.
    pid = batchSlotPid(h, 'b-members') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    batch = findBatch(h.state(), 'b-members');
    expect(batch?.status).toBe('reviewing');
    const finalLog = gitAt(['log', '--format=%s', `origin/main..${integrationBranch}`], repo);
    expect(finalLog).toContain('(#1501)');
    expect(finalLog).toContain('(#1502)');
    expect(fs.existsSync(m2Worktree)).toBe(false);

    // The batch still ships end-to-end on the integration branch.
    pid = batchSlotPid(h, 'b-members') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const parked = h.tick();
    expect(parked.parked).toEqual(['batch:b-members']);
  }, 60_000);

  it('#677: a gate-blocked member LANDS before the batch blocks (F.11: the commit stays on the branch)', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=blocked-work.txt'], {
      maxSlots: 1,
      // #594's unevidenced-failure shape: the gate cannot reach a verdict.
      capability: UNEVIDENCED_GATE_FAILS,
    });
    h.enqueue([{ issue: 1511, mode: 'slot', batch: 'b-blocked', anchor: 1510, tier: 'mid' }]);

    h.tick(); // batch-setup + member 1 (into its own worktree)
    const pid = batchSlotPid(h, 'b-blocked') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // gate blocks → member lands FIRST, then the batch blocks

    const batch = findBatch(h.state(), 'b-blocked');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    // The member's verified-shape work is on the INTEGRATION branch — the
    // operator-facing surface — even though the gate never said ok.
    const log = gitAt(['log', '--format=%s', `origin/main..${batch?.branch as string}`], repo);
    expect(log).toContain('(#1511)');
    // The member worktree SURVIVES the block — `sched resume --batch`'s
    // recheck runs against the member's tree.
    expect(fs.existsSync(batch?.member_worktree as string)).toBe(true);
  }, 60_000);

  it("#677: an evicted member's commits NEVER land — its worktree is torn down and the batch continues", async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=doomed-work.txt', '--evict-members=1521'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 1521, mode: 'slot', batch: 'b-evict', anchor: 1520, tier: 'mid' },
      { issue: 1522, mode: 'slot', batch: 'b-evict', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (1521 — will self-report blocked)
    let pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    // The fake agent commits BEFORE posting blocked — the worktree holds a
    // real commit that must never reach the integration branch.
    const batch1 = findBatch(h.state(), 'b-evict');
    expect(fs.existsSync(path.join(batch1?.member_worktree as string, 'doomed-work.txt'))).toBe(
      true
    );

    h.tick(); // reconcile: self-blocked → evict directly → NO landing
    let batch = findBatch(h.state(), 'b-evict');
    expect(batch?.evictions.map((e) => e.issue)).toEqual([1521]);
    const log = gitAt(['log', '--format=%s', `origin/main..${batch?.branch as string}`], repo);
    expect(log).not.toContain('(#1521)');
    // The evicted member's tree is gone; the local branch (unmerged) is gone.
    expect(fs.existsSync(batch1?.member_worktree as string)).toBe(false);
    expect(gitAt(['branch', '--list', memberBranchFor('b-evict', 1, 1521)], repo).trim()).toBe('');

    // The batch continues: member 2 dispatches, completes, lands.
    pid = batchSlotPid(h, 'b-evict') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    batch = findBatch(h.state(), 'b-evict');
    const log2 = gitAt(['log', '--format=%s', `origin/main..${batch?.branch as string}`], repo);
    expect(log2).toContain('(#1522)');
    expect(log2).not.toContain('(#1521)');
  }, 60_000);

  it('#677: a takeover redispatch resumes in the SAME member worktree (state, not re-derivation)', async () => {
    const repo = scratchRepo();
    // require-dep makes attempt 1 die with NO milestone (exit 1) — the
    // precondition for the #629 api-error classification and the in-place
    // retry this test exists to pin.
    const h = batchHarness(repo, ['--mode=batch', '--require-dep=dep-1531'], { maxSlots: 1 });
    h.enqueue([{ issue: 1531, mode: 'slot', batch: 'b-takeover', anchor: 1530, tier: 'mid' }]);

    h.tick(); // batch-setup + member 1
    const first = findBatch(h.state(), 'b-takeover');
    const worktree = first?.member_worktree as string;
    // The naming convention the whole recovery surface re-derives from.
    expect(first?.member_branch).toBe('batch/b-takeover-m1-1531');

    // Member 1 dies on a confirmed provider API error (the #629 shape) —
    // classified, NOT evicted; a later tick's "same wedge" retry
    // (spawnMemberContinuation) redispatches it in place.
    let pid = batchSlotPid(h, 'b-takeover') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    writeApiErrorLog(batchMemberLogPath(h.deps.store.runsDir, 'b-takeover', 1, 1531));
    h.tick(); // classifies the 429 — no eviction
    expect(findBatch(h.state(), 'b-takeover')?.evictions).toHaveLength(0);

    // "Fix the env" so attempt 2 gets past the dep check: the marker goes
    // into the SAME member worktree the retry will reuse.
    fs.mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'node_modules', 'dep-1531'), 'fixed\n');

    // Drive until the member has been spawned a SECOND time (the in-place
    // retry — one tick classifies the 429, the next wedge-retries; the fake
    // agent may then complete within that same tick). Member dispatches only
    // (the tail agent's own `spawned` event has no issue and fires later).
    // The durable evidence of the in-place resume is the journal: BOTH
    // member attempts name the SAME worktree — the retry reused the tree
    // instead of re-branching.
    const memberSpawns = (): unknown[] =>
      h.deps.journal
        .read()
        .filter((e) => e.event === 'spawned' && e.unit === 'batch:b-takeover' && e.issue === 1531);
    let guard = 0;
    while (memberSpawns().length < 2 && guard < 4) {
      h.tick();
      guard++;
    }
    expect(findBatch(h.state(), 'b-takeover')?.evictions).toHaveLength(0);
    const spawnedEvents = memberSpawns();
    expect(spawnedEvents.length).toBe(2);
    for (const evt of spawnedEvents) {
      expect((evt as unknown as { worktree: string }).worktree).toBe(worktree);
    }

    // Drive to the tail: the retried member completed → landed → reviewing.
    guard = 0;
    while (findBatch(h.state(), 'b-takeover')?.status !== 'reviewing' && guard < 4) {
      pid = batchSlotPid(h, 'b-takeover') as number | undefined;
      if (pid !== undefined) await waitUntilDead(h.spawnDeps, pid);
      h.tick();
      guard++;
    }
    const done = findBatch(h.state(), 'b-takeover');
    expect(done?.status).toBe('reviewing');
    expect(fs.existsSync(worktree)).toBe(false);
  }, 60_000);

  it('#561 AC2: a pool-claimed batch worktree skips the warm step (already warm)', async () => {
    const repo = scratchRepoWithPackageJson();
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const batchId = 'b-pool';
    const branch = `batch/${batchId}-${date}`;
    // Simulate an already-warm pool worktree: a real second worktree of the
    // same repo, checked out on the branch batch-setup will ask the (faked)
    // pool CLI to claim.
    const poolWorktree = tmpDir('sched-batch-pool-');
    execFileSync('git', ['worktree', 'add', '-b', branch, poolWorktree, 'main'], {
      cwd: repo,
      stdio: 'ignore',
    });

    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1, poolClaimPath: poolWorktree });
    h.enqueue([{ issue: 1201, mode: 'slot', batch: batchId, anchor: 1200, tier: 'mid' }]);
    // b-pool is already sealed forming → ready by enqueueEntries

    h.tick(); // batch-setup (claims poolWorktree, pushes the branch) + member 1
    const batch = findBatch(h.state(), batchId);
    expect(batch?.pool_claimed).toBe(true);
    expect(batch?.worktree).toBe(poolWorktree);
    // No warm step ran for the BATCH tree: `package.json`/`vendor/dummy-dep`
    // came from `main`'s history (same as the AC1/AC3 repo), so if the warm
    // step had run `node_modules` would exist — it does not, because a pool
    // claim skips it. (#677: the MEMBER worktree legitimately takes the cold
    // path — the stateful claim fake gives the batch the only warm spare —
    // so a `batch-warmup-done` event may exist; what must never happen is a
    // warm FAILURE.)
    expect(fs.existsSync(path.join(poolWorktree, 'node_modules'))).toBe(false);
    expect(h.deps.journal.read().some((e) => e.event === 'batch-warmup-failed')).toBe(false);

    let pid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    // Drive the single-member batch to `done` — this is the regression case
    // for `teardownBatch`'s containment check (#561): `poolWorktree` lives
    // under `os.tmpdir()`, outside BOTH roots `isSafeWorktree` accepts
    // (`<repo>/worktrees`, `<repo>/../worktrees`), exactly like a real pool
    // configured with a non-default `pool_dir` — teardown must skip that
    // check for a pool-claimed batch rather than reject the path and leak
    // the pool entry forever.
    h.tick(); // member 1 (last) green → aggregate suite → reviewing → tail spawned
    pid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const parked = h.tick(); // tail posts batch-review done + batch-ship awaiting-merge
    expect(parked.parked).toEqual([`batch:${batchId}`]);

    fs.writeFileSync(
      path.join(h.truthDir, '9000.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: new Date().toISOString() })
    );
    h.tick(); // merge accepted → deployed
    expect(findBatch(h.state(), batchId)?.status).toBe('deployed');

    h.tick(); // report agent dispatched
    pid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);

    const result = h.tick(); // batch-report done → reported → done → teardown
    expect(result.completed).toEqual([`batch:${batchId}`]);
    const finalBatch = findBatch(h.state(), batchId);
    expect(finalBatch?.status).toBe('done');
    // The containment check did NOT reject the pool-claimed path (it would
    // have, pre-fix, since `poolWorktree` lives outside both roots
    // `isSafeWorktree` accepts) — teardown reached the pool `return` path and
    // the (mocked) pool self-check reported `warm`. A pool return recycles
    // the directory rather than deleting it, unlike the cold `git worktree
    // remove` path, so the worktree still existing on disk is expected here.
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'teardown-failed' && e.unit === `batch:${batchId}`)
    ).toBe(false);
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'teardown-done' && e.unit === `batch:${batchId}`)
    ).toBe(true);
  }, 60_000);
});

/**
 * The shared base of the slotless batch harnesses (#638): a fresh store and
 * journal, a controllable clock, throwing `spawn`/`exec`/`runSuite` stubs and
 * the `BatchDispatchDeps` wiring. `seed` supplies the harness's own state
 * (placing the batch/slot through the real transition rail); the caller
 * supplies the stubbed `groundTruth`.
 */
function slotlessBatchHarness(
  prefix: string,
  groundTruth: GroundTruth,
  seed: (state: SchedState, setupAt: Date) => SchedState
) {
  const store = new SchedStore(tmpDir(prefix));
  const journal = new Journal(store.dir);
  const setupAt = new Date('2026-09-06T12:00:00.000Z');
  let currentNow = setupAt;
  const state = seed(store.load(), setupAt);
  store.withLock(() => ({ state, result: undefined }));

  const spawnDeps: SpawnDeps = {
    spawn: () => {
      throw new Error('must not spawn in this test');
    },
    kill: () => true,
    isAlive: () => true, // any seeded agent is genuinely still running
    processStart: () => null,
  };
  const config: SchedConfig = { max_slots: 1 };
  const dispatch = resolveDispatch(config);
  const deps: BatchDispatchDeps = {
    store,
    journal,
    groundTruth,
    spawnDeps,
    now: () => currentNow,
    repoDir: store.dir,
    exec: () => {
      throw new Error('must not exec in this test');
    },
    runSuite: () => {
      throw new Error('must not run the aggregate suite in this test');
    },
  };
  return {
    store,
    journal,
    now: () => currentNow,
    advanceNow: (at: string) => {
      currentNow = new Date(at);
    },
    tick: () => runBatchTick(deps, config, dispatch),
  };
}

/**
 * #610: a lightweight harness for `reconcileMemberSlot`'s stale-milestone
 * dedup, deliberately WITHOUT `batchHarness`'s real git worktree / real
 * spawned fake-agent process. The scenario under test — a leftover terminal
 * milestone from a PREVIOUS batch run of this member reads as stale against
 * the CURRENT dispatch's `spawned_at` — starts mid-run (batch already
 * `executing`, slot already `running`), and the real fake-agent posts a
 * FRESH milestone the instant it is spawned, racing out any hand-written
 * stale one before a tick could ever observe it. Placing the batch/slot
 * directly with `assignToIdleSlot`/`transitionBatch` and driving
 * `runBatchTick` (not the full `tick()`) skips `claimAndSetup` entirely, so
 * no worktree, `exec`, or suite ever needs to be real.
 */
function staleMilestoneHarness(memberIssue: number, batchId: string, anchor: number) {
  let milestone: GroundTruthMilestone | null = null;
  let slotId = 0;
  const base = slotlessBatchHarness(
    'sched-batch-stale-',
    stubGroundTruth({ latestMilestone: () => milestone }),
    (seeded, setupAt) => {
      let state = enqueueEntries(
        seeded,
        [{ issue: memberIssue, mode: 'slot', batch: batchId, anchor, tier: 'mid' }],
        setupAt
      );
      // enqueueEntries already seals a fresh batch forming → ready.
      state = transitionBatch(state, batchId, 'executing', { executing_member: 1 }, setupAt);
      const assigned = assignToIdleSlot(state, `batch:${batchId}`, 'member', setupAt);
      slotId = assigned.slotId;
      return transitionSlot(
        assigned.state,
        slotId,
        'running',
        { pid: 4242, pid_start: null },
        setupAt
      );
    }
  );
  const { store, journal } = base;

  return {
    journal,
    slotId,
    setMilestone: (m: GroundTruthMilestone | null) => {
      milestone = m;
    },
    /** Advances the tick clock (`deps.now()`), independent of `spawned_at`. */
    advanceNow: base.advanceNow,
    /** Simulates a fresh dispatch of the SAME member (new spawn, same slot). */
    setSpawnedAt: (at: string) => {
      store.withLock((s) => ({
        state: patchSlot(s, slotId, { spawned_at: at }, base.now()),
        result: undefined,
      }));
    },
    tick: base.tick,
  };
}

describe('#610: stale-milestone-ignored journals once per dispatch, not once per tick', () => {
  it('AC4: three consecutive ticks against one stale milestone produce exactly one journal entry', () => {
    const h = staleMilestoneHarness(610, 'b-stale', 609);
    h.advanceNow('2026-09-06T12:10:00.000Z');
    h.setSpawnedAt('2026-09-06T12:05:00.000Z');
    // A `review done mode=slot` milestone from a PREVIOUS batch run — well
    // before this dispatch's spawned_at, and well past the 60s dispatch-fence
    // tolerance (`postdatesDispatch`).
    const staleMilestone: GroundTruthMilestone = {
      phase: 'review',
      status: 'done',
      run: 'r-610-old',
      at: '2026-09-06T11:00:00.000Z',
      keys: { mode: 'slot', batch: 'b-stale' },
    };
    h.setMilestone(staleMilestone);

    h.tick();
    h.tick();
    h.tick();

    const events = h.journal.read().filter((e) => e.event === 'stale-milestone-ignored');
    expect(events).toHaveLength(1);
    expect(events[0]?.issue).toBe(610);
    // AC2: the event's own `at` is the engine's decision time — NOT the
    // milestone's — with the milestone's own timestamp kept as a separate field.
    // Neither key is declared on `JournalEvent` (a loosely-typed `extra` bag,
    // same as `run`/`detail` on this event historically), hence the cast.
    const [entry] = events as unknown as { at: string; milestone_at: string }[];
    expect(entry?.at).not.toBe(staleMilestone.at);
    expect(entry?.milestone_at).toBe(staleMilestone.at);
  });

  it('AC5: a second, later dispatch that also sees a stale milestone produces its own entry — dedup is per dispatch, not per member', () => {
    const h = staleMilestoneHarness(610, 'b-stale2', 609);
    h.advanceNow('2026-09-06T12:10:00.000Z');
    h.setSpawnedAt('2026-09-06T12:05:00.000Z');
    const staleMilestone: GroundTruthMilestone = {
      phase: 'review',
      status: 'done',
      run: 'r-610-old',
      at: '2026-09-06T11:00:00.000Z',
      keys: { mode: 'slot', batch: 'b-stale2' },
    };
    h.setMilestone(staleMilestone);

    h.tick();
    h.tick();
    expect(h.journal.read().filter((e) => e.event === 'stale-milestone-ignored')).toHaveLength(1);

    // A fresh dispatch of the SAME member (e.g. a requeue-with-context
    // re-batch) — the milestone is unchanged and still stale relative to the
    // NEW spawned_at, so the dedup marker (keyed on the OLD spawned_at) must
    // not suppress this dispatch's own entry.
    h.advanceNow('2026-09-06T13:10:00.000Z');
    h.setSpawnedAt('2026-09-06T13:05:00.000Z');
    h.tick();
    h.tick();

    const events = h.journal.read().filter((e) => e.event === 'stale-milestone-ignored');
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.issue === 610)).toBe(true);
  });
});

/**
 * #630: a lightweight harness for `reconcilePrWatch`'s per-batch dedup —
 * deliberately WITHOUT `batchHarness`'s real git worktree / spawned
 * fake-agent process, same rationale as `staleMilestoneHarness` above. An
 * `awaiting-merge` batch holds no live slot (`BatchEntry.pr`'s own doc
 * comment), so `runBatchTick`'s PR-watch pass is reachable with no slot at
 * all — placing the batch directly at `awaiting-merge` via the real
 * transition rail and stubbing `groundTruth.prState` is enough.
 */
function prWatchHarness(memberIssue: number, batchId: string, anchor: number, pr: number) {
  let truth: PrTruth | undefined;
  let mechanism: MergeMechanism | undefined;
  const base = slotlessBatchHarness(
    'sched-batch-prwatch-',
    stubGroundTruth({ prState: () => truth, mergeMechanism: () => mechanism }),
    (seeded, setupAt) => {
      let state = enqueueEntries(
        seeded,
        [{ issue: memberIssue, mode: 'slot', batch: batchId, anchor }],
        setupAt
      );
      for (const to of ['classified', 'batched', 'waiting', 'in-work', 'committed'] as const) {
        state = transitionIssue(state, memberIssue, to, {}, setupAt);
      }
      state = transitionBatch(state, batchId, 'executing', {}, setupAt);
      state = transitionBatch(state, batchId, 'validating', {}, setupAt);
      state = transitionBatch(state, batchId, 'reviewing', {}, setupAt);
      state = transitionBatch(state, batchId, 'shipping', {}, setupAt);
      return transitionBatch(state, batchId, 'awaiting-merge', { pr }, setupAt);
    }
  );
  const { store, journal } = base;

  return {
    journal,
    store,
    setTruth: (t: PrTruth | undefined) => {
      truth = t;
    },
    setMechanism: (m: MergeMechanism | undefined) => {
      mechanism = m;
    },
    advanceNow: base.advanceNow,
    batch: () => findBatch(store.load(), batchId),
    tick: base.tick,
  };
}

const BLOCKED_TRUTH: PrTruth = {
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  blocked: true,
};

const CONFLICTING_TRUTH: PrTruth = {
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'CONFLICTING',
  blocked: false,
};

const HEALTHY_TRUTH: PrTruth = {
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  blocked: false,
};

const PARKED_NO_REQUEST_TRUTH: PrTruth = {
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  blocked: false,
  autoMergeRequested: false,
};

const NO_WATCHER: MergeMechanism = {
  nativeAutoMerge: true,
  watcherWorkflow: false,
  allowedMethods: ['rebase'],
};

describe('#921: the batch PR watch blocks no-merge-mechanism on a parked PR nothing can merge', () => {
  const GRACE = 11 * 60 * 1000;
  const T0 = Date.parse('2026-09-29T10:00:00.000Z');
  const at = (ms: number) => new Date(T0 + ms).toISOString();

  it('arms on first sight, holds inside the grace window, then blocks with the reason after it persists', () => {
    const h = prWatchHarness(921, 'b-nmm', 920, 9210);
    h.setMechanism(NO_WATCHER);
    h.setTruth(PARKED_NO_REQUEST_TRUTH);
    h.advanceNow(at(0));
    h.tick(); // arms only
    expect(h.batch()?.status).toBe('awaiting-merge');
    expect(h.batch()?.no_merge_mechanism_since).toBe(`9210@${at(0)}`);
    h.advanceNow(at(200_000));
    h.tick();
    expect(h.batch()?.status).toBe('awaiting-merge');
    h.advanceNow(at(GRACE));
    h.tick();
    expect(h.batch()?.status).toBe('blocked');
    expect(h.batch()?.blocked_reason).toBe('no-merge-mechanism');
    expect(h.journal.read().some((e) => e.event === 'batch-blocked')).toBe(true);
  });

  it.each([
    ['a watcher workflow exists', { ...NO_WATCHER, watcherWorkflow: true }, false],
    ['watcher detection unknown', { ...NO_WATCHER, watcherWorkflow: null }, false],
    ['detection unavailable', undefined, false],
    ['GitHub holds an auto-merge request', NO_WATCHER, true],
  ] as const)('%s never fires (keeps watching)', (_n, mechanism, requested) => {
    const h = prWatchHarness(921, 'b-nmm2', 920, 9211);
    h.setMechanism(mechanism);
    h.setTruth({ ...PARKED_NO_REQUEST_TRUTH, autoMergeRequested: requested });
    h.advanceNow(at(0));
    h.tick();
    h.advanceNow(at(GRACE));
    h.tick();
    h.advanceNow(at(3 * GRACE));
    h.tick();
    expect(h.batch()?.status).toBe('awaiting-merge');
    expect(h.batch()?.no_merge_mechanism_since ?? null).toBeNull();
  });

  it('a payload with no autoMergeRequest field (unknown) never fires', () => {
    const h = prWatchHarness(921, 'b-nmm3', 920, 9212);
    h.setMechanism(NO_WATCHER);
    h.setTruth(HEALTHY_TRUTH);
    h.advanceNow(at(0));
    h.tick();
    h.advanceNow(at(3 * GRACE));
    h.tick();
    expect(h.batch()?.status).toBe('awaiting-merge');
  });

  it('resets when a request lands, and re-arms from scratch (not off the old onset) afterwards', () => {
    const h = prWatchHarness(921, 'b-nmm4', 920, 9213);
    h.setMechanism(NO_WATCHER);
    h.setTruth(PARKED_NO_REQUEST_TRUTH);
    h.advanceNow(at(0));
    h.tick(); // armed
    h.setTruth({ ...PARKED_NO_REQUEST_TRUTH, autoMergeRequested: true });
    h.advanceNow(at(GRACE));
    h.tick();
    expect(h.batch()?.status).toBe('awaiting-merge');
    expect(h.batch()?.no_merge_mechanism_since ?? null).toBeNull();
    h.setTruth(PARKED_NO_REQUEST_TRUTH);
    h.advanceNow(at(2 * GRACE));
    h.tick();
    expect(h.batch()?.status).toBe('awaiting-merge'); // re-armed, not failed
    expect(h.batch()?.no_merge_mechanism_since).toBe(`9213@${at(2 * GRACE)}`);
  });

  it('a merged PR is accepted even with the marker armed (MERGED wins)', () => {
    const h = prWatchHarness(921, 'b-nmm5', 920, 9214);
    h.setMechanism(NO_WATCHER);
    h.setTruth(PARKED_NO_REQUEST_TRUTH);
    h.advanceNow(at(0));
    h.tick();
    h.setTruth({
      state: 'MERGED',
      mergedAt: at(1000),
      mergeable: null,
      blocked: false,
      autoMergeRequested: false,
    });
    h.advanceNow(at(GRACE));
    h.tick();
    expect(h.batch()?.status).not.toBe('blocked');
  });
});

describe('#630: pr-watch-failed journals once per distinct condition, not once per tick', () => {
  it('AC1/AC5: three consecutive ticks against one unchanged watch failure produce exactly one entry; changing the reason produces a second', () => {
    const h = prWatchHarness(630, 'b-prwatch', 629, 4069);
    h.setTruth(BLOCKED_TRUTH);

    h.tick();
    h.tick();
    h.tick();

    let events = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(events).toHaveLength(1);
    expect(events[0]?.issue).toBeUndefined(); // batch-scoped, not issue-scoped
    expect((events[0] as unknown as { reason: string }).reason).toBe('auto-merge-blocked');

    // A genuine first occurrence is still reported immediately (Test Scope) —
    // and a DIFFERENT reason is a distinct condition (AC1), so it reports too.
    h.setTruth(CONFLICTING_TRUTH);
    h.tick();

    events = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(events).toHaveLength(2);
    expect((events[1] as unknown as { reason: string }).reason).toBe('pr-conflicting');
  });

  it('AC2: the condition clearing and re-occurring produces a new entry — dedup, not suppression', () => {
    const h = prWatchHarness(630, 'b-prwatch2', 629, 4070);
    h.setTruth(BLOCKED_TRUTH);
    h.tick();
    h.tick();
    expect(h.journal.read().filter((e) => e.event === 'pr-watch-failed')).toHaveLength(1);

    h.setTruth(HEALTHY_TRUTH);
    h.tick(); // clears — no merge, PR just healthy again
    expect(h.batch()?.pr_watch_failed_reason).toBeNull();

    h.setTruth(BLOCKED_TRUTH);
    h.tick();
    h.tick();

    const events = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(events).toHaveLength(2);
  });

  it('AC3: the entry’s `at` is the engine’s clock, not a value copied from the observed condition, and carries `ticks_persisted`', () => {
    const h = prWatchHarness(630, 'b-prwatch3', 629, 4071);
    h.advanceNow('2026-09-06T21:15:08.000Z');
    h.setTruth(BLOCKED_TRUTH);
    h.tick();

    const [entry] = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(entry?.at).toBe('2026-09-06T21:15:08.000Z');
    expect(entry?.ticks_persisted).toBe(1);
    // #633: `ticks_persisted` is a tick count against an operator-tunable
    // interval, so `since` is what actually makes the duration legible.
    expect(entry?.since).toBe('2026-09-06T21:15:08.000Z');
    expect(h.batch()?.pr_watch_failed_since).toBe('2026-09-06T21:15:08.000Z');
  });

  it('AC3: a still-blocked streak re-announces every JOURNAL_DEDUP_REANNOUNCE_TICKS ticks, so "still blocked after N checks" is legible from the journal — without breaking AC5’s 3-tick dedup', () => {
    const h = prWatchHarness(630, 'b-prwatch4', 629, 4072);
    h.setTruth(BLOCKED_TRUTH);
    // Driven off the constant, not a literal: a retune must fail on the
    // assertion it invalidates, not on an opaque `expected 1 to be 2`.
    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS - 1; i++) h.tick();
    let events = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(events).toHaveLength(1);

    h.tick(); // re-announcement threshold
    events = h.journal.read().filter((e) => e.event === 'pr-watch-failed');
    expect(events).toHaveLength(2);
    expect(events[1]?.ticks_persisted).toBe(JOURNAL_DEDUP_REANNOUNCE_TICKS);
    // The re-announcement still points at the streak's ORIGINAL onset.
    expect(events[1]?.since).toBe(events[0]?.since);
    expect(h.batch()?.pr_watch_failed_ticks).toBe(JOURNAL_DEDUP_REANNOUNCE_TICKS);
  });

  it('#633: a silent dedup tick does not bump the batch’s `updated_at`', () => {
    const h = prWatchHarness(630, 'b-prwatch5', 629, 4073);
    h.setTruth(BLOCKED_TRUTH);
    h.advanceNow('2026-09-06T21:15:00.000Z');
    h.tick(); // onset — journals
    const afterOnset = h.batch()?.updated_at;

    h.advanceNow('2026-09-06T21:16:00.000Z');
    h.tick(); // silent: counter only
    expect(h.batch()?.pr_watch_failed_ticks).toBe(2);
    expect(h.journal.read().filter((e) => e.event === 'pr-watch-failed')).toHaveLength(1);
    // A batch blocked for hours must not read as freshly-touched in
    // `sched status --json` or in `readiness.ts`'s age tiebreak.
    expect(h.batch()?.updated_at).toBe(afterOnset);
  });

  it('#633: the marker is cleared when the batch leaves `awaiting-merge`, so the same reason after a re-ship journals afresh', () => {
    const h = prWatchHarness(630, 'b-prwatch6', 629, 4074);
    h.setTruth(BLOCKED_TRUTH);
    h.tick();
    expect(h.batch()?.pr_watch_failed_reason).toBe('auto-merge-blocked');

    // `BATCH_TRANSITIONS` permits awaiting-merge → rebasing on the same id
    // (`recovery.ts`'s `handlePrConflict`); the streak belongs to the stretch
    // that just ended, not to the next one.
    h.store.withLock((s) => ({
      state: transitionBatch(s, 'b-prwatch6', 'rebasing', {}, new Date()),
      result: undefined,
    }));
    h.tick();
    expect(h.batch()?.pr_watch_failed_reason).toBeNull();
    expect(h.batch()?.pr_watch_failed_since).toBeNull();
    expect(h.batch()?.pr_watch_failed_ticks).toBe(0);
  });
});

describe('#778: a batch member whose issue is closed is flagged, not spawned', () => {
  it('holds the member (stale_closed_at + stale-closed journal, no agent) and stays held when gh reads open', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=member-7781.txt'], {
      maxSlots: 1,
    });
    const closed = new Set<number>([7781]);
    h.deps.groundTruth = { ...h.deps.groundTruth, issueClosed: (i) => closed.has(i) };
    h.enqueue([{ issue: 7781, mode: 'slot', batch: 'b-778', anchor: 7780, tier: 'mid' }]);

    h.tick();
    const entry = () => h.state().entries.find((e) => e.issue === 7781);
    expect(entry()?.stale_closed_at).not.toBeNull();
    expect(batchSlotPid(h, 'b-778')).toBeFalsy();
    const flagged = () => h.deps.journal.read().filter((e) => e.event === 'stale-closed');
    expect(flagged()).toHaveLength(1);
    expect(flagged()[0].detail).toContain('sched stop --issue 7781');

    // gh unreachable / open now: the flag is sticky, the member is still not spawned.
    closed.clear();
    h.tick();
    h.tick();
    expect(entry()?.stale_closed_at).not.toBeNull();
    expect(batchSlotPid(h, 'b-778')).toBeFalsy();
    expect(flagged()).toHaveLength(1);
  }, 60_000);

  it('#900: re-announces the hold on the shared dedup cadence, never every tick', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=member-9001.txt'], {
      maxSlots: 1,
    });
    h.deps.groundTruth = { ...h.deps.groundTruth, issueClosed: (i) => i === 9001 };
    h.enqueue([{ issue: 9001, mode: 'slot', batch: 'b-900', anchor: 9000, tier: 'mid' }]);
    const flagged = () => h.deps.journal.read().filter((e) => e.event === 'stale-closed');

    // The flag tick may hit the guard twice (a fresh spawn and its
    // continuation retry), so the streak is asserted by cadence, not by an
    // exact tick count.
    h.tick();
    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS - 3; i++) h.tick();
    expect(flagged()).toHaveLength(1); // silent through the window
    for (let i = 0; i < 3 && flagged().length < 2; i++) h.tick();
    expect(flagged()).toHaveLength(2); // re-announced once the streak hits the cadence
    expect(flagged()[1].detail).toContain('sched stop --issue 9001');
    expect(flagged()[1].detail).toContain('b-900');
    h.tick();
    expect(flagged()).toHaveLength(2); // and not again next tick
  }, 120_000);
});

describe('#867: PR-watch conflict recovery', () => {
  it('rebases a conflicting batch PR, force-pushes the rewritten integration branch, and resumes watching it', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=member-8661.txt'], {
      maxSlots: 1,
    });
    h.enqueue([{ issue: 8661, mode: 'slot', batch: 'b-pr-recover', anchor: 8660, tier: 'mid' }]);

    h.tick();
    let pid = batchSlotPid(h, 'b-pr-recover') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // member validates and the tail starts
    pid = batchSlotPid(h, 'b-pr-recover') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick(); // tail parks PR #9000
    expect(findBatch(h.state(), 'b-pr-recover')?.status).toBe('awaiting-merge');

    fs.writeFileSync(path.join(repo, 'base-after-pr.txt'), 'new base\n');
    commitAllAndPush(repo, 'advance base before conflict recovery');
    fs.writeFileSync(
      path.join(h.truthDir, '9000.pr.json'),
      JSON.stringify({ state: 'OPEN', mergedAt: null, mergeable: 'CONFLICTING', blocked: false })
    );

    h.tick();

    const batch = findBatch(h.state(), 'b-pr-recover');
    expect(batch).toMatchObject({ status: 'awaiting-merge', pr: 9000, rebase_attempts: 1 });
    expect(batch?.branch).toBeTruthy();
    expect(gitAt(['rev-parse', `refs/heads/${batch?.branch}`], repo).trim()).toBe(
      gitAt(['rev-parse', `refs/remotes/origin/${batch?.branch}`], repo).trim()
    );
    expect(h.deps.journal.read().some((event) => event.event === 'batch-rebased')).toBe(true);

    expect(h.state().slots.every((slot) => slot.status === 'idle')).toBe(true);
  }, 60_000);

  it('blocks a conflicting rebase with a validated member without re-batching that member (#840)', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=conflict.txt'], { maxSlots: 1 });
    h.enqueue([{ issue: 8671, mode: 'slot', batch: 'b-pr-keep', anchor: 8670, tier: 'mid' }]);

    h.tick();
    let pid = batchSlotPid(h, 'b-pr-keep') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    pid = batchSlotPid(h, 'b-pr-keep') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
    expect(h.state().entries.find((entry) => entry.issue === 8671)?.status).toBe('validated');

    fs.writeFileSync(path.join(repo, 'conflict.txt'), 'base change\n');
    commitAllAndPush(repo, 'conflicting base change');
    fs.writeFileSync(
      path.join(h.truthDir, '9000.pr.json'),
      JSON.stringify({ state: 'OPEN', mergedAt: null, mergeable: 'CONFLICTING', blocked: false })
    );

    h.tick();

    const batch = findBatch(h.state(), 'b-pr-keep');
    expect(batch).toMatchObject({
      status: 'blocked',
      blocked_reason: 'dissolve-refused:rebase-conflict',
    });
    expect(h.state().entries.find((entry) => entry.issue === 8671)).toMatchObject({
      status: 'validated',
      batch: 'b-pr-keep',
    });
    expect(h.state().batches.filter((candidate) => candidate.id !== 'b-pr-keep')).toHaveLength(0);
    expect(h.state().slots.every((slot) => slot.status === 'idle')).toBe(true);
    expect(fs.existsSync(batch?.worktree as string)).toBe(true);
  }, 60_000);
});

// --- #686: stale-BLOCKED batch reconciliation (ground truth beats the ledger) ---

/**
 * The #594 block shape: `test.focused` reports `task-failed` whose captured
 * output is only framing (no failing-test evidence) — the gate blocks the
 * batch (`gate-inconclusive:test.focused`) instead of evicting the member.
 */
const UNEVIDENCED_GATE_FAILS: (worktree: string, id: string) => CapabilityGateResult = (
  _worktree,
  id
) =>
  id === 'test.focused'
    ? { outcome: 'task-failed', outputTail: 'tee: /dev/stderr: No such device or address\n' }
    : { outcome: 'ok' };

/**
 * Drive a 1-member batch to the exact state the #686 issue found in
 * production (b-20260909-01): the member's work is ON THE BATCH BRANCH (the
 * fake agent makes a real `(#<issue>)`-trailer commit, so `batch.ranges`
 * records it), the gate blocked the batch on `gate-inconclusive:test.focused`,
 * and the member sits at `validated` with the batch `blocked` — while the
 * work has demonstrably shipped.
 */
async function blockedBatchHarness(
  batchId: string,
  anchor: number,
  member: number,
  extraMembers: number[] = [],
  harnessOpts: { noAnchorRepo?: boolean } = {}
) {
  const repo = scratchRepo();
  const h = batchHarness(repo, ['--mode=batch', `--commit-file=member-${member}.txt`], {
    maxSlots: 1,
    capability: UNEVIDENCED_GATE_FAILS,
    ...harnessOpts,
  });
  h.enqueue([
    { issue: member, mode: 'slot', batch: batchId, anchor, tier: 'mid' },
    ...extraMembers.map((issue) => ({
      issue,
      mode: 'slot' as const,
      batch: batchId,
      tier: 'mid' as const,
    })),
  ]);

  h.tick(); // batch-setup + member 1
  const pid = batchSlotPid(h, batchId) as number;
  expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
  h.tick(); // member advance (ranges recorded) → gate blocks the batch

  const batch = findBatch(h.state(), batchId);
  expect(batch?.status).toBe('blocked');
  expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
  // The member's commit is real and ON THE BATCH BRANCH — the branch is what
  // the reconcile's merge evidence reads (a gate-blocked member's range is
  // never recorded, which is exactly why the evidence is branch-based).
  const branch = batch?.branch as string;
  const branchLog = execFileSync('git', ['log', '--format=%s', `origin/main..${branch}`], {
    cwd: batch?.worktree as string,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  expect(branchLog).toContain(`(#${member})`);
  return { h, repo, batchId };
}

/** Out-of-band merge: fold the batch branch into origin main for real (the b-20260909-01 shape). */
function mergeBatchBranchIntoMain(repo: string, branch: string, worktree: string): void {
  const git = (args: string[], cwd: string = repo) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  // The member's commits live in the batch WORKTREE — batch-setup pushed the
  // branch before any member committed, so origin's copy is stale. An
  // operator merging out of band publishes the branch first.
  git(['push', 'origin', branch], worktree);
  git(['fetch', 'origin', branch]);
  git(['merge', '--no-ff', '--no-edit', `origin/${branch}`]);
  git(['push', 'origin', 'main']);
}

describe('#686: a blocked batch whose work merged out of band reconciles (ground truth beats the ledger)', () => {
  it('AC4: blocked on gate-inconclusive, its PR merges out of band → next tick reconciles it; report dispatches and teardown runs', async () => {
    const { h, batchId } = await blockedBatchHarness('b-stale-pr', 6800, 6801);
    const batchBefore = findBatch(h.state(), batchId);
    expect(batchBefore?.pr).toBeNull();

    // Out of band: an operator opens a PR for the batch branch and merges it.
    h.store.withLock((s) => ({
      state: patchBatch(s, batchId, { pr: 9600 }),
      result: null,
    }));
    fs.writeFileSync(
      path.join(h.truthDir, '9600.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: '2026-09-10T09:00:00.000Z' })
    );

    const result = h.tick(); // the stale-blocked reconcile fires
    expect(result.mergeAccepted).toContain(`batch:${batchId}`);
    const batch = findBatch(h.state(), batchId);
    // On the same rail a normally-watched merge takes: report dispatches next.
    expect(batch?.status).toBe('deployed');
    // AC3: the member did NOT stay mid-rail — it is done, like its batch.
    expect(h.state().entries.find((e) => e.issue === 6801)?.status).toBe('done');
    const ev = h.deps.journal
      .read()
      .find((e) => e.event === 'stale-failure-reconciled' && e.unit === `batch:${batchId}`);
    expect(String(ev?.detail)).toContain('MERGED');
    expect(String(ev?.detail)).toContain('gate-inconclusive:test.focused');

    // deployed, no live slot → the report agent claims one next tick, and
    // batch-report done walks the batch to `done` with a REAL worktree teardown.
    const r2 = h.tick();
    expect(r2.spawned).toEqual([`batch:${batchId}`]);
    const rpid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, rpid)).toBe(true);
    const r3 = h.tick();
    expect(r3.completed).toEqual([`batch:${batchId}`]);
    const done = findBatch(h.state(), batchId);
    expect(done?.status).toBe('done');
    expect(fs.existsSync(done?.worktree as string)).toBe(false);
  }, 60_000);

  it('AC1 (pr=None, the b-20260909-01 shape): every member commit an ancestor of the base → reconciles to done and tears the worktree down inline', async () => {
    const { h, repo, batchId } = await blockedBatchHarness('b-stale-anc', 6810, 6811);
    const batchBefore = findBatch(h.state(), batchId);
    const branch = batchBefore?.branch as string;
    const worktree = batchBefore?.worktree as string;

    // Ground truth arrives without any PR: the batch branch lands in main.
    mergeBatchBranchIntoMain(repo, branch, worktree);

    const result = h.tick();
    expect(result.mergeAccepted).toContain(`batch:${batchId}`);
    const batch = findBatch(h.state(), batchId);
    // No PR → no report agent can be prompted; the batch walks the terminal
    // rail in the same tick and its worktree is torn down HERE (AC1's
    // "dispatches teardown", with the skipped report stated in the journal).
    expect(batch?.status).toBe('done');
    expect(h.state().entries.find((e) => e.issue === 6811)?.status).toBe('done');
    expect(fs.existsSync(batch?.worktree as string)).toBe(false);
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'teardown-done' && e.unit === `batch:${batchId}`)
    ).toBe(true);
    const ev = h.deps.journal
      .read()
      .find((e) => e.event === 'stale-failure-reconciled' && e.unit === `batch:${batchId}`);
    expect(String(ev?.detail)).toContain('ancestor');
    // The merge really is why it reconciled: a second tick changes nothing.
    expect(h.tick().mergeAccepted).toEqual([]);
  }, 60_000);

  it('AC1 guard: a batch with a surviving member that never ran does NOT reconcile — its work never shipped', async () => {
    // Member 6821 never dispatched (the gate blocked after member 6820): no
    // commits, no shipped work — reconciling it to `done` would mint the
    // exact ledger/ground-truth drift #686 exists to cure.
    const { h } = await blockedBatchHarness('b-stale-guard', 6819, 6820, [6821]);

    h.store.withLock((s) => ({
      state: patchBatch(s, 'b-stale-guard', { pr: 9601 }),
      result: null,
    }));
    fs.writeFileSync(
      path.join(h.truthDir, '9601.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: '2026-09-10T09:00:00.000Z' })
    );

    const result = h.tick();
    expect(result.mergeAccepted).not.toContain('batch:b-stale-guard');
    const batch = findBatch(h.state(), 'b-stale-guard');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    // The gate-blocked member sits `in-work` (its gate never advanced it);
    // the never-dispatched one stays `queued`. NEITHER may be declared done.
    expect(h.state().entries.find((e) => e.issue === 6820)?.status).toBe('in-work');
    expect(h.state().entries.find((e) => e.issue === 6821)?.status).toBe('queued');
  }, 60_000);
});

// --- #789: a hand-opened batch PR the ledger never recorded is detected automatically ---

describe('#789: automatic detection of a hand-opened batch PR the ledger never recorded', () => {
  /** `batch.created_at` plus one minute, ISO — safely "at or after" the batch's own creation. */
  function afterBatchCreated(
    h: Awaited<ReturnType<typeof blockedBatchHarness>>['h'],
    batchId: string
  ): string {
    const createdAt = findBatch(h.state(), batchId)?.created_at as string;
    return new Date(Date.parse(createdAt) + 60_000).toISOString();
  }

  it('imboard#4255 shape: a hand-opened, MERGED PR whose head is the batch branch is detected → batch.pr recorded, pr-merged evidence fires, report dispatches', async () => {
    const { h, batchId } = await blockedBatchHarness('b-20260913-01', 7890, 7891);
    const batchBefore = findBatch(h.state(), batchId);
    expect(batchBefore?.pr).toBeNull();
    const branch = batchBefore?.branch as string;
    const createdAt = afterBatchCreated(h, batchId);

    setMergedPrsTruth(h.truthDir, branch, [
      {
        number: 4255,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
    ]);

    const result = h.tick(); // the stale-blocked reconcile detects and records the PR
    expect(result.mergeAccepted).toContain(`batch:${batchId}`);
    const batch = findBatch(h.state(), batchId);
    expect(batch?.pr).toBe(4255); // #789: recorded even though `sched` itself never opened it
    // NOT finished inline — a PR now exists, so the ordinary `deployed`
    // machinery (#686/#686-unchanged) has something to hand the report agent.
    expect(batch?.status).toBe('deployed');
    expect(h.state().entries.find((e) => e.issue === 7891)?.status).toBe('done');

    const ev = h.deps.journal
      .read()
      .find((e) => e.event === 'stale-failure-reconciled' && e.unit === `batch:${batchId}`);
    expect(ev?.pr).toBe(4255);
    expect(ev?.pr_detected).toBe(true);
    expect(String(ev?.detail)).toContain('batch.pr was never recorded');
    expect(String(ev?.detail)).toContain('detected PR #4255');

    // The existing #686 pr-merged rail keeps working unmodified: the report
    // agent dispatches next tick and teardown follows `batch-report done`.
    const r2 = h.tick();
    expect(r2.spawned).toEqual([`batch:${batchId}`]);
    const rpid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, rpid)).toBe(true);
    const r3 = h.tick();
    expect(r3.completed).toEqual([`batch:${batchId}`]);
    const done = findBatch(h.state(), batchId);
    expect(done?.status).toBe('done');
    expect(fs.existsSync(done?.worktree as string)).toBe(false);
  }, 60_000);

  const REJECTED_CANDIDATE_SHAPES: Array<{
    name: string;
    pr: number;
    anchor: number;
    member: number;
    build: (branch: string, createdAt: string) => Parameters<typeof setMergedPrsTruth>[2][number];
  }> = [
    {
      name: 'a FORK PR that merely reuses the branch name',
      pr: 9001,
      anchor: 7900,
      member: 7901,
      build: (branch, createdAt) => ({
        number: 9001,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: true,
        mergedAt: createdAt,
        createdAt,
      }),
    },
    {
      name: 'a PR based against the WRONG base branch',
      pr: 9002,
      anchor: 7910,
      member: 7911,
      build: (branch, createdAt) => ({
        number: 9002,
        headRefName: branch,
        baseRefName: 'staging',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      }),
    },
    {
      name: 'an UNMERGED PR',
      pr: 9003,
      anchor: 7920,
      member: 7921,
      build: (branch, createdAt) => ({
        number: 9003,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: null,
        createdAt,
      }),
    },
    {
      name: 'a PR CREATED BEFORE the batch — a stale PR from an earlier batch reusing the branch name',
      pr: 9004,
      anchor: 7930,
      member: 7931,
      build: (branch) => ({
        number: 9004,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: '2000-01-01T00:00:00.000Z',
        createdAt: '2000-01-01T00:00:00.000Z',
      }),
    },
  ];

  for (const shape of REJECTED_CANDIDATE_SHAPES) {
    it(`negative: ${shape.name} → nothing recorded, batch stays blocked`, async () => {
      const { h, batchId } = await blockedBatchHarness(
        `b-789-neg-${shape.pr}`,
        shape.anchor,
        shape.member
      );
      const batch = findBatch(h.state(), batchId);
      const branch = batch?.branch as string;
      const createdAt = afterBatchCreated(h, batchId);
      setMergedPrsTruth(h.truthDir, branch, [shape.build(branch, createdAt)]);

      const result = h.tick();
      expect(result.mergeAccepted).not.toContain(`batch:${batchId}`);
      const after = findBatch(h.state(), batchId);
      expect(after?.pr).toBeNull();
      expect(after?.status).toBe('blocked');
    }, 60_000);
  }

  it('negative: an unreachable lookup (gh failure) fails closed — a REAL candidate PR on disk is not adopted, and a prior ambiguity streak is left untouched (unreachable ≠ verified none)', async () => {
    const { h, batchId } = await blockedBatchHarness('b-789-unreachable', 7950, 7951);
    const batch = findBatch(h.state(), batchId);
    const branch = batch?.branch as string;
    const createdAt = afterBatchCreated(h, batchId);
    const fixturePath = path.join(h.truthDir, `merged-prs.${mergedPrFixtureSlug(branch)}.json`);

    // First establish a real ambiguity streak (a WORKING fixture, two
    // candidates) — this is the state whose marker must survive an
    // unreachable tick untouched, since only a VERIFIED `none` may clear it.
    setMergedPrsTruth(h.truthDir, branch, [
      {
        number: 4270,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
      {
        number: 4271,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
    ]);
    h.tick();
    const ambiguous = findBatch(h.state(), batchId);
    expect(ambiguous?.pr_detect_ambiguous_reason).not.toBeNull();
    const sinceBefore = ambiguous?.pr_detect_ambiguous_since;

    // Now corrupt the SAME fixture — simulates a garbled/failed `gh pr list`
    // response on the next tick. If a real candidate PR existed on disk (it
    // does — the two above), a lookup that failed closed must still adopt
    // NEITHER of them; unlike `[]` (verified none), it must also NOT clear
    // the ambiguity streak it cannot re-verify.
    fs.writeFileSync(fixturePath, 'not valid json {{{');
    const result = h.tick();
    expect(result.mergeAccepted).not.toContain(`batch:${batchId}`);
    const after = findBatch(h.state(), batchId);
    expect(after?.pr).toBeNull();
    expect(after?.status).toBe('blocked');
    expect(after?.pr_detect_ambiguous_reason).not.toBeNull(); // untouched, not cleared
    expect(after?.pr_detect_ambiguous_since).toBe(sinceBefore);
  }, 60_000);

  it('negative: no verified project repo (mergedPrForBranch absent from GroundTruth) → the lookup is never attempted', async () => {
    const { h, batchId } = await blockedBatchHarness('b-789-norepo', 7960, 7961);
    // Simulates `createExecGroundTruth` when `resolveProjectRepo` returns
    // null (#768's own gate): the method is not on the object at all, so
    // `deps.groundTruth.mergedPrForBranch?.(...)` never fires.
    h.deps.groundTruth.mergedPrForBranch = undefined;
    const batch = findBatch(h.state(), batchId);
    // Even if a fixture existed, it would never be read — prove it by
    // writing one that WOULD otherwise reconcile the batch.
    setMergedPrsTruth(h.truthDir, batch?.branch as string, [
      {
        number: 9005,
        headRefName: batch?.branch as string,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: afterBatchCreated(h, batchId),
        createdAt: afterBatchCreated(h, batchId),
      },
    ]);

    const result = h.tick();
    expect(result.mergeAccepted).not.toContain(`batch:${batchId}`);
    expect(findBatch(h.state(), batchId)?.pr).toBeNull();
    expect(findBatch(h.state(), batchId)?.status).toBe('blocked');
  }, 60_000);

  it('two MERGED PRs matching the branch is ambiguous: nothing recorded, journaled once, not every tick', async () => {
    const { h, batchId } = await blockedBatchHarness('b-789-ambiguous', 7940, 7941);
    const batch = findBatch(h.state(), batchId);
    const branch = batch?.branch as string;
    const createdAt = afterBatchCreated(h, batchId);
    setMergedPrsTruth(h.truthDir, branch, [
      {
        number: 4260,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
      {
        number: 4261,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
    ]);

    h.tick();
    h.tick();
    h.tick();

    const after = findBatch(h.state(), batchId);
    expect(after?.pr).toBeNull(); // positive evidence only — refuses to guess
    expect(after?.status).toBe('blocked');
    expect(after?.pr_detect_ambiguous_ticks).toBe(3);
    const ambiguous = h.deps.journal
      .read()
      .filter((e) => e.event === 'pr-detect-ambiguous' && e.unit === `batch:${batchId}`);
    expect(ambiguous).toHaveLength(1); // #632 dedup — not once per tick
    expect(String(ambiguous[0]?.matches)).toContain('4260');
    expect(String(ambiguous[0]?.matches)).toContain('4261');
  }, 60_000);

  it('re-announces the ambiguity every JOURNAL_DEDUP_REANNOUNCE_TICKS, never suppressing it forever', async () => {
    const { h, batchId } = await blockedBatchHarness('b-789-ambiguous-reannounce', 7945, 7946);
    const batch = findBatch(h.state(), batchId);
    const branch = batch?.branch as string;
    const createdAt = afterBatchCreated(h, batchId);
    setMergedPrsTruth(h.truthDir, branch, [
      {
        number: 4262,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
      {
        number: 4263,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
    ]);

    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS; i++) h.tick();

    const ambiguous = h.deps.journal
      .read()
      .filter((e) => e.event === 'pr-detect-ambiguous' && e.unit === `batch:${batchId}`);
    expect(ambiguous).toHaveLength(2); // tick 1 (onset) and tick 20 (reannounce)
    expect(findBatch(h.state(), batchId)?.pr_detect_ambiguous_ticks).toBe(
      JOURNAL_DEDUP_REANNOUNCE_TICKS
    );
  }, 60_000);

  it('recording batch.pr does NOT by itself close the anchor — #768s evidence-gated reconcileAnchorClosure is unchanged', async () => {
    const { h, batchId } = await blockedBatchHarness('b-789-anchor', 7970, 7971);
    const batch = findBatch(h.state(), batchId);
    const branch = batch?.branch as string;
    const createdAt = afterBatchCreated(h, batchId);
    setMergedPrsTruth(h.truthDir, branch, [
      {
        number: 7975,
        headRefName: branch,
        baseRefName: 'main',
        isCrossRepository: false,
        mergedAt: createdAt,
        createdAt,
      },
    ]);
    setIssueTruth(h.truthDir, 7970, { labels: ['batch-epic'] }); // the anchor — still OPEN
    setIssueTruth(h.truthDir, 7971, {}); // the member — still OPEN, no shipping evidence

    const result = h.tick();
    expect(result.mergeAccepted).toContain(`batch:${batchId}`);
    let reconciled = findBatch(h.state(), batchId);
    expect(reconciled?.pr).toBe(7975); // #789 recorded the PR ...
    expect(reconciled?.anchor_closed_at).toBeNull(); // ... but the anchor pass never touched it
    expect(issueTruth(h.truthDir, 7970).state).toBe('OPEN');

    // Drive the batch all the way to `done` — `ANCHOR_CLOSE_BATCH_STATUSES`
    // is `blocked`/`done` only, so the strongest version of this claim is
    // checked once the batch reaches the OTHER status the anchor pass reads.
    const r2 = h.tick();
    expect(r2.spawned).toEqual([`batch:${batchId}`]);
    const rpid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, rpid)).toBe(true);
    h.tick();
    reconciled = findBatch(h.state(), batchId);
    expect(reconciled?.status).toBe('done');
    expect(reconciled?.anchor_closed_at).toBeNull();
    expect(issueTruth(h.truthDir, 7970).state).toBe('OPEN');
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'anchor-closed' && e.unit === `batch:${batchId}`)
    ).toBe(false);
  }, 60_000);
});

// --- #824: `sched attach-pr` resolves the ambiguity by hand; the engine does the rest ---

describe('#824: an operator-attached PR rides the ordinary #686 rail and never closes the anchor', () => {
  it('ambiguous detection → attach-pr records the PR and clears the streak → the next tick reconciles on pr-merged; the anchor stays open through done', async () => {
    const { h, batchId } = await blockedBatchHarness('b-824-attach', 8240, 8241);
    const batch = findBatch(h.state(), batchId);
    const branch = batch?.branch as string;
    const createdAt = new Date(Date.parse(batch?.created_at as string) + 60_000).toISOString();
    const candidate = (number: number) => ({
      number,
      headRefName: branch,
      baseRefName: 'main',
      isCrossRepository: false,
      mergedAt: createdAt,
      createdAt,
    });
    setMergedPrsTruth(h.truthDir, branch, [candidate(4270), candidate(4271)]);
    setIssueTruth(h.truthDir, 8240, { labels: ['batch-epic'] }); // the anchor — still OPEN
    setIssueTruth(h.truthDir, 8241, {}); // the member — still OPEN, no shipping evidence

    h.tick(); // #789: ambiguous — nothing recorded, streak opened
    expect(findBatch(h.state(), batchId)?.pr).toBeNull();
    expect(findBatch(h.state(), batchId)?.pr_detect_ambiguous_ticks).toBe(1);

    // The operator inspected both and names #4270.
    const attached = attachBatchPr(
      {
        store: h.store,
        journal: h.deps.journal,
        groundTruth: stubGroundTruth({
          batchPrCandidate: (pr) => ({ ...candidate(pr), state: 'MERGED' }),
        }),
      },
      batchId,
      4270
    );
    expect(attached).toMatchObject({ outcome: 'attached', pr: 4270, clearedAmbiguousTicks: 1 });
    let after = findBatch(h.state(), batchId);
    expect(after?.pr).toBe(4270);
    expect(after?.pr_detect_ambiguous_reason).toBeNull();
    expect(after?.status).toBe('blocked'); // attach records; it does not transition
    expect(after?.anchor_closed_at).toBeNull();

    // The engine takes it from here — the recorded-PR branch of the
    // stale-blocked reconcile, exactly as if the fleet had opened the PR.
    fs.writeFileSync(
      path.join(h.truthDir, '4270.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: createdAt })
    );
    const r1 = h.tick();
    expect(r1.mergeAccepted).toContain(`batch:${batchId}`);
    after = findBatch(h.state(), batchId);
    expect(after?.status).toBe('deployed');
    expect(after?.pr).toBe(4270);
    const events = h.deps.journal.read().filter((e) => e.unit === `batch:${batchId}`);
    expect(events.filter((e) => e.event === 'pr-attached')).toHaveLength(1);
    const reconciled = events.find((e) => e.event === 'stale-failure-reconciled');
    expect(reconciled?.pr).toBe(4270);
    // The automatic-detection marker is NOT on this line — the PR was attached, not detected.
    expect((reconciled as Record<string, unknown> | undefined)?.pr_detected).toBeUndefined();
    // No further ambiguity line after the attach.
    expect(events.filter((e) => e.event === 'pr-detect-ambiguous')).toHaveLength(1);

    // Drive to `done` — the anchor pass reads `blocked`/`done` only — and the
    // anchor is still open: closure stays #768's evidence-gated call.
    const r2 = h.tick();
    expect(r2.spawned).toEqual([`batch:${batchId}`]);
    const rpid = batchSlotPid(h, batchId) as number;
    expect(await waitUntilDead(h.spawnDeps, rpid)).toBe(true);
    h.tick();
    after = findBatch(h.state(), batchId);
    expect(after?.status).toBe('done');
    expect(after?.anchor_closed_at).toBeNull();
    expect(issueTruth(h.truthDir, 8240).state).toBe('OPEN');
    expect(ghWrites(h.truthDir).filter((c) => c.issue === '8240')).toEqual([]);
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'anchor-closed' && e.unit === `batch:${batchId}`)
    ).toBe(false);
  }, 60_000);
});

/**
 * #789 review: a lightweight harness for `reconcileStaleBlockedBatches`'s
 * `pr-detect-ambiguous` dedup marker — calls the reconcile function
 * DIRECTLY (exported for exactly this, like `evictMemberAndContinue`/
 * `memberBranchFor` above are — "not part of the package's public
 * `index.ts` surface") instead of a full `runBatchTick`, so moving the
 * batch to a non-`blocked` status between calls never risks that OTHER
 * status's own dispatch machinery (a real `executing` batch would try to
 * spawn a member) — this harness asserts ONLY the one thing under test: the
 * marker's behavior across a status that leaves and re-enters `blocked`.
 */
function prDetectAmbiguousHarness(memberIssue: number, batchId: string, branch: string) {
  const store = new SchedStore(tmpDir('sched-batch-ambiguous-'));
  const journal = new Journal(store.dir);
  const setupAt = new Date('2026-09-13T00:00:00.000Z');
  let currentNow = setupAt;

  let state = enqueueEntries(
    store.load(),
    [{ issue: memberIssue, mode: 'slot', batch: batchId, anchor: null }],
    setupAt
  );
  for (const to of ['classified', 'batched', 'waiting', 'in-work', 'committed'] as const) {
    state = transitionIssue(state, memberIssue, to, {}, setupAt);
  }
  // `enqueueEntries` lands a freshly-formed batch straight at `ready` — patch
  // `branch`/`base_branch` on the next legal edge instead of re-entering `ready`.
  state = transitionBatch(state, batchId, 'executing', { branch, base_branch: 'main' }, setupAt);
  state = transitionBatch(
    state,
    batchId,
    'blocked',
    { blocked_reason: 'gate-inconclusive:test.focused' },
    setupAt
  );
  store.withLock(() => ({ state, result: undefined }));

  let lookup: MergedPrLookup | undefined;
  let onLookup: (() => void) | undefined;
  const groundTruth = stubGroundTruth({
    mergedPrForBranch: () => {
      onLookup?.();
      return lookup;
    },
  });
  const deps: BatchDispatchDeps = {
    store,
    journal,
    groundTruth,
    spawnDeps: {
      spawn: () => {
        throw new Error('must not spawn in this test');
      },
      kill: () => true,
      isAlive: () => true,
      processStart: () => null,
    },
    now: () => currentNow,
    repoDir: store.dir,
    exec: () => {
      throw new Error('must not exec in this test');
    },
    runSuite: () => {
      throw new Error('must not run the aggregate suite in this test');
    },
  };
  const emptyTickResult: BatchTickResult = {
    spawned: [],
    completed: [],
    parked: [],
    mergeAccepted: [],
    failed: [],
    reconciliation_errors: [],
    blocked: [],
  };

  return {
    journal,
    store,
    setLookup: (l: MergedPrLookup | undefined) => {
      lookup = l;
    },
    /** Run `fn` while the reconcile's GitHub lookup is "in flight" — outside the lock (#824 review). */
    setOnLookup: (fn: (() => void) | undefined) => {
      onLookup = fn;
    },
    /** Move the batch to `to` via the real transition rail (a legal `BATCH_TRANSITIONS` edge from its current status) — no reconcile pass runs; only `reconcileStaleBlockedBatches` below observes the change. */
    transitionTo: (to: 'executing' | 'blocked') => {
      store.withLock((s) => ({
        state: transitionBatch(
          s,
          batchId,
          to,
          to === 'blocked' ? { blocked_reason: 'gate-inconclusive:test.focused' } : {},
          currentNow
        ),
        result: undefined,
      }));
    },
    advanceNow: (at: string) => {
      currentNow = new Date(at);
    },
    batch: () => findBatch(store.load(), batchId),
    reconcile: () => reconcileStaleBlockedBatches(deps, currentNow, emptyTickResult, undefined),
  };
}

describe('#789 review: pr-detect-ambiguous is scoped to ONE blocked stretch, like pr-watch-failed', () => {
  it('a streak recorded, then the batch LEAVES blocked and RETURNS to blocked with the same candidates: journals a fresh first line, not a continued streak', () => {
    const h = prDetectAmbiguousHarness(7980, 'b-789-resume-reblock', 'batch/b-789-resume-reblock');
    h.setLookup({ kind: 'ambiguous', matches: [100, 101] });

    h.reconcile();
    let events = h.journal.read().filter((e) => e.event === 'pr-detect-ambiguous');
    expect(events).toHaveLength(1);
    expect((events[0] as unknown as { ticks_persisted: number }).ticks_persisted).toBe(1);
    const firstSince = (events[0] as unknown as { since: string }).since;
    expect(h.batch()?.pr_detect_ambiguous_reason).not.toBeNull();

    // The real resume rail: `blocked -> executing` (#583's own edge) — a
    // passing gate recheck would normally continue the member loop from
    // here; this test only needs the batch to genuinely LEAVE `blocked`.
    h.advanceNow('2026-09-13T01:00:00.000Z');
    h.transitionTo('executing');
    h.reconcile(); // status='executing' now — the marker must clear here
    expect(h.batch()?.pr_detect_ambiguous_reason).toBeNull();
    expect(h.batch()?.pr_detect_ambiguous_since).toBeNull();
    expect(h.batch()?.pr_detect_ambiguous_ticks).toBe(0);

    // Re-blocked (e.g. the recheck itself failed again for an unrelated
    // reason) with the SAME two candidate PRs still matching.
    h.advanceNow('2026-09-13T02:00:00.000Z');
    h.transitionTo('blocked');
    h.reconcile();

    events = h.journal.read().filter((e) => e.event === 'pr-detect-ambiguous');
    expect(events).toHaveLength(2); // NOT a continued streak
    expect((events[1] as unknown as { ticks_persisted: number }).ticks_persisted).toBe(1);
    const secondSince = (events[1] as unknown as { since: string }).since;
    expect(secondSince).not.toBe(firstSince);
    expect(h.batch()?.pr_detect_ambiguous_ticks).toBe(1);
  });

  it('#824 review: an attach that lands during the lookup is not undone — no streak rewritten, no "use attach-pr" line', () => {
    const h = prDetectAmbiguousHarness(7981, 'b-824-race', 'batch/b-824-race');
    h.setLookup({ kind: 'ambiguous', matches: [100, 101] });
    h.setOnLookup(() => {
      // The operator's `sched attach-pr` commits while gh is answering.
      h.store.withLock((s) => ({
        state: patchBatch(s, 'b-824-race', { pr: 100 }),
        result: undefined,
      }));
    });

    h.reconcile();

    expect(h.batch()?.pr).toBe(100);
    expect(h.batch()?.pr_detect_ambiguous_reason).toBeNull();
    expect(h.batch()?.pr_detect_ambiguous_ticks).toBe(0);
    expect(h.journal.read().filter((e) => e.event === 'pr-detect-ambiguous')).toHaveLength(0);
  });
});

// --- #768: batch anchors close off the happy path — only on positive evidence ---

/** Write an issue's GitHub closure record into the harness's file-backed ground truth. */
function setIssueTruth(truthDir: string, issue: number, truth: Partial<IssueCloseTruth>): void {
  fs.writeFileSync(
    path.join(truthDir, `${issue}.issue.json`),
    JSON.stringify(issueCloseTruth(truth))
  );
}

function issueTruth(truthDir: string, issue: number): IssueCloseTruth {
  return JSON.parse(fs.readFileSync(path.join(truthDir, `${issue}.issue.json`), 'utf8'));
}

function ghWrites(truthDir: string): Array<{ verb: string; issue: string }> {
  const file = path.join(truthDir, 'gh-calls.jsonl');
  const calls = fs.existsSync(file)
    ? (readJsonl(file) as Array<{ verb: string; issue: string }>)
    : [];
  return calls.filter((c) => c.verb === 'comment' || c.verb === 'close');
}

function anchorComments(truthDir: string, anchor: number): string[] {
  return readComments(truthDir, anchor).map((c) => c.body);
}

/** The opt-in status sweep, read through the same file-backed ground truth the engine used. */
function sweepFor(h: BatchHarness) {
  const gt = h.deps.groundTruth;
  const read = (n: number) => gt.issueCloseTruth?.(n);
  return buildStatusReport(h.state(), h.config, 'test', null, new Date(), {
    read,
    repo: 'test-org/test-repo',
  }).anchors;
}

/** A member closed as completed by a PR merged into `main` — the shipped shape. */
const COMPLETED_BY_PR = (pr: number): Partial<IssueCloseTruth> => ({
  state: 'CLOSED',
  stateReason: 'COMPLETED',
  closer: { kind: 'pr', number: pr, merged: true, baseRefName: 'main', repo: 'test-org/test-repo' },
});

/**
 * A member closed as completed BY HAND (no closer) on 2026-09-12 10:00, vouched
 * for only by one closing reference: PR `pr` of the project repo, merged into
 * `main` at `mergedAt` (#768's imboard#4116 shape); `more` overrides any field
 * (#799 `lastReopenedAt`, #850 `closedAt`/`createdAt`/`closingPrsTruncated`).
 */
const CLOSED_BY_HAND_REF = (
  pr: number,
  mergedAt: string,
  more: Partial<IssueCloseTruth> = {}
): Partial<IssueCloseTruth> => ({
  state: 'CLOSED',
  stateReason: 'COMPLETED',
  closedAt: '2026-09-12T10:00:00Z',
  closer: null,
  closingPrs: [
    { number: pr, merged: true, mergedAt, baseRefName: 'main', repo: 'test-org/test-repo' },
  ],
  ...more,
});

/** Commit a file straight to origin/main of the scratch repo and return its sha. */
function commitOnMain(repo: string, file: string): string {
  fs.writeFileSync(path.join(repo, file), `${file}\n`);
  commitAllAndPush(repo, `direct commit ${file}`);
  return gitAt(['rev-parse', 'HEAD'], repo).trim();
}

describe('#768: a batch anchor closes off the happy path only on positive evidence', () => {
  it('imboard#4244 shape: blocked at validate, members later ship via a commit in main and a merged PR → anchor closed with a batch-close:v1 comment naming each; idempotent on rerun', async () => {
    const { h, repo, batchId } = await blockedBatchHarness('b-20260912-02', 4244, 4146, [4147]);
    const sha = commitOnMain(repo, 'direct-4146.txt');
    setIssueTruth(h.truthDir, 4244, { labels: ['batch-epic'] });
    setIssueTruth(h.truthDir, 4146, {
      state: 'CLOSED',
      stateReason: 'COMPLETED',
      closer: { kind: 'commit', oid: sha },
    });
    setIssueTruth(h.truthDir, 4147, COMPLETED_BY_PR(4256));

    h.tick();

    expect(issueTruth(h.truthDir, 4244).state).toBe('CLOSED');
    const comments = anchorComments(h.truthDir, 4244);
    expect(comments).toHaveLength(1);
    expect(comments[0].startsWith(`<!-- batch-close:v1 batch=${batchId} anchor -->`)).toBe(true);
    expect(comments[0]).toContain(`| #4146 | commit ${sha.slice(0, 12)} |`);
    expect(comments[0]).toContain('| #4147 | PR #4256 |');
    expect(findBatch(h.state(), batchId)?.anchor_closed_at).not.toBeNull();
    expect(
      h.deps.journal
        .read()
        .some((e) => e.event === 'anchor-closed' && e.unit === `batch:${batchId}`)
    ).toBe(true);

    // Rerun: nothing is posted or closed a second time.
    const writesBefore = ghWrites(h.truthDir).length;
    h.tick();
    h.tick();
    expect(ghWrites(h.truthDir)).toHaveLength(writesBefore);
    expect(anchorComments(h.truthDir, 4244)).toHaveLength(1);
    expect(sweepFor(h)).toEqual([]);
  }, 60_000);

  it('the marker makes a retried close idempotent: a close that failed after the comment landed closes next tick WITHOUT a second comment', async () => {
    const { h } = await blockedBatchHarness('b-768-retry', 7680, 7681);
    setIssueTruth(h.truthDir, 7680, {});
    setIssueTruth(h.truthDir, 7681, COMPLETED_BY_PR(9768));
    fs.writeFileSync(path.join(h.truthDir, '7680.close-fail'), '');

    h.tick();
    expect(issueTruth(h.truthDir, 7680).state).toBe('OPEN');
    expect(anchorComments(h.truthDir, 7680)).toHaveLength(1);
    expect(h.deps.journal.read().some((e) => e.event === 'anchor-close-failed')).toBe(true);

    h.tick();
    expect(issueTruth(h.truthDir, 7680).state).toBe('CLOSED');
    expect(anchorComments(h.truthDir, 7680)).toHaveLength(1);
  }, 60_000);

  it('a marker posted by someone else does not count: sched still posts its own audit comment', async () => {
    const { h, batchId } = await blockedBatchHarness('b-768-spoof', 7682, 7683);
    setIssueTruth(h.truthDir, 7682, {});
    setIssueTruth(h.truthDir, 7683, COMPLETED_BY_PR(9771));
    fs.writeFileSync(
      path.join(h.truthDir, '7682.comments.json'),
      JSON.stringify([
        { author: 'mallory', body: `<!-- batch-close:v1 batch=${batchId} anchor -->` },
      ])
    );

    h.tick();

    expect(issueTruth(h.truthDir, 7682).state).toBe('CLOSED');
    const mine = readComments(h.truthDir, 7682).filter((c) => c.author === FAKE_GH_LOGIN);
    expect(mine).toHaveLength(1);
    expect(mine[0].body).toContain('| #7683 | PR #9771 |');
  }, 60_000);

  it('a close that keeps failing journals once, not every tick (#632 dedup)', async () => {
    const { h, batchId } = await blockedBatchHarness('b-768-dedup', 7684, 7685);
    setIssueTruth(h.truthDir, 7684, {});
    setIssueTruth(h.truthDir, 7685, COMPLETED_BY_PR(9772));
    fs.writeFileSync(path.join(h.truthDir, '7684.close-fail-always'), '');

    h.tick();
    h.tick();
    h.tick();

    const failed = h.deps.journal
      .read()
      .filter((e) => e.event === 'anchor-close-failed' && e.unit === `batch:${batchId}`);
    expect(failed).toHaveLength(1);
    expect(findBatch(h.state(), batchId)?.anchor_close_failed_ticks).toBe(3);
  }, 60_000);

  it('imboard#4253 shape: hand-recovered, rebase-merged batch PR the ledger never recorded and that never mentions the anchor → batch reconciles, anchor closed, blocked worktree KEPT', async () => {
    const { h, batchId } = await blockedBatchHarness('b-20260913-01', 4253, 4116);
    // Rebase-merge rewrote the SHAs: the batch branch is NOT an ancestor of
    // main, and `batch.pr` was never recorded — neither #686 signal can fire.
    expect(findBatch(h.state(), batchId)?.pr).toBeNull();
    setIssueTruth(h.truthDir, 4253, { labels: ['batch-epic'] });
    // The REAL shape (verified on imboard-monorepo): PR #4255 said
    // `Closes #4116` and merged, GitHub did not close the issue, and a person
    // closed it by hand minutes later — so the close event has NO closer, and
    // only the merged closing reference vouches for it (#850: merged at or
    // before that close).
    setIssueTruth(
      h.truthDir,
      4116,
      CLOSED_BY_HAND_REF(4255, '2026-09-12T10:00:00Z', { closedAt: '2026-09-12T10:05:00Z' })
    );

    const result = h.tick();

    expect(result.mergeAccepted).toContain(`batch:${batchId}`);
    const batch = findBatch(h.state(), batchId);
    expect(batch?.status).toBe('done');
    expect(h.state().entries.find((e) => e.issue === 4116)?.status).toBe('done');
    // Not torn down: the members shipped outside the batch branch, so its
    // worktree may hold unpushed work — left in place, and the journal says so.
    expect(fs.existsSync(batch?.worktree as string)).toBe(true);
    // #855: the keep decision is persisted, so the terminal-batch safety net
    // leaves this batch's parallel `member_runs[]` trees alone too.
    expect(batch?.worktree_kept).toBe(true);
    const ev = h.deps.journal
      .read()
      .find((e) => e.event === 'stale-failure-reconciled' && e.unit === `batch:${batchId}`);
    expect(String(ev?.detail)).toContain('CLOSED as completed');
    expect(String(ev?.detail)).toContain('worktree KEPT');

    expect(issueTruth(h.truthDir, 4253).state).toBe('CLOSED');
    const [comment] = anchorComments(h.truthDir, 4253);
    expect(comment).toContain('| #4116 | PR #4255 (closing reference; issue closed by hand) |');
  }, 60_000);

  // NEGATIVE: every shape without verified shipping evidence, or with a
  // failure trail, keeps the anchor OPEN and is surfaced as needs-operator —
  // or, for a shape GitHub answered but could not settle, `unknown` (#850).
  const NEGATIVE_SHAPES: Array<{
    name: string;
    reason: string;
    /** The sweep's verdict for the anchor; default `needs-operator`. */
    verdict?: 'needs-operator' | 'unknown';
    arrange: (h: BatchHarness, batchId: string, repo: string) => void;
  }> = [
    {
      name: 'a member still open',
      reason: 'member-open:#7692',
      arrange: (h) => setIssueTruth(h.truthDir, 7692, {}),
    },
    {
      name: 'a member closed NOT_PLANNED',
      reason: 'member-closed-not_planned:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, { state: 'CLOSED', stateReason: 'NOT_PLANNED' }),
    },
    {
      name: 'a member self-closed by its author as completed (no linked PR or commit)',
      reason: 'member-closed-by-hand:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, {
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          closer: null,
        }),
    },
    {
      name: 'a member closed by hand whose only closing reference is an UNMERGED PR',
      reason: 'member-closed-by-hand:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, {
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          closer: null,
          closingPrs: [
            { number: 9779, merged: false, baseRefName: 'main', repo: 'test-org/test-repo' },
            { number: 9780, merged: true, baseRefName: 'main', repo: 'test-org/other-repo' },
          ],
        }),
    },
    {
      // #799: PR #9781 merged and closed it, the member was REOPENED (the PR
      // did not finish it), then a person closed it by hand — the stale
      // reference must not vouch for that later close.
      name: 'a member closed by hand whose only merged closing reference predates its last reopen',
      reason: 'member-closed-by-hand-ref-pr-9781-predates-reopen:#7692',
      arrange: (h) =>
        setIssueTruth(
          h.truthDir,
          7692,
          CLOSED_BY_HAND_REF(9781, '2026-09-10T10:00:00Z', {
            lastReopenedAt: '2026-09-11T10:00:00Z',
          })
        ),
    },
    {
      // #850: closed by hand, and only THEN did a PR naming it (`Closes #N`)
      // merge — that merge did not back the close, so it cannot vouch for it.
      name: 'a member closed by hand whose only merged closing reference merged AFTER that close',
      reason: 'member-closed-by-hand-ref-pr-9782-postdates-close:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, CLOSED_BY_HAND_REF(9782, '2026-09-13T10:00:00Z')),
    },
    {
      // #850 review: the PR merged before the member even existed — only an
      // edit made after the fact can have linked it.
      name: 'a member closed by hand whose only merged closing reference predates the issue itself',
      reason: 'member-closed-by-hand-ref-pr-9786-predates-issue:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, CLOSED_BY_HAND_REF(9786, '2026-08-31T10:00:00Z')),
    },
    {
      // #850: no readable close time — fail closed, never read as "no bound".
      name: 'a member closed by hand whose close time cannot be read',
      reason: 'member-closed-by-hand-close-time-unreadable:#7692',
      arrange: (h) =>
        setIssueTruth(
          h.truthDir,
          7692,
          CLOSED_BY_HAND_REF(9783, '2026-09-10T10:00:00Z', { closedAt: null })
        ),
    },
    {
      // #850: closed by hand; the one reference read merged AFTER that close,
      // and GitHub says more exist — one that vouches may be on the next page.
      name: 'a member closed by hand whose closing-reference list is truncated',
      reason: 'member-closed-by-hand-refs-truncated:#7692',
      verdict: 'unknown',
      arrange: (h) =>
        setIssueTruth(
          h.truthDir,
          7692,
          CLOSED_BY_HAND_REF(9785, '2026-09-13T10:00:00Z', { closingPrsTruncated: true })
        ),
    },
    {
      name: 'a member closed by an UNMERGED PR',
      reason: 'member-closer-pr-unmerged-9773:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, {
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          closer: {
            kind: 'pr',
            number: 9773,
            merged: false,
            baseRefName: 'main',
            repo: 'test-org/test-repo',
          },
        }),
    },
    {
      name: "a member closed by a merged PR in ANOTHER repository ('Fixes test-org/test-repo#N')",
      reason: 'member-closer-pr-9778-other-repo:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, {
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          closer: {
            kind: 'pr',
            number: 9778,
            merged: true,
            baseRefName: 'main',
            repo: 'test-org/other-repo',
          },
        }),
    },
    {
      name: 'a member issue that no longer resolves (deleted / transferred)',
      reason: 'member-missing:#7692',
      arrange: (h) => setIssueTruth(h.truthDir, 7692, { state: 'MISSING' }),
    },
    {
      name: 'a member closed by a commit that is not in main',
      reason: 'member-closer-commit-',
      arrange: (h, _batchId, repo) => {
        gitAt(['checkout', '-q', '-b', 'side'], repo);
        fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n');
        gitAt(['add', '.'], repo);
        gitAt(['commit', '-qm', 'side'], repo);
        const oid = gitAt(['rev-parse', 'HEAD'], repo).trim();
        gitAt(['checkout', '-q', 'main'], repo);
        setIssueTruth(h.truthDir, 7692, {
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          closer: { kind: 'commit', oid },
        });
      },
    },
    {
      name: 'a member handed back (Decision-Pending, any case), even though shipped',
      reason: 'member-handed-back:#7692',
      arrange: (h) =>
        setIssueTruth(h.truthDir, 7692, { ...COMPLETED_BY_PR(9769), labels: ['Decision-Pending'] }),
    },
    {
      name: 'a member evicted, even though GitHub shows it shipped',
      reason: 'member-evicted:#7691',
      arrange: (h, batchId) =>
        h.store.withLock((s) => ({
          state: patchBatch(s, batchId, {
            evictions: [
              {
                issue: 7691,
                reason: 'suite-red',
                attribution: 'overlap',
                reverted_commits: [],
                group: [],
                at: new Date().toISOString(),
              },
            ],
          }),
          result: null,
        })),
    },
    {
      name: 'an abandoned batch (dissolved, members requeued full-cycle)',
      reason: 'batch-dissolved',
      arrange: (h, batchId) =>
        h.store.withLock((s) => ({ state: abandonBatch(s, batchId).state, result: null })),
    },
  ];

  for (const shape of NEGATIVE_SHAPES) {
    const verdict = shape.verdict ?? 'needs-operator';
    it(`NEGATIVE — ${shape.name}: anchor stays open, batch not reconciled, shows ${verdict}`, async () => {
      const batchId = `b-768-neg-${NEGATIVE_SHAPES.indexOf(shape)}`;
      const { h, repo } = await blockedBatchHarness(batchId, 7690, 7691, [7692]);
      setIssueTruth(h.truthDir, 7690, { labels: ['batch-epic'] });
      setIssueTruth(h.truthDir, 7691, COMPLETED_BY_PR(9767));
      setIssueTruth(h.truthDir, 7692, COMPLETED_BY_PR(9766));
      shape.arrange(h, batchId, repo);
      const statusBefore = findBatch(h.state(), batchId)?.status;
      const worktree = findBatch(h.state(), batchId)?.worktree as string;

      h.tick();
      h.tick();

      expect(issueTruth(h.truthDir, 7690).state).toBe('OPEN');
      expect(anchorComments(h.truthDir, 7690)).toEqual([]);
      expect(ghWrites(h.truthDir)).toEqual([]);
      expect(findBatch(h.state(), batchId)?.anchor_closed_at).toBeNull();
      expect(findBatch(h.state(), batchId)?.status).toBe(statusBefore);
      if (statusBefore === 'blocked') expect(fs.existsSync(worktree)).toBe(true);
      const row = sweepFor(h)?.find((a) => a.anchor === 7690);
      expect(row?.verdict).toBe(verdict);
      expect(row?.reasons.some((r) => r.startsWith(shape.reason))).toBe(true);
      expect(row?.members.map((m) => m.issue)).toEqual([7691, 7692]);
    }, 60_000);
  }

  it('NEGATIVE — a member evicted WHILE the pass reads GitHub: the fresh re-check before the close refuses', async () => {
    const { h, batchId } = await blockedBatchHarness('b-768-race', 7686, 7687, [7688]);
    setIssueTruth(h.truthDir, 7686, {});
    setIssueTruth(h.truthDir, 7687, COMPLETED_BY_PR(9774));
    setIssueTruth(h.truthDir, 7688, COMPLETED_BY_PR(9775));
    const gt = h.deps.groundTruth;
    const read = gt.issueCloseTruth?.bind(gt);
    h.deps.groundTruth = {
      ...gt,
      issueCloseTruth: (n) => {
        if (n === 7688) {
          // A concurrent eviction lands between the snapshot and the close.
          h.store.withLock((s) => ({
            state: patchBatch(s, batchId, {
              evictions: [
                {
                  issue: 7688,
                  reason: 'suite-red',
                  attribution: 'overlap',
                  reverted_commits: [],
                  group: [],
                  at: new Date().toISOString(),
                },
              ],
            }),
            result: null,
          }));
        }
        return read?.(n);
      },
    };

    h.tick();

    expect(issueTruth(h.truthDir, 7686).state).toBe('OPEN');
    expect(ghWrites(h.truthDir)).toEqual([]);
  }, 60_000);

  it('NEGATIVE — a member REOPENED between the verdict read and the close: the fresh GitHub re-read refuses', async () => {
    const { h } = await blockedBatchHarness('b-768-reopen', 7760, 7761);
    setIssueTruth(h.truthDir, 7760, {});
    setIssueTruth(h.truthDir, 7761, COMPLETED_BY_PR(9781));
    const gt = h.deps.groundTruth;
    const read = gt.issueCloseTruth?.bind(gt);
    let memberReads = 0;
    h.deps.groundTruth = {
      ...gt,
      issueCloseTruth: (n) => {
        const truth = read?.(n);
        // After the (cached) verdict read, the member is reopened on GitHub.
        if (n === 7761 && ++memberReads === 1) setIssueTruth(h.truthDir, 7761, {});
        return truth;
      },
    };

    h.tick();

    expect(memberReads).toBeGreaterThanOrEqual(2);
    expect(issueTruth(h.truthDir, 7760).state).toBe('OPEN');
    expect(ghWrites(h.truthDir)).toEqual([]);
  }, 60_000);

  /** Make every `git fetch` through the batch exec fail, leaving the (current) remote-tracking ref in place. */
  function failGitFetch(h: BatchHarness): void {
    const exec = h.deps.batchExec as ExecFn;
    h.deps.batchExec = (file, args, cwd) =>
      file === 'git' && args[0] === 'fetch' ? null : exec(file, args, cwd);
  }

  it('NEGATIVE — a failed base fetch verifies no commit closer, even one really in origin/main', async () => {
    const { h, repo } = await blockedBatchHarness('b-768-nofetch-commit', 7762, 7763);
    const sha = commitOnMain(repo, 'direct-7763.txt');
    setIssueTruth(h.truthDir, 7762, {});
    setIssueTruth(h.truthDir, 7763, {
      state: 'CLOSED',
      stateReason: 'COMPLETED',
      closer: { kind: 'commit', oid: sha },
    });
    failGitFetch(h);

    h.tick();

    expect(issueTruth(h.truthDir, 7762).state).toBe('OPEN');
    expect(ghWrites(h.truthDir)).toEqual([]);
  }, 60_000);

  it('NEGATIVE — a failed base fetch yields no commits-in-base reconcile evidence', async () => {
    const { h, repo, batchId } = await blockedBatchHarness('b-768-nofetch-anc', 7764, 7765);
    const batch = findBatch(h.state(), batchId);
    mergeBatchBranchIntoMain(repo, batch?.branch as string, batch?.worktree as string);
    failGitFetch(h);

    const result = h.tick();

    expect(result.mergeAccepted).not.toContain(`batch:${batchId}`);
    expect(findBatch(h.state(), batchId)?.status).toBe('blocked');
  }, 60_000);

  it('never acts without a verified project repository (the cwd may be another repo)', async () => {
    const { h, batchId } = await blockedBatchHarness('b-768-norepo', 7693, 7694, [], {
      noAnchorRepo: true,
    });
    setIssueTruth(h.truthDir, 7693, {});
    setIssueTruth(h.truthDir, 7694, COMPLETED_BY_PR(9776));

    h.tick();

    expect(issueTruth(h.truthDir, 7693).state).toBe('OPEN');
    expect(ghWrites(h.truthDir)).toEqual([]);
    expect(findBatch(h.state(), batchId)?.status).toBe('blocked');
  }, 60_000);

  it('an anchor older than the 7-day window is only surfaced (closable), never auto-closed', async () => {
    const { h, batchId } = await blockedBatchHarness('b-768-old', 7697, 7698);
    setIssueTruth(h.truthDir, 7697, {});
    setIssueTruth(h.truthDir, 7698, COMPLETED_BY_PR(9777));
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    h.store.withLock((s) => ({ state: patchBatch(s, batchId, {}, old), result: null }));

    h.tick();

    expect(issueTruth(h.truthDir, 7697).state).toBe('OPEN');
    expect(ghWrites(h.truthDir)).toEqual([]);
    expect(sweepFor(h)?.find((a) => a.anchor === 7697)?.verdict).toBe('closable');
  }, 60_000);

  it('an unreachable member read never closes the anchor, and stops the sweep', async () => {
    const { h } = await blockedBatchHarness('b-768-unreach', 7695, 7696, [7699]);
    setIssueTruth(h.truthDir, 7695, {});
    setIssueTruth(h.truthDir, 7696, COMPLETED_BY_PR(9770));
    // 7699 has no truth file → the poll "failed".

    h.tick();

    expect(issueTruth(h.truthDir, 7695).state).toBe('OPEN');
    expect(sweepFor(h)?.find((a) => a.anchor === 7695)?.verdict).toBe('unknown');
  }, 60_000);
});

describe('integration #707: a batch dispatches through its recorded profile', () => {
  const GLM_PROFILES = (truthDir: string) => ({
    glm: {
      // The SAME fake agent — runnable end-to-end (the profile REPLACES the
      // default template, so it must carry the milestones dir) — but
      // distinguishable by the extra marker arg AND the per-tier models.
      command: [
        'node',
        FAKE_AGENT,
        '--mode=batch',
        '--profile-member=glm',
        `--milestones-dir=${truthDir}`,
      ],
      tier_models: { mechanical: 'glm-flash', mid: 'glm-5.3', strong: 'glm-strong' },
    },
  });

  function readSpawned(
    storeDir: string
  ): Array<{ event: string; unit: string; cmd?: string; model?: string }> {
    return readJsonl(path.join(storeDir, 'events.jsonl')).filter(
      (e) => (e as { event: string }).event === 'spawned'
    ) as Array<{ event: string; unit: string; cmd?: string; model?: string }>;
  }

  it('member, tail, and report agents all spawn the PROFILE command + model (AC2)', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      profiles: GLM_PROFILES,
    });
    h.enqueue([
      { issue: 611, mode: 'slot', batch: 'b-prof', anchor: 610, tier: 'mid', dispatch: 'glm' },
    ]);

    // Tick 1: real batch-setup, then member 1 — through the profile.
    let result = h.tick();
    expect(result.spawned).toEqual(['batch:b-prof']);
    let spawned = readSpawned(h.deps.store.dir);
    expect(spawned.length).toBeGreaterThanOrEqual(1);
    // batch-setup AND the member both rode the profile command + its tier model.
    for (const event of spawned) {
      // the PROFILE template (its marker arg), not the harness default
      expect(event.cmd).toContain('--profile-member=glm');
    }
    const memberSpawn = spawned[spawned.length - 1];
    expect(memberSpawn.model).toBe('glm-5.3'); // the profile's own mid tier

    // Member completes; the last member means validate → tail spawn.
    const pid = batchSlotPid(h, 'b-prof') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    result = h.tick();
    expect(result.spawned).toEqual(['batch:b-prof']); // the tail agent
    const batch = findBatch(h.state(), 'b-prof');
    expect(batch?.status).toBe('reviewing');
    spawned = readSpawned(h.deps.store.dir);
    const tailSpawn = spawned[spawned.length - 1];
    expect(tailSpawn.cmd).toContain('--profile-member=glm');
    // the tail integrator runs at the strong tier — the PROFILE's strong model
    expect(tailSpawn.model).toBe('glm-strong');
  }, 60_000);

  it('#771: a review=full member dispatches at the PROFILE strong tier even when its manifest tier is lower', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      profiles: GLM_PROFILES,
    });
    h.enqueue([
      {
        issue: 7711,
        mode: 'slot',
        batch: 'b-review',
        anchor: 7710,
        tier: 'mid',
        review: 'full',
        dispatch: 'glm',
      },
    ]);

    const result = h.tick();
    expect(result.spawned).toEqual(['batch:b-review']);
    const spawned = readSpawned(h.deps.store.dir) as Array<{
      cmd?: string;
      model?: string;
      tier?: string;
      review?: string;
      issue?: number;
    }>;
    const memberSpawn = spawned[spawned.length - 1];
    expect(memberSpawn.issue).toBe(7711);
    // Still the batch's profile family — only the tier is floored.
    expect(memberSpawn.cmd).toContain('--profile-member=glm');
    expect(memberSpawn.tier).toBe('strong');
    expect(memberSpawn.model).toBe('glm-strong');
    expect(memberSpawn.review).toBe('full');
    // The manifest tier stays recorded as written.
    expect(h.state().entries.find((e) => e.issue === 7711)?.tier).toBe('mid');
  });

  it('#713: full-cycle and batch entries both use the requested profile in one tick', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 2,
      profiles: GLM_PROFILES,
    });
    h.enqueue([
      { issue: 7131, mode: 'full', tier: 'mid', dispatch: 'glm' },
      { issue: 7132, mode: 'slot', batch: 'b-mixed', anchor: 7130, tier: 'mid', dispatch: 'glm' },
    ]);

    const result = h.tick();

    expect(result.spawned).toContain('issue:7131');
    expect(result.spawned).toContain('batch:b-mixed');
    const spawned = readSpawned(h.deps.store.dir);
    expect(spawned.filter((event) => event.cmd?.includes('--profile-member=glm'))).toHaveLength(
      spawned.length
    );
    expect(spawned.find((event) => event.unit === 'issue:7131')?.model).toBe('glm-5.3');
  });

  it('#810 evidence 2+3: a profiled batch PARKS a hand-back (scope-mismatch) and an unverified exit with profile + branch; `sched requeue` continues them full-cycle on that profile', async () => {
    // b-20260924-04: #4408 handed back `scope-mismatch` with no commits;
    // b-20260924-02: #4174 exited unverified on an `openai` batch. Both were
    // requeued `mode=full, dispatch_profile=null` from main (#713 class).
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      profiles: (truthDir) => ({
        glm: {
          command: [
            'node',
            FAKE_AGENT,
            '--mode=batch',
            '--profile-member=glm',
            `--milestones-dir=${truthDir}`,
            '--commit-file=f-{issue}.txt',
            '--evict-members=8302',
            '--evict-reason=scope-mismatch',
            '--die-members=8303',
          ],
          tier_models: { mechanical: 'glm-flash', mid: 'glm-5.3', strong: 'glm-strong' },
        },
      }),
    });
    h.enqueue([
      { issue: 8301, mode: 'slot', batch: 'b-prof', anchor: 8300, tier: 'mid', dispatch: 'glm' },
      { issue: 8302, mode: 'slot', batch: 'b-prof', tier: 'mid', dispatch: 'glm' },
      { issue: 8303, mode: 'slot', batch: 'b-prof', tier: 'mid', dispatch: 'glm' },
    ]);
    for (let i = 0; i < 3; i++) {
      h.tick();
      const pid = batchSlotPid(h, 'b-prof') as number;
      expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    }
    h.tick(); // 8303 exits unverified → 1 eviction (+1 hand-back) — within threshold

    const batch = findBatch(h.state(), 'b-prof');
    expect(batch?.status).toBe('reviewing');
    const entries = h.state().entries;
    expect(entries.find((e) => e.issue === 8302)).toMatchObject({
      status: 'handed-back',
      reason: 'scope-mismatch',
      dispatch_profile: 'glm',
      failure_evidence: expect.objectContaining({ branch: memberBranchFor('b-prof', 2, 8302) }),
    });
    expect(entries.find((e) => e.issue === 8303)).toMatchObject({
      status: 'evicted',
      reason: 'agent-exited-unverified',
      dispatch_profile: 'glm',
      failure_evidence: expect.objectContaining({ branch: memberBranchFor('b-prof', 3, 8303) }),
    });
    // Parked members are not runnable — nothing redispatches them by itself.
    const runnable = runnableUnits(h.state()).map((u) => (u.kind === 'issue' ? u.issue : u.batch));
    expect(runnable).not.toContain(8302);
    expect(runnable).not.toContain(8303);
    // The member's pushed branch survived the member teardown.
    expect(
      gitAt(['rev-parse', '--verify', `origin/${memberBranchFor('b-prof', 3, 8303)}`], repo).trim()
    ).toMatch(/^[0-9a-f]{40}$/);

    // The operator's remedy: full-cycle on the SAME profile, from the branch.
    h.store.withLock((s) => ({ state: requeueParkedMember(s, 8303).state, result: null }));
    expect(h.state().entries.find((e) => e.issue === 8303)).toMatchObject({
      status: 'requeued',
      mode: 'full',
      batch: null,
      dispatch_profile: 'glm',
      failure_evidence: expect.objectContaining({ branch: memberBranchFor('b-prof', 3, 8303) }),
    });
    expect(runnableUnits(h.state()).some((u) => u.kind === 'issue' && u.issue === 8303)).toBe(true);
    // A validated member is not a parked one — the remedy refuses it.
    expect(() => requeueParkedMember(h.state(), 8301)).toThrow(/not a parked batch member/);
  }, 60_000);

  it('a batch whose profile no longer resolves pre-merge DISSOLVES loudly instead of falling back (AC5 spirit, engine side)', async () => {
    const repo = scratchRepo();
    // Config knows NO profiles at all; the batch records one anyway (a
    // config edit between enqueue and the first tick).
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([{ issue: 621, mode: 'slot', batch: 'b-gone', anchor: 620, tier: 'mid' }]);
    // Retro-record the profile the config no longer carries.
    h.store.withLock((state) => ({
      state: patchBatch(state, 'b-gone', { dispatch_profile: 'ghost' }, new Date()),
      result: null,
    }));

    const result = h.tick();
    const batch = findBatch(h.state(), 'b-gone');
    // Pre-merge, the batch is DISSOLVED (a legal edge from `ready`) with the
    // reason on the journal — never a silent default-dispatch continuation.
    expect(batch?.status).toBe('dissolved');
    expect(result.failed).toContain('batch:b-gone');
    // The member requeued as a full-cycle unit carrying the reason.
    const entry = h.state().entries.find((e) => e.issue === 621);
    expect(entry?.mode).toBe('full');
    expect(entry?.failure_evidence?.reason).toContain('dispatch-profile-missing:ghost');
    // Nothing was spawned this tick.
    expect(result.spawned).toEqual([]);
    // The requeued full-cycle member DOES spawn next tick — on the DEFAULT
    // dispatch (no profile), the coherent recovery the dissolve exists for.
    const next = h.tick();
    expect(next.spawned).toEqual(['issue:621']);
    const memberSpawn = readSpawned(h.deps.store.dir).at(-1);
    expect(memberSpawn?.cmd).not.toContain('--PROF'); // default template, not the ghost profile
  }, 60_000);

  it('handles every batch independently when the same recorded profile is missing', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 2 });
    h.enqueue([
      { issue: 641, mode: 'slot', batch: 'b-gone-a', anchor: 640, tier: 'mid' },
      { issue: 642, mode: 'slot', batch: 'b-gone-b', anchor: 640, tier: 'mid' },
    ]);
    h.store.withLock((state) => ({
      state: patchBatch(
        patchBatch(state, 'b-gone-a', { dispatch_profile: 'ghost' }, new Date()),
        'b-gone-b',
        { dispatch_profile: 'ghost' },
        new Date()
      ),
      result: null,
    }));

    const result = h.tick();

    expect(findBatch(h.state(), 'b-gone-a')?.status).toBe('dissolved');
    expect(findBatch(h.state(), 'b-gone-b')?.status).toBe('dissolved');
    expect(result.failed).toEqual(expect.arrayContaining(['batch:b-gone-a', 'batch:b-gone-b']));
  });

  it('does not reprocess a missing profile for a terminal batch', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([{ issue: 651, mode: 'slot', batch: 'b-terminal-gone', anchor: 650, tier: 'mid' }]);
    h.store.withLock((state) => ({
      state: patchBatch(
        state,
        'b-terminal-gone',
        { status: 'dissolved', dispatch_profile: 'ghost' },
        new Date()
      ),
      result: null,
    }));

    h.tick();
    h.tick();

    const events = readJsonl(path.join(h.deps.store.dir, 'events.jsonl'));
    expect(events.filter((event) => event.event === 'dispatch-profile-missing')).toHaveLength(0);
  });

  it('deduplicates a post-merge missing-profile notice across ticks', () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 1 });
    h.enqueue([{ issue: 661, mode: 'slot', batch: 'b-post-merge-gone', anchor: 660, tier: 'mid' }]);
    h.store.withLock((state) => ({
      state: {
        ...patchBatch(
          state,
          'b-post-merge-gone',
          { status: 'deployed', dispatch_profile: 'ghost' },
          new Date()
        ),
        paused: true,
      },
      result: null,
    }));

    h.tick();
    h.tick();

    const events = h.deps.journal
      .read()
      .filter(
        (event) =>
          event.event === 'dispatch-profile-missing' && event.unit === 'batch:b-post-merge-gone'
      );
    expect(events).toHaveLength(1);
  });

  it('terminates a live member before dissolving after its profile disappears', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], {
      maxSlots: 1,
      profiles: (truthDir) => ({
        glm: {
          command: [
            'node',
            FAKE_AGENT,
            '--mode=sleep',
            '--sleep-ms=30000',
            `--milestones-dir=${truthDir}`,
          ],
        },
      }),
    });
    h.enqueue([{ issue: 631, mode: 'slot', batch: 'b-live-gone', anchor: 630, dispatch: 'glm' }]);

    h.tick();
    const pid = batchSlotPid(h, 'b-live-gone');
    expect(pid).toBeDefined();
    if (pid === undefined) throw new Error('expected a live batch slot');
    expect(h.spawnDeps.isAlive(pid)).toBe(true);

    if (h.config.dispatch === undefined) throw new Error('expected dispatch config');
    h.config.dispatch.dispatch_profiles = {};
    h.tick();

    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    expect(findBatch(h.state(), 'b-live-gone')?.status).toBe('dissolved');
    const events = h.deps.journal.read();
    expect(
      events.some(
        (event) => event.event === 'member-worktree-torn-down' && event.unit === 'batch:b-live-gone'
      )
    ).toBe(true);
    expect(
      events.some((event) => event.event === 'teardown-done' && event.unit === 'batch:b-live-gone')
    ).toBe(true);
  }, 60_000);
});

// --- #809: parallel member dispatch ---

/** Every member slot (`batch:<id>#<issue>`) a batch currently holds, live or not. */
function memberSlots(h: BatchHarness, batchId: string) {
  return h.state().slots.filter((s) => s.unit?.startsWith(`batch:${batchId}#`) === true);
}

/** Wait until every given pid is dead. */
async function waitAllDead(h: BatchHarness, pids: number[], ms = 15_000): Promise<boolean> {
  for (const pid of pids) {
    if (!(await waitUntilDead(h.spawnDeps, pid, ms))) return false;
  }
  return true;
}

/** The live pids of a batch's member slots. */
function memberPids(h: BatchHarness, batchId: string): number[] {
  return memberSlots(h, batchId)
    .filter((s) => s.status === 'running' && s.pid !== null)
    .map((s) => s.pid as number);
}

describe('#809: parallel member dispatch', () => {
  it('AC1: a 3-member batch with disjoint files runs its members CONCURRENTLY — member phase ≈ max(member), not sum', async () => {
    const repo = scratchRepo();
    const holdMs = 2_000;
    const gateCalls: Array<{ worktree: string; id: string }> = [];
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', `--member-sleep-ms=${holdMs}`],
      {
        maxSlots: 3,
        parallel: true,
        capability: (worktree, id) => {
          gateCalls.push({ worktree, id });
          return { outcome: 'ok' };
        },
      }
    );
    h.enqueue([
      { issue: 8091, mode: 'slot', batch: 'b-par', anchor: 8090, tier: 'mid' },
      { issue: 8092, mode: 'slot', batch: 'b-par', tier: 'mid' },
      { issue: 8093, mode: 'slot', batch: 'b-par', tier: 'mid' },
    ]);

    const started = Date.now();
    // Tick 1: batch-setup, then ALL THREE members spawn — each in its own slot.
    const first = h.tick();
    let batch = findBatch(h.state(), 'b-par');
    expect(batch?.status).toBe('executing');
    expect(batch?.member_dispatch).toBe('parallel');
    expect(first.spawned).toEqual(['batch:b-par#8091', 'batch:b-par#8092', 'batch:b-par#8093']);
    expect(batch?.member_runs.map((r) => [r.issue, r.index, r.status])).toEqual([
      [8091, 1, 'running'],
      [8092, 2, 'running'],
      [8093, 3, 'running'],
    ]);
    // No batch-level slot is held while members run — members hold their own.
    expect(batchSlotPid(h, 'b-par')).toBeUndefined();
    const pids = memberPids(h, 'b-par');
    expect(pids).toHaveLength(3);
    // Concurrency is observable: all three agents are alive at the same time.
    expect(pids.every((pid) => h.spawnDeps.isAlive(pid))).toBe(true);
    // Every member is cut from the SAME integration base, in its OWN worktree
    // on its OWN branch.
    const integrationBranch = batch?.branch as string;
    const base = gitAt(['rev-parse', integrationBranch], repo).trim();
    const worktrees = new Set(batch?.member_runs.map((r) => r.worktree));
    expect(worktrees.size).toBe(3);
    for (const run of batch?.member_runs ?? []) {
      expect(run.branch).toBe(memberBranchFor('b-par', run.index, run.issue));
      expect(gitAt(['rev-parse', run.branch], repo).trim()).toBe(base);
    }

    expect(await waitAllDead(h, pids)).toBe(true);
    const memberPhaseMs = Date.now() - started;
    // Serial would take ≥ 3 × holdMs; concurrent members finish in ≈ one hold.
    expect(memberPhaseMs).toBeLessThan(3 * holdMs);

    // Tick 2: all three complete → gated → land IN MEMBER ORDER → aggregate
    // suite (once) → tail.
    const second = h.tick();
    expect(second.completed).toEqual(['batch:b-par#8091', 'batch:b-par#8092', 'batch:b-par#8093']);
    batch = findBatch(h.state(), 'b-par');
    expect(batch?.status).toBe('reviewing');
    expect(batch?.member_runs.every((r) => r.status === 'landed')).toBe(true);
    const log = gitAt(
      ['log', '--reverse', '--format=%s', `origin/main..${integrationBranch}`],
      repo
    )
      .trim()
      .split('\n');
    expect(log).toEqual([
      'feat: f-8091.txt (#8091)',
      'feat: f-8092.txt (#8092)',
      'feat: f-8093.txt (#8093)',
    ]);
    // Per-member attribution survives: one range per member, one commit each.
    expect(batch?.ranges.map((r) => [r.issue, r.commits.length])).toEqual([
      [8091, 1],
      [8092, 1],
      [8093, 1],
    ]);
    for (const issue of [8091, 8092, 8093]) {
      expect(h.state().entries.find((e) => e.issue === issue)?.status).toBe('validated');
    }
    // The incremental gate still ran per member, in each member's OWN worktree.
    for (const run of batch?.member_runs ?? []) {
      const gateIds = gateCalls
        .filter((c) => c.worktree === run.worktree && c.id !== 'worktree.prepare')
        .map((c) => c.id);
      expect(gateIds).toEqual(['typecheck.run', 'test.focused']);
      // Landed → torn down; the remote member branch is KEPT until the batch
      // ships or dissolves (#840).
      expect(fs.existsSync(run.worktree)).toBe(false);
      expect(gitAt(['ls-remote', 'origin', run.branch], repo).trim()).not.toBe('');
    }
    // Member slots are all released; the tail agent holds the batch slot.
    expect(memberSlots(h, 'b-par').every((s) => s.status === 'idle')).toBe(true);
    expect(batchSlotPid(h, 'b-par')).toBeDefined();
  }, 60_000);

  it('lands in MEMBER ORDER even when a later member finishes first — the integration branch holds only a member-order prefix', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--slow-members=8101', '--slow-ms=2500'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 8101, mode: 'slot', batch: 'b-order', anchor: 8100, tier: 'mid' },
      { issue: 8102, mode: 'slot', batch: 'b-order', tier: 'mid' },
      { issue: 8103, mode: 'slot', batch: 'b-order', tier: 'mid' },
    ]);
    h.tick();
    let batch = findBatch(h.state(), 'b-order');
    const integrationBranch = batch?.branch as string;
    const base = gitAt(['rev-parse', integrationBranch], repo).trim();
    const slow = memberSlots(h, 'b-order').find((s) => s.unit === 'batch:b-order#8101');
    const fast = memberSlots(h, 'b-order')
      .filter((s) => s.unit !== 'batch:b-order#8101')
      .map((s) => s.pid as number);
    expect(await waitAllDead(h, fast)).toBe(true);
    expect(h.spawnDeps.isAlive(slow?.pid as number)).toBe(true);

    // 8102/8103 verified, but 8101 is still running: NOTHING lands.
    h.tick();
    batch = findBatch(h.state(), 'b-order');
    expect(batch?.status).toBe('executing');
    expect(batch?.member_runs.map((r) => [r.issue, r.status])).toEqual([
      [8101, 'running'],
      [8102, 'verified'],
      [8103, 'verified'],
    ]);
    expect(gitAt(['rev-parse', integrationBranch], repo).trim()).toBe(base);

    expect(await waitUntilDead(h.spawnDeps, slow?.pid as number)).toBe(true);
    h.tick();
    batch = findBatch(h.state(), 'b-order');
    expect(batch?.status).toBe('reviewing');
    const log = gitAt(
      ['log', '--reverse', '--format=%s', `origin/main..${integrationBranch}`],
      repo
    )
      .trim()
      .split('\n');
    // Member order, rebased onto each predecessor — linear history.
    expect(log).toEqual([
      'feat: f-8101.txt (#8101)',
      'feat: f-8102.txt (#8102)',
      'feat: f-8103.txt (#8103)',
    ]);
    expect(gitAt(['rev-list', '--merges', '--count', integrationBranch], repo).trim()).toBe('0');
  }, 60_000);

  it('AC2: OVERLAPPING members whose diffs do not rebase onto the landed member are evicted (landing-conflict) with their pushed branches intact; the batch ships the winner', async () => {
    const repo = scratchRepo();
    // All three members create `shared.txt` with different content: the first
    // in member order lands, the other two cannot rebase onto it.
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=shared.txt'], {
      maxSlots: 3,
      parallel: true,
    });
    h.enqueue([
      { issue: 8111, mode: 'slot', batch: 'b-conf', anchor: 8110, tier: 'mid' },
      { issue: 8112, mode: 'slot', batch: 'b-conf', tier: 'mid' },
      { issue: 8113, mode: 'slot', batch: 'b-conf', tier: 'mid' },
    ]);
    h.tick();
    let batch = findBatch(h.state(), 'b-conf');
    const integrationBranch = batch?.branch as string;
    const m2 = batch?.member_runs.find((r) => r.issue === 8112);
    expect(m2).toBeDefined();
    expect(await waitAllDead(h, memberPids(h, 'b-conf'))).toBe(true);
    const m2PushedSha = gitAt(['rev-parse', `origin/${m2?.branch}`], repo).trim();

    // 2 of 3 evicted would cross the default >⅓ dissolve threshold — this
    // test is about the landing rail, so the batch tolerates it.
    h.config.dissolve_policy = { fraction: 1, min_evictions_before_dissolve: 3 };
    h.tick();
    batch = findBatch(h.state(), 'b-conf');
    expect(batch?.member_runs.map((r) => [r.issue, r.status])).toEqual([
      [8111, 'landed'],
      [8112, 'evicted'],
      [8113, 'evicted'],
    ]);
    expect(batch?.evictions.map((e) => [e.issue, e.reason])).toEqual([
      [8112, 'landing-conflict'],
      [8113, 'landing-conflict'],
    ]);
    // #810: the evicted members are PARKED with their member branch recorded
    // — nothing lost, and nothing restarted from scratch: the pushed member
    // branch still holds the member's own, un-rebased commit, and an
    // operator's `sched requeue` continues from it.
    for (const issue of [8112, 8113]) {
      const entry = h.state().entries.find((e) => e.issue === issue);
      const run = batch?.member_runs.find((r) => r.issue === issue);
      expect(entry).toMatchObject({ mode: 'slot', batch: 'b-conf', status: 'evicted' });
      expect(entry?.failure_evidence?.branch).toBe(run?.branch);
    }
    expect(gitAt(['rev-parse', `origin/${m2?.branch}`], repo).trim()).toBe(m2PushedSha);
    expect(fs.existsSync(m2?.worktree as string)).toBe(false);
    // The integration branch holds exactly the winning member, cleanly.
    const log = gitAt(['log', '--format=%s', `origin/main..${integrationBranch}`], repo).trim();
    expect(log).toBe('feat: shared.txt (#8111)');
    expect(batch?.status).toBe('reviewing');
    expect(
      h.deps.journal
        .read()
        .filter((e) => e.event === 'landing-failed' && e.reason === 'landing-conflict')
        .map((e) => e.issue)
    ).toEqual([8112, 8113]);
  }, 60_000);

  it('member_parallelism bounds how many members of one batch run at once', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--member-sleep-ms=500'], {
      maxSlots: 3,
      parallel: true,
      memberParallelism: 2,
    });
    h.enqueue([
      { issue: 8121, mode: 'slot', batch: 'b-cap', anchor: 8120, tier: 'mid' },
      { issue: 8122, mode: 'slot', batch: 'b-cap', tier: 'mid' },
      { issue: 8123, mode: 'slot', batch: 'b-cap', tier: 'mid' },
    ]);
    const first = h.tick();
    expect(first.spawned).toEqual(['batch:b-cap#8121', 'batch:b-cap#8122']);
    expect(findBatch(h.state(), 'b-cap')?.member_dispatch).toBe('parallel');
    expect(await waitAllDead(h, memberPids(h, 'b-cap'))).toBe(true);
    const second = h.tick();
    // The two finished members free their slots; the third spawns.
    expect(second.spawned).toEqual(['batch:b-cap#8123']);
    expect(await waitAllDead(h, memberPids(h, 'b-cap'))).toBe(true);
    h.tick();
    expect(findBatch(h.state(), 'b-cap')?.status).toBe('reviewing');
  }, 60_000);

  it('a member-blocked member is evicted without stopping its siblings; the batch continues', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--evict-members=8132'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 8131, mode: 'slot', batch: 'b-pevict', anchor: 8130, tier: 'mid' },
      { issue: 8132, mode: 'slot', batch: 'b-pevict', tier: 'mid' },
      { issue: 8133, mode: 'slot', batch: 'b-pevict', tier: 'mid' },
    ]);
    h.tick();
    expect(await waitAllDead(h, memberPids(h, 'b-pevict'))).toBe(true);
    h.tick();
    const batch = findBatch(h.state(), 'b-pevict');
    expect(batch?.evictions.map((e) => [e.issue, e.reason])).toEqual([[8132, 'test-failures']]);
    expect(batch?.status).toBe('reviewing');
    const log = gitAt(['log', '--reverse', '--format=%s', `origin/main..${batch?.branch}`], repo)
      .trim()
      .split('\n');
    expect(log).toEqual(['feat: f-8131.txt (#8131)', 'feat: f-8133.txt (#8133)']);
  }, 60_000);

  it('#810: a dissolve REFUSED over a validated member blocks the batch — the running member is stopped and parked with its branch, every slot released, the validated landing kept', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--slow-members=8162', '--slow-ms=30000'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 8161, mode: 'slot', batch: 'b-refuse', anchor: 8160, tier: 'mid' },
      { issue: 8162, mode: 'slot', batch: 'b-refuse', tier: 'mid' },
    ]);
    h.tick();
    const slowSlot = memberSlots(h, 'b-refuse').find((s) => s.unit === 'batch:b-refuse#8162');
    const slowPid = slowSlot?.pid as number;
    procsToKill.push(slowPid);
    const quick = memberPids(h, 'b-refuse').filter((pid) => pid !== slowPid);
    expect(await waitAllDead(h, quick)).toBe(true);
    h.tick(); // 8161 verified → lands → validated; 8162 still running
    expect(h.state().entries.find((e) => e.issue === 8161)?.status).toBe('validated');

    // The recorded profile stops resolving mid-run → a full dissolve, which
    // must not requeue the validated 8161 from scratch.
    h.store.withLock((state) => ({
      state: patchBatch(state, 'b-refuse', { dispatch_profile: 'ghost' }, new Date()),
      result: null,
    }));
    const slowBranch = findBatch(h.state(), 'b-refuse')?.member_runs.find(
      (r) => r.issue === 8162
    )?.branch;
    h.tick();

    const batch = findBatch(h.state(), 'b-refuse');
    expect(batch).toMatchObject({
      status: 'blocked',
      blocked_reason: 'dissolve-refused:dispatch-profile-missing:ghost',
    });
    expect(h.state().entries.find((e) => e.issue === 8161)).toMatchObject({
      status: 'validated',
      mode: 'slot',
      batch: 'b-refuse',
    });
    expect(h.state().entries.find((e) => e.issue === 8162)).toMatchObject({
      status: 'evicted',
      dispatch_profile: null,
      failure_evidence: expect.objectContaining({ branch: slowBranch }),
    });
    expect(await waitUntilDead(h.spawnDeps, slowPid)).toBe(true);
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
    // The integration branch (and its worktree) are kept for the operator.
    expect(fs.existsSync(batch?.worktree as string)).toBe(true);
    const report = buildStatusReport(h.state(), h.config, 'proj');
    expect(report.blocked.find((b) => b.status === 'batch-blocked')?.reason).toContain(
      'validated member(s) #8161'
    );
  }, 60_000);

  it('a dissolve mid-run KILLS the still-running members, releases their slots, and tears their worktrees down', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--die-members=8141,8142', '--slow-members=8143', '--slow-ms=30000'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 8141, mode: 'slot', batch: 'b-pdis', anchor: 8140, tier: 'mid' },
      { issue: 8142, mode: 'slot', batch: 'b-pdis', tier: 'mid' },
      { issue: 8143, mode: 'slot', batch: 'b-pdis', tier: 'mid' },
    ]);
    h.tick();
    const slowSlot = memberSlots(h, 'b-pdis').find((s) => s.unit === 'batch:b-pdis#8143');
    const slowPid = slowSlot?.pid as number;
    procsToKill.push(slowPid);
    const slowTree = findBatch(h.state(), 'b-pdis')?.member_runs.find((r) => r.issue === 8143)
      ?.worktree as string;
    const quick = memberPids(h, 'b-pdis').filter((pid) => pid !== slowPid);
    expect(await waitAllDead(h, quick)).toBe(true);

    h.tick(); // 2/3 evicted > ⅓ → dissolve
    const batch = findBatch(h.state(), 'b-pdis');
    expect(batch?.status).toBe('dissolved');
    expect(await waitUntilDead(h.spawnDeps, slowPid)).toBe(true);
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
    expect(fs.existsSync(slowTree)).toBe(false);
    // #810: the killed in-flight member is PARKED with its member branch, not
    // requeued from scratch; the two that died are parked too.
    const slowRun = batch?.member_runs.find((r) => r.issue === 8143);
    expect(h.state().entries.find((e) => e.issue === 8143)).toMatchObject({
      status: 'evicted',
      mode: 'slot',
      batch: 'b-pdis',
      failure_evidence: expect.objectContaining({ branch: slowRun?.branch }),
    });
    for (const issue of [8141, 8142]) {
      expect(h.state().entries.find((e) => e.issue === issue)?.status).toBe('evicted');
    }
  }, 60_000);

  it('gate-inconclusive in parallel: the member lands, the batch blocks once every member resolved, and sched resume --batch continues the parallel rail', async () => {
    const repo = scratchRepo();
    let broken = true;
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 3,
      parallel: true,
      capability: (worktree, id) =>
        broken && id === 'test.focused' && worktree.includes('-m1-8151')
          ? { outcome: 'automation-broken', reason: 'harness missing' }
          : { outcome: 'ok' },
    });
    h.enqueue([
      { issue: 8151, mode: 'slot', batch: 'b-pinc', anchor: 8150, tier: 'mid' },
      { issue: 8152, mode: 'slot', batch: 'b-pinc', tier: 'mid' },
    ]);
    h.tick();
    expect(await waitAllDead(h, memberPids(h, 'b-pinc'))).toBe(true);
    h.tick();
    let batch = findBatch(h.state(), 'b-pinc');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('gate-inconclusive:test.focused');
    // Both landed (F.11 parity); the inconclusive member keeps its tree and is
    // the serial "current member" the resume verb rechecks.
    expect(batch?.member_runs.map((r) => r.status)).toEqual(['landed', 'landed']);
    const m1 = batch?.member_runs[0];
    expect(batch?.executing_member).toBe(1);
    expect(batch?.member_worktree).toBe(m1?.worktree);
    expect(fs.existsSync(m1?.worktree as string)).toBe(true);

    broken = false;
    const out = resumeBlockedGate(
      batchDispatchDepsFrom(h, () => ({ outcome: 'ok' })),
      h.config,
      resolveDispatch(h.config),
      'b-pinc',
      new Date()
    );
    expect(out.outcome).toBe('completed');
    batch = findBatch(h.state(), 'b-pinc');
    expect(batch?.status).toBe('reviewing');
    expect(batch?.member_runs.every((r) => r.gate_inconclusive === null)).toBe(true);
    expect(fs.existsSync(m1?.worktree as string)).toBe(false);
  }, 60_000);

  it('serial opt-in: an eviction group, an intra-batch dep, or member_parallelism=1 keeps the serial rail', () => {
    const state = createEmptyState();
    const base = createBatch('b-x', [1, 2, 3], new Date());
    const cfg = { max_slots: 3 };
    expect(memberDispatchModeFor(state, base, cfg)).toBe('parallel');
    expect(memberDispatchModeFor(state, base, { ...cfg, member_parallelism: 1 })).toBe('serial');
    expect(memberDispatchModeFor(state, { ...base, eviction_groups: [[1, 2]] }, cfg)).toBe(
      'serial'
    );
    const withDep = enqueueEntries(
      state,
      [
        { issue: 1, mode: 'slot', batch: 'b-y', anchor: 9 },
        { issue: 2, mode: 'slot', batch: 'b-y', deps: [1] },
      ],
      new Date()
    );
    expect(memberDispatchModeFor(withDep, findBatch(withDep, 'b-y') as never, cfg)).toBe('serial');
  });

  it('an eviction-group batch dispatches serially on the batch slot even with parallelism enabled', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 3, parallel: true });
    h.enqueue([
      { issue: 8161, mode: 'slot', batch: 'b-grp', anchor: 8160, tier: 'mid' },
      { issue: 8162, mode: 'slot', batch: 'b-grp', tier: 'mid' },
    ]);
    h.store.withLock((s) => ({
      state: patchBatch(s, 'b-grp', { eviction_groups: [[8161, 8162]] }, new Date()),
      result: null,
    }));
    const first = h.tick();
    expect(first.spawned).toEqual(['batch:b-grp']);
    const batch = findBatch(h.state(), 'b-grp');
    expect(batch?.member_dispatch).toBe('serial');
    expect(batch?.executing_member).toBe(1);
    expect(memberSlots(h, 'b-grp')).toHaveLength(0);
  }, 60_000);

  it('upgrade safety: a batch already executing with no recorded mode (pre-1.23.0) stays on the serial rail', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch'], { maxSlots: 3 }); // serial claim
    h.enqueue([
      { issue: 8171, mode: 'slot', batch: 'b-old', anchor: 8170, tier: 'mid' },
      { issue: 8172, mode: 'slot', batch: 'b-old', tier: 'mid' },
    ]);
    h.tick();
    // Simulate a batch claimed by the old engine, then the engine upgraded to
    // one whose config allows parallel members.
    h.store.withLock((s) => ({
      state: patchBatch(s, 'b-old', { member_dispatch: null }, new Date()),
      result: null,
    }));
    delete h.config.member_parallelism;
    const pid = batchSlotPid(h, 'b-old') as number;
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    const result = h.tick();
    expect(result.spawned).toEqual(['batch:b-old']); // member 2, serially, on the batch slot
    expect(findBatch(h.state(), 'b-old')?.executing_member).toBe(2);
    expect(memberSlots(h, 'b-old')).toHaveLength(0);
  }, 60_000);

  it('sched stop --batch releases (and reports) every member slot of a parallel batch; abandon too', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--member-sleep-ms=30000'], {
      maxSlots: 3,
      parallel: true,
    });
    h.enqueue([
      { issue: 8181, mode: 'slot', batch: 'b-stop', anchor: 8180, tier: 'mid' },
      { issue: 8182, mode: 'slot', batch: 'b-stop', tier: 'mid' },
    ]);
    h.tick();
    procsToKill.push(...memberPids(h, 'b-stop'));
    const live = memberSlots(h, 'b-stop').filter((s) => s.status === 'running');
    expect(live).toHaveLength(2);
    const stopped = stopBatch(h.state(), 'b-stop', 'test');
    expect(stopped.releasedSlots.sort()).toEqual(live.map((s) => s.id).sort());
    expect(stopped.state.slots.every((s) => s.status === 'idle')).toBe(true);
    const abandoned = h.store.withLock((s) => {
      const r = abandonBatch(s, 'b-stop', 'test');
      return { state: r.state, result: r.requeued };
    });
    expect(abandoned).toEqual([8181, 8182]);
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
    // abandon ends the batch without a teardown: the next tick's terminal arm
    // stops any agent still running in a member tree and gives every tree back.
    const runs = findBatch(h.state(), 'b-stop')?.member_runs ?? [];
    expect(runs.every((r) => fs.existsSync(r.worktree))).toBe(true);
    h.tick();
    expect(runs.every((r) => !fs.existsSync(r.worktree))).toBe(true);
    expect(findBatch(h.state(), 'b-stop')?.member_runs.every((r) => r.torn_down)).toBe(true);
  }, 60_000);
});

/**
 * #791: `reconcileKeptWorktrees`'s own harness — a `done` batch takes no
 * branch in `runBatchTick`'s main per-batch loop (it is neither `executing`,
 * `reviewing`/`shipping`, nor `fixing`), so `groundTruth`/`spawnDeps`/
 * `runSuite` never need to be real; only `exec` (for the pool status query)
 * and `fsExists` (for the on-disk check) are exercised.
 *
 * Members `901`/`902` (rather than just `901`) so #834's `member_runs[]`
 * tests below can seed more than one run — `validateState` requires every
 * `member_runs[].issue` to be in `batch.members`.
 */
function keptWorktreeReconcileHarness() {
  const store = new SchedStore(tmpDir('sched-kept-wt-'));
  const journal = new Journal(store.dir);
  const now = new Date('2026-09-24T12:00:00.000Z');
  store.withLock(() => ({
    state: { ...createEmptyState(), batches: [createBatch('b-kept', [901, 902], now)] },
    result: undefined,
  }));

  let execImpl: ExecFn = () => null;
  const execCalls: Array<{ file: string; args: string[] }> = [];
  const killCalls: Array<Parameters<SpawnDeps['kill']>> = [];
  let fsExistsImpl: (p: string) => boolean = () => true;

  const config: SchedConfig = { max_slots: 1 };
  const dispatch = resolveDispatch(config);
  const deps: BatchDispatchDeps = {
    store,
    journal,
    groundTruth: stubGroundTruth(),
    spawnDeps: {
      spawn: () => {
        throw new Error('must not spawn in this test');
      },
      kill: (...args) => {
        killCalls.push(args);
        return true;
      },
      isAlive: () => true,
      processStart: () => null,
    },
    now: () => now,
    repoDir: store.dir,
    exec: (file, args, cwd) => {
      execCalls.push({ file, args });
      return execImpl(file, args, cwd);
    },
    fsExists: (p) => fsExistsImpl(p),
    runSuite: () => {
      throw new Error('must not run the aggregate suite in this test');
    },
  };

  return {
    store,
    execCalls,
    killCalls,
    setExec: (fn: ExecFn) => {
      execImpl = fn;
    },
    setFsExists: (fn: (p: string) => boolean) => {
      fsExistsImpl = fn;
    },
    /** Patches `b-kept` directly (bypasses the legal-transition table — this harness only cares about the `done` ledger fields #791 reads). */
    patch: (patch: Record<string, unknown>) => {
      store.withLock((s) => ({
        state: {
          ...s,
          batches: s.batches.map((b) => (b.id === 'b-kept' ? { ...b, ...patch } : b)),
        },
        result: undefined,
      }));
    },
    batch: () => findBatch(store.load(), 'b-kept'),
    events: () => readJsonl(path.join(store.dir, 'events.jsonl')),
    tick: () => runBatchTick(deps, config, dispatch),
    /**
     * #834: calls `reconcileKeptWorktrees` directly, bypassing
     * `runBatchTick`'s terminal-batch safety net (the `TERMINAL_BATCH_STATUSES`
     * arm) — that arm ALSO reaches `member_runs[]` for any terminal batch,
     * every tick, ahead of `reconcileKeptWorktrees` in dispatch order, so a
     * `member_runs[]` test that goes through `tick()` never observes this
     * function's own evidence check (see the discovery note on
     * `reconcileKeptWorktrees` itself). `worktree`/`member_worktree` have no
     * such interference — the `#791` tests above correctly use `tick()`.
     */
    reconcileOnly: () => reconcileKeptWorktrees(deps, now),
  };
}

/**
 * Any teardown-shaped argv — removal, pool return, or a cleanup that could
 * discard work. `\breturn\b` catches `worktree-pool ... return --path ...`
 * (review finding, #834: an earlier copy omitted it). Match it against
 * `${file} ${args}` so a bare `rm` is caught too (#855).
 */
const DESTRUCTIVE_ARGV =
  /\bremove\b|\breturn\b|\brm\b|\bclean\b|\breset\b|\bprune\b|\bgc\b|\bcheckout\b/;

type KeptWorktreeHarness = ReturnType<typeof keptWorktreeReconcileHarness>;

/** A realistic member tree (under `<repoDir>/worktrees`) so `isSafeWorktree` accepts it. */
function realMemberTree(h: KeptWorktreeHarness, issue: number): string {
  return path.join(h.store.dir, 'worktrees', `b-kept-${issue}`);
}

/** A cooperative `exec`: `git` succeeds, `rev-parse --show-toplevel` answers the harness repo root. */
function cooperativeGit(h: KeptWorktreeHarness): ExecFn {
  return (file, args, cwd) => {
    if (args.includes('--git-common-dir')) return h.store.dir;
    if (args[0] === 'symbolic-ref') return `refs/heads/${memberBranchFor('b-kept', 1, 901)}`;
    if (args[0] === 'rev-parse' && cwd === realMemberTree(h, 901)) return cwd;
    if (args.includes('-z'))
      return (
        'worktree main\0\0worktree ' +
        realMemberTree(h, 901) +
        '\0branch refs/heads/' +
        memberBranchFor('b-kept', 1, 901) +
        '\0\0'
      );
    if (file !== 'git') return null;
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return h.store.dir;
    return '';
  };
}

describe("#791: reconcileKeptWorktrees clears a done batch's kept-worktree ledger fields on definitive evidence", () => {
  it('clears `worktree`/`pool_claimed` once the path no longer exists on disk', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({ status: 'done', worktree: '/gone/worktree', pool_claimed: false });
    h.setFsExists((p) => p !== '/gone/worktree');

    h.tick();

    const b = h.batch();
    expect(b?.worktree).toBeNull();
    expect(b?.pool_claimed).toBe(false);
    const cleared = h.events().filter((e) => e.event === 'kept-worktree-cleared');
    expect(cleared).toHaveLength(1);
    expect(String(cleared[0].detail ?? '')).toContain('worktree');
  });

  it('clears `member_worktree`/`member_pool_claimed` independently of `worktree`', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({
      status: 'done',
      worktree: '/still/there',
      pool_claimed: false,
      member_worktree: '/gone/member-worktree',
      member_pool_claimed: false,
    });
    h.setFsExists((p) => p !== '/gone/member-worktree');

    h.tick();

    const b = h.batch();
    expect(b?.worktree).toBe('/still/there'); // untouched — it still exists
    expect(b?.member_worktree).toBeNull();
    expect(b?.member_pool_claimed).toBe(false);
  });

  it('clears a pool-claimed worktree once the pool itself reports it returned (warm) — never from disk state alone', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({ status: 'done', worktree: '/pool/worktree', pool_claimed: true });
    h.setFsExists(() => true); // still ON DISK — pool evidence alone must be enough
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({ worktrees: [{ path: '/pool/worktree', status: 'warm' }] });
      }
      return null;
    });

    h.tick();

    const b = h.batch();
    expect(b?.worktree).toBeNull();
    expect(b?.pool_claimed).toBe(false);
  });

  it('negative case: keeps the fields when the path exists and the pool does not show it returned', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({ status: 'done', worktree: '/pool/worktree', pool_claimed: true });
    h.setFsExists(() => true);
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({ worktrees: [{ path: '/pool/worktree', status: 'assigned' }] });
      }
      return null;
    });

    h.tick();

    const b = h.batch();
    expect(b?.worktree).toBe('/pool/worktree');
    expect(b?.pool_claimed).toBe(true);
    expect(h.events().filter((e) => e.event === 'kept-worktree-cleared')).toHaveLength(0);
  });

  it('a non-done batch is never touched, and a done batch with no kept worktree costs zero exec calls', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({ status: 'executing', worktree: '/still/executing', pool_claimed: true });
    h.tick();
    expect(h.batch()?.worktree).toBe('/still/executing');
    expect(h.execCalls).toHaveLength(0);
  });

  it('the reconcile never invokes a destructive git/worktree/pool command — only `worktree-pool status` (read-only)', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({ status: 'done', worktree: '/pool/worktree', pool_claimed: true });
    h.setExec(() => JSON.stringify({ worktrees: [] }));
    h.tick();
    for (const call of h.execCalls) {
      expect(`${call.file} ${call.args.join(' ')}`).not.toMatch(DESTRUCTIVE_ARGV);
    }
    expect(h.execCalls.some((c) => c.args.includes('status'))).toBe(true);
  });
});

// Revert-proof (manual, not re-run automatically): every test in this
// describe block was confirmed to FAIL when `reconcileKeptWorktrees`'s
// `member_runs[]` branch (`batch-dispatch.ts`) was reverted to the
// pre-#834 state, then confirmed to PASS again once restored — done during
// review (#834), not re-run automatically by this suite. The two tests
// with their own dedicated revert-proof comment below additionally prove a
// SPECIFIC regression each (the lost-update race, and the widened
// destructive-command denylist).
describe("#834: reconcileKeptWorktrees clears a done batch's live member_runs[] entries on definitive evidence", () => {
  // Every test below calls `h.reconcileOnly()` (not `h.tick()`) — a full
  // tick also runs `runBatchTick`'s terminal-batch safety net, which reaches
  // `member_runs[]` for ANY terminal batch (see the discovery note on
  // `reconcileKeptWorktrees`) and would beat this function to the punch
  // every time on a NON-kept batch, so a test going through `tick()` could
  // never observe THIS function's own evidence-based clearing there. The one
  // exception is the final test in this block, which deliberately goes
  // through `tick()` to document that real end-to-end interaction.

  it('sets torn_down=true once the run worktree path no longer exists on disk', () => {
    const h = keptWorktreeReconcileHarness();
    const run = memberRun({ worktree: '/gone/member-run' });
    h.patch({ status: 'done', member_runs: [run] });
    h.setFsExists((p) => p !== '/gone/member-run');

    h.reconcileOnly();

    const runs = h.batch()?.member_runs ?? [];
    expect(runs).toHaveLength(1);
    expect(runs[0].torn_down).toBe(true);
    expect(runs[0].worktree).toBe('/gone/member-run'); // path itself is never nulled — no nullable field to clear it to
    const cleared = h.events().filter((e) => e.event === 'kept-worktree-cleared');
    expect(cleared).toHaveLength(1);
    expect(String(cleared[0].detail ?? '')).toContain('member_runs');
  });

  it('sets torn_down=true once the pool reports a pool-claimed run worktree returned (warm) — never from disk state alone', () => {
    const h = keptWorktreeReconcileHarness();
    const run = memberRun({ worktree: '/pool/member-run', pool_claimed: true });
    h.patch({ status: 'done', member_runs: [run] });
    h.setFsExists(() => true); // still ON DISK — pool evidence alone must be enough
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({ worktrees: [{ path: '/pool/member-run', status: 'warm' }] });
      }
      return null;
    });

    h.reconcileOnly();

    expect(h.batch()?.member_runs?.[0].torn_down).toBe(true);
  });

  it('negative case: leaves torn_down=false when the path exists and the pool does not show it returned', () => {
    const h = keptWorktreeReconcileHarness();
    const run = memberRun({ worktree: '/pool/member-run', pool_claimed: true });
    h.patch({ status: 'done', member_runs: [run] });
    h.setFsExists(() => true);
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({ worktrees: [{ path: '/pool/member-run', status: 'assigned' }] });
      }
      return null;
    });

    h.reconcileOnly();

    expect(h.batch()?.member_runs?.[0].torn_down).toBe(false);
    expect(h.events().filter((e) => e.event === 'kept-worktree-cleared')).toHaveLength(0);
  });

  it('an already torn_down=true entry is left alone and costs no evidence check', () => {
    const h = keptWorktreeReconcileHarness();
    const run = memberRun({ worktree: '/already/gone', torn_down: true });
    h.patch({ status: 'done', member_runs: [run] });
    let fsCalls = 0;
    h.setFsExists((p) => {
      fsCalls++;
      return p !== '/already/gone';
    });

    h.reconcileOnly();

    expect(h.batch()?.member_runs?.[0].torn_down).toBe(true);
    expect(fsCalls).toBe(0);
    expect(h.events().filter((e) => e.event === 'kept-worktree-cleared')).toHaveLength(0);
  });

  it('multiple live member_runs[] entries are evaluated independently — only the gone one clears', () => {
    const h = keptWorktreeReconcileHarness();
    const gone = memberRun({ issue: 901, worktree: '/gone/one' });
    const stillThere = memberRun({ issue: 902, index: 2, worktree: '/still/there' });
    h.patch({ status: 'done', member_runs: [gone, stillThere] });
    h.setFsExists((p) => p !== '/gone/one');

    h.reconcileOnly();

    const runs = h.batch()?.member_runs ?? [];
    expect(runs.find((r) => r.issue === 901)?.torn_down).toBe(true);
    expect(runs.find((r) => r.issue === 902)?.torn_down).toBe(false);
  });

  it("a concurrent write to a SIBLING member_runs[] entry, landing between this function's own outer snapshot and its lock, survives (review finding: the clearing pass must re-read member_runs fresh under the lock, not write back a stale full-array snapshot)", () => {
    const h = keptWorktreeReconcileHarness();
    const gone = memberRun({ issue: 901, worktree: '/gone/one', status: 'landed' });
    const sibling = memberRun({ issue: 902, index: 2, worktree: '/still/there', status: 'landed' });
    h.patch({ status: 'done', member_runs: [gone, sibling] });
    h.setFsExists((p) => p !== '/gone/one');

    // Simulate a concurrent writer (another tick, `sched attach-pr`, a
    // different member's own `markTornDown`) mutating the SIBLING entry
    // (902) in the window between this function's own outer, unlocked
    // `deps.store.load()` and the `withLock` call it later makes for this
    // batch. `store.load` is overridden only for the FIRST call (the
    // function's own outer snapshot) — the write below goes through the
    // REAL `store.withLock`, whose internal fresh read is untouched by this
    // override, so the reconcile's own `withLock` callback sees it exactly
    // as a second concurrent process would.
    let loadCalls = 0;
    const originalLoad = h.store.load.bind(h.store);
    h.store.load = () => {
      loadCalls++;
      if (loadCalls !== 1) return originalLoad();
      const snapshot = originalLoad();
      h.store.withLock((s) => ({
        state: {
          ...s,
          batches: s.batches.map((b) =>
            b.id === 'b-kept'
              ? {
                  ...b,
                  member_runs: b.member_runs.map((r) =>
                    r.issue === 902 ? { ...r, status: 'evicted' as const } : r
                  ),
                }
              : b
          ),
        },
        result: undefined,
      }));
      return snapshot; // the STALE, pre-write snapshot — what this function's own outer read actually captured
    };

    h.reconcileOnly();

    const runs = h.batch()?.member_runs ?? [];
    // The target entry (901) still clears correctly...
    expect(runs.find((r) => r.issue === 901)?.torn_down).toBe(true);
    // ...and the concurrent writer's change to the SIBLING (902) survived —
    // the pre-fix code would have overwritten it back to 'landed', since it
    // wrote `updatedRuns` built from the stale outer snapshot wholesale.
    expect(runs.find((r) => r.issue === 902)?.status).toBe('evicted');

    // Revert-proof (manual, not re-run automatically): temporarily
    // reverting the `updatedRuns` computation above to read from the outer
    // `batch.member_runs` snapshot instead of the freshly-reloaded
    // `b.member_runs` (i.e. re-introducing the lost-update this test
    // exists to catch) makes the last assertion fail — confirmed during
    // review (#834), then reverted.
  });

  it('a non-done batch with a live member_runs[] entry is never touched', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({
      status: 'executing',
      member_runs: [memberRun({ worktree: '/still/executing-run' })],
    });
    h.reconcileOnly();
    expect(h.batch()?.member_runs?.[0].torn_down).toBe(false);
    expect(h.execCalls).toHaveLength(0);
  });

  it('the reconcile never invokes a destructive git/worktree/pool command over a sweep including worktree, member_worktree, and member_runs[] candidates together', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({
      status: 'done',
      worktree: '/pool/worktree',
      pool_claimed: true,
      member_worktree: '/pool/member-worktree',
      member_pool_claimed: true,
      member_runs: [memberRun({ worktree: '/pool/member-run', pool_claimed: true })],
    });
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({
          worktrees: [
            { path: '/pool/worktree', status: 'warm' },
            { path: '/pool/member-worktree', status: 'warm' },
            { path: '/pool/member-run', status: 'warm' },
          ],
        });
      }
      return null;
    });

    h.reconcileOnly();

    expect(h.batch()?.worktree).toBeNull();
    expect(h.batch()?.member_worktree).toBeNull();
    expect(h.batch()?.member_runs?.[0].torn_down).toBe(true);

    // `DESTRUCTIVE_ARGV` includes `\breturn\b` — the exact command a
    // pool-claimed candidate (all three here are) could trigger if this
    // function ever regressed into actually running a teardown instead of
    // reading evidence for it (review finding #834).
    for (const call of h.execCalls) {
      expect(`${call.file} ${call.args.join(' ')}`).not.toMatch(DESTRUCTIVE_ARGV);
    }
    // Only ONE pool-status query for the whole call, across all three candidate kinds.
    expect(h.execCalls.filter((c) => c.args.includes('status'))).toHaveLength(1);

    // Revert-proof (manual, not re-run automatically, same discipline as
    // the #791 sweep test in status.test.ts): temporarily adding
    // `deps.exec(POOL_BIN, [...POOL_ARGS_PREFIX, 'return', '--path',
    // run.worktree], deps.repoDir)` inside `reconcileKeptWorktrees`'s
    // member_runs branch (right after `goneOrReturned` returns true) makes
    // THIS test fail — confirmed during review (#834), then reverted.
  });

  it("documents the real interaction: a full tick tears a NON-kept done batch's live member_runs[] down via the terminal-batch safety net BEFORE reconcileKeptWorktrees gets a chance — a REAL, verified teardown (#855 keeps a kept batch's runs; see the #855 block below)", () => {
    // Unlike every test above, this one goes through `h.tick()` (full
    // `runBatchTick`) on purpose — it is the scenario an operator's running
    // scheduler daemon actually produces. The worktree path is a REALISTIC
    // one (under `store.dir/worktrees`, the "repo root" `repoDir: store.dir`
    // this harness's deps use) so `runTeardown`'s `isSafeWorktree` check
    // accepts it, matching production shape rather than a rejected path.
    const h = keptWorktreeReconcileHarness();
    const realPath = realMemberTree(h, 901);
    h.patch({
      status: 'done',
      member_runs: [
        memberRun({
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: realPath,
          pool_claimed: false,
        }),
      ],
    });
    // A cooperative mock — `git` succeeds (branch delete/push included),
    // and `fsExists` reports the tree already gone post-remove — so the
    // real teardown this test is documenting completes cleanly
    // (`member-worktree-torn-down`) rather than merely failing loudly,
    // which would also prove the point but less legibly. No real directory
    // is created — nothing here is actually removed from disk.
    h.setExec(cooperativeGit(h));
    h.setFsExists(() => false);

    h.tick();

    // Torn down by the terminal-batch safety net's `teardownParallelRuns`
    // (recorded only because the teardown verifiably landed, #855), not by
    // `reconcileKeptWorktrees` (zero `kept-worktree-cleared` events for it).
    expect(h.batch()?.member_runs?.[0].torn_down).toBe(true);
    expect(h.events().filter((e) => e.event === 'kept-worktree-cleared')).toHaveLength(0);
    expect(h.events().some((e) => e.event === 'member-worktree-torn-down')).toBe(true);
  });
});

/**
 * #855: the terminal-batch safety net (`runBatchTick`'s
 * `TERMINAL_BATCH_STATUSES` arm → `teardownParallelRuns`) respects the
 * persisted keep decision and records `torn_down` only after a teardown that
 * verifiably landed. Every test here goes through the full `h.tick()` — the
 * safety net IS the code under test — with a recording `exec` double.
 *
 * Revert-proofs (manual, recorded in the PR for #855, not re-run by this
 * suite): each test was confirmed to FAIL with the pre-#855 behavior
 * re-injected into `teardownParallelRuns`, then to PASS once restored.
 */
describe("#855: the terminal-batch safety net keeps a kept batch's member_runs[] and never marks a failed teardown torn down", () => {
  function historicalTree(h: KeptWorktreeHarness) {
    const tree = realMemberTree(h, 901);
    fs.mkdirSync(tree, { recursive: true });
    return tree;
  }
  it.each([
    'wrong-branch',
    'unavailable',
    'pool-mismatch',
    'wrong-repo',
    'cold-reassigned',
    'late-claim',
    'pool-unavailable',
    'pool-wrong-branch',
    'pool-ok',
    'competing-cold',
    'competing-pool',
  ])('#1256 historical cleanup %s', (scenario) => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    const branch = memberBranchFor('b-kept', 1, 901);
    const pool = scenario.includes('pool');
    h.patch({
      status: 'dissolved',
      member_runs: [memberRun({ issue: 901, branch, worktree: tree, pool_claimed: pool })],
    });
    if (scenario === 'cold-reassigned') {
      fs.writeFileSync(
        path.join(path.dirname(tree), '.pool-state.json'),
        JSON.stringify({
          schema_version: '1.0.0',
          config: { target_spares: 1, max_pool_size: 2, stale_after_hours: 12 },
          worktrees: [
            { path: path.basename(tree), status: 'assigned', assigned_branch: 'batch/fresh' },
          ],
        })
      );
    }
    if (scenario.startsWith('competing')) {
      const alias = `${tree}-alias`;
      fs.symlinkSync(tree, alias);
      h.store.withLock((state) => {
        const now = new Date();
        const a = assignToIdleSlot(
          enqueueEntries(
            state,
            [{ issue: 901, mode: 'slot', batch: 'fresh', more_members_expected: true }],
            now
          ),
          'batch:fresh#901',
          'implement',
          now
        );
        const running = transitionSlot(a.state, a.slotId, 'running', { pid: 99999999 }, now);
        return {
          state: {
            ...running,
            batches: running.batches.map((b) => (b.id === 'fresh' ? { ...b, worktree: alias } : b)),
          },
          result: null,
        };
      });
    }
    h.setExec((file, args, cwd) => {
      if (scenario === 'wrong-repo' && args.includes('--git-common-dir') && cwd === tree)
        return tree;
      if (scenario === 'late-claim' && args[0] === 'symbolic-ref') {
        h.store.withLock((state) => ({
          state: {
            ...state,
            batches: [
              ...state.batches,
              { ...createBatch('other', [903], new Date()), worktree: tree },
            ],
          },
          result: null,
        }));
      }
      if (file === 'npx' && args.includes('status'))
        return JSON.stringify({
          pool_dir: path.dirname(tree),
          worktrees: [
            {
              path: path.basename(tree),
              status: 'assigned',
              id: 'pool-1',
              assigned_to_issue: 901,
              assigned_branch: scenario === 'pool-mismatch' ? 'batch/fresh' : branch,
            },
          ],
        });
      if (file === 'npx' && args.includes('return-assigned'))
        return JSON.stringify({ verification: { entry_status: 'warm' } });
      if (args.includes('-z') && scenario.endsWith('unavailable')) return null;
      if (args.includes('-z') && scenario.endsWith('wrong-branch'))
        return `worktree main\0\0worktree ${tree}\0branch refs/heads/other\0\0`;
      return cooperativeGit(h)(file, args, cwd);
    });
    h.tick();
    const run = h.batch()?.member_runs[0];
    const destructive = h.execCalls.filter(
      (c) => DESTRUCTIVE_ARGV.test([c.file, ...c.args].join(' ')) || c.args[0] === 'branch'
    );
    if (scenario === 'pool-ok') {
      expect(run?.torn_down).toBe(true);
      expect(destructive[0]?.args.join(' ')).toContain(
        `return-assigned --issue 901 --branch ${branch} --id pool-1`
      );
    } else {
      expect(destructive).toEqual([]);
      expect(run?.torn_down).toBe(false);
      expect(run?.teardown_failed_at).toBeTruthy();
      expect(h.events().find((e) => e.event === 'teardown-failed')).toMatchObject({
        worktree: tree,
        issue: 901,
      });
    }
  });

  it.each([
    'missing-status',
    'recycled',
    'still-listed',
  ])('#1256 verifies absent former pool target %s', (scenario) => {
    const h = keptWorktreeReconcileHarness();
    const tree = realMemberTree(h, 901);
    h.patch({
      status: 'dissolved',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          pool_claimed: true,
        }),
      ],
    });
    h.setFsExists(() => false);
    h.setExec((file, args) => {
      if (file === 'npx' && args.includes('status'))
        return scenario === 'missing-status'
          ? null
          : JSON.stringify({
              pool_dir: path.dirname(tree),
              total: 1,
              worktrees: [
                { path: 'spare', status: 'warm', assigned_branch: null, assigned_to_issue: null },
              ],
            });
      if (args.includes('list'))
        return scenario === 'still-listed' ? `worktree ${tree}` : 'worktree main';
      return null;
    });
    h.tick();
    expect(h.batch()?.member_runs[0].torn_down).toBe(scenario === 'recycled');
    expect(
      h.execCalls.some(
        (c) => DESTRUCTIVE_ARGV.test([c.file, ...c.args].join(' ')) || c.args[0] === 'branch'
      )
    ).toBe(false);
  });

  it('#1256 a refused record leaves another verified cleanup eligible', () => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    const gone = realMemberTree(h, 902);
    h.patch({
      status: 'dissolved',
      member_runs: [
        memberRun({ issue: 901, branch: 'wrong', worktree: tree }),
        memberRun({
          issue: 902,
          index: 2,
          branch: memberBranchFor('b-kept', 2, 902),
          worktree: gone,
        }),
      ],
    });
    h.setFsExists((p) => p !== gone);
    h.setExec(cooperativeGit(h));
    h.tick();
    expect(h.batch()?.member_runs.map((r) => r.torn_down)).toEqual([false, true]);
    expect(
      h.execCalls.some(
        (c) => DESTRUCTIVE_ARGV.test([c.file, ...c.args].join(' ')) || c.args[0] === 'branch'
      )
    ).toBe(false);
  });

  it.each([
    'success',
    'failed',
    'kept',
  ] as const)('#1245 historical cleanup %s never retargets a fresh entry or its slot', (outcome) => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    h.patch({
      status: 'dissolved',
      worktree_kept: outcome === 'kept',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          status: 'running',
        }),
      ],
    });
    h.store.withLock((state) => {
      const assigned = assignToIdleSlot(
        enqueueEntries(
          state,
          [{ issue: 901, mode: 'slot', batch: 'fresh', more_members_expected: true }],
          new Date()
        ),
        'batch:fresh#901',
        'implement',
        new Date()
      );
      return {
        state: transitionSlot(
          assigned.state,
          assigned.slotId,
          'running',
          { pid: 99999999 },
          new Date()
        ),
        result: null,
      };
    });
    const before = h.store.load();
    let removed = false;
    h.setExec((file, args, cwd) => {
      if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
        if (outcome === 'failed') return null;
        removed = true;
      }
      return cooperativeGit(h)(file, args, cwd);
    });
    h.setFsExists(() => !removed);
    h.tick();
    const after = h.store.load();
    expect(after.entries).toEqual(before.entries);
    expect(after.slots).toEqual(before.slots);
    expect(h.killCalls).toEqual([]);
    expect(after.batches[0].member_runs[0].torn_down).toBe(outcome === 'success');
    if (outcome === 'failed')
      expect(after.batches[0].member_runs[0].teardown_failed_at).not.toBeNull();
    if (outcome === 'kept')
      expect(
        h.execCalls.some((call) => DESTRUCTIVE_ARGV.test(`${call.file} ${call.args.join(' ')}`))
      ).toBe(false);
    else
      expect(
        h.execCalls.some(
          (call) =>
            call.args[0] === 'worktree' && call.args[1] === 'remove' && call.args.includes(tree)
        )
      ).toBe(true);
  });

  it('AC1: a kept (members-closed) done batch — no destructive command runs on any tick and torn_down stays false', () => {
    const h = keptWorktreeReconcileHarness();
    h.patch({
      status: 'done',
      worktree_kept: true,
      member_runs: [
        memberRun({ issue: 901, worktree: realMemberTree(h, 901), pool_claimed: false }),
        memberRun({
          issue: 902,
          index: 2,
          branch: 'feature/902-x',
          worktree: realMemberTree(h, 902),
          pool_claimed: true,
          status: 'evicted',
        }),
      ],
    });
    // Everything WOULD succeed if attempted — so only the keep decision can
    // stop the teardown, not a failure.
    h.setExec(cooperativeGit(h));
    h.setFsExists(() => true);

    h.tick();
    h.tick();

    for (const call of h.execCalls) {
      expect(`${call.file} ${call.args.join(' ')}`).not.toMatch(DESTRUCTIVE_ARGV);
    }
    const runs = h.batch()?.member_runs ?? [];
    expect(runs.map((r) => r.torn_down)).toEqual([false, false]);
    expect(runs.map((r) => r.teardown_failed_at)).toEqual([null, null]);
    expect(
      h
        .events()
        .filter((e) => e.event === 'member-worktree-torn-down' || e.event === 'teardown-failed')
    ).toHaveLength(0);
  });

  it('AC2: a failed teardown leaves torn_down=false, records teardown_failed_at, and journals exactly once across ticks (never re-attempted)', () => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    h.patch({
      status: 'stopped',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          pool_claimed: false,
        }),
      ],
    });
    // `git worktree remove` fails and the tree is still on disk afterwards.
    h.setExec((file, args, cwd) => {
      if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') return null;
      return cooperativeGit(h)(file, args, cwd);
    });
    h.setFsExists(() => true);

    h.tick();
    h.tick();
    h.tick();

    const run = h.batch()?.member_runs?.[0];
    expect(run?.torn_down).toBe(false);
    expect(run?.teardown_failed_at).not.toBeNull();
    const failed = h.events().filter((e) => e.event === 'teardown-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].cleanup).toBe('failed-worktree-remove');
    expect(failed[0].worktree).toBe(tree);
    // One attempt only: the leftover may be in an operator's hands by the next tick.
    expect(
      h.execCalls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'remove')
    ).toHaveLength(1);
  });

  it('AC2 (pool): a pool return the pool does not confirm leaves torn_down=false', () => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    h.patch({
      status: 'dissolved',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          pool_claimed: true,
          status: 'evicted',
        }),
      ],
    });
    h.setExec((file, args, cwd) => {
      if (file === 'npx' && args.includes('status')) {
        return JSON.stringify({
          worktrees: [
            {
              path: tree,
              status: 'assigned',
              id: 'pool-1',
              assigned_to_issue: 901,
              assigned_branch: memberBranchFor('b-kept', 1, 901),
            },
          ],
        });
      }
      if (file === 'npx' && args.includes('return-assigned')) return null; // non-zero exit
      return cooperativeGit(h)(file, args, cwd);
    });
    h.setFsExists(() => true);

    h.tick();

    const run = h.batch()?.member_runs?.[0];
    expect(run?.torn_down).toBe(false);
    expect(run?.teardown_failed_at).not.toBeNull();
    expect(h.events().filter((e) => e.event === 'teardown-failed')).toHaveLength(1);
  });

  it('AC3: a normal non-kept terminal batch tears down exactly as before — worktree removed, torn_down=true', () => {
    const h = keptWorktreeReconcileHarness();
    const tree = historicalTree(h);
    h.patch({
      status: 'stopped',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          pool_claimed: false,
          status: 'running',
        }),
      ],
    });
    // On disk before the remove, gone after it.
    let removed = false;
    h.setExec((file, args, cwd) => {
      if (file === 'git' && args[0] === 'worktree' && args[1] === 'remove') removed = true;
      return cooperativeGit(h)(file, args, cwd);
    });
    h.setFsExists(() => !removed);

    h.tick();

    expect(
      h.execCalls.some(
        (c) => c.file === 'git' && c.args.join(' ') === `worktree remove --force -- ${tree}`
      )
    ).toBe(true);
    const run = h.batch()?.member_runs?.[0];
    expect(run?.torn_down).toBe(true);
    expect(run?.status).toBe('evicted');
    expect(run?.teardown_failed_at).toBeNull();
    expect(h.events().filter((e) => e.event === 'member-worktree-torn-down')).toHaveLength(1);
    expect(h.events().filter((e) => e.event === 'teardown-failed')).toHaveLength(0);
  });

  it("a stopped batch's failed-teardown run is cleared by reconcileKeptWorktrees once the operator removed the tree — never by a second teardown", () => {
    const h = keptWorktreeReconcileHarness();
    const tree = realMemberTree(h, 901);
    h.patch({
      status: 'stopped',
      member_runs: [
        memberRun({
          issue: 901,
          branch: memberBranchFor('b-kept', 1, 901),
          worktree: tree,
          teardown_failed_at: '2026-09-24T11:00:00.000Z',
        }),
      ],
    });
    h.setExec(cooperativeGit(h));

    h.setFsExists(() => true); // still there: nothing to clear, nothing attempted
    h.tick();
    expect(h.batch()?.member_runs?.[0].torn_down).toBe(false);

    h.setFsExists(() => false); // the operator removed it
    h.tick();

    expect(h.batch()?.member_runs?.[0].torn_down).toBe(true);
    for (const call of h.execCalls) {
      expect(`${call.file} ${call.args.join(' ')}`).not.toMatch(DESTRUCTIVE_ARGV);
    }
    const cleared = h.events().filter((e) => e.event === 'kept-worktree-cleared');
    expect(cleared).toHaveLength(1);
    expect(String(cleared[0].detail ?? '')).toContain('member_runs[901]');
  });

  it('a failed teardown journal line names the member, the tree, and that it is left for the operator', () => {
    const h = keptWorktreeReconcileHarness();
    const tree = realMemberTree(h, 902);
    h.patch({
      status: 'dissolved',
      member_runs: [memberRun({ issue: 902, index: 2, branch: 'feature/902-x', worktree: tree })],
    });
    h.setExec((file, args) =>
      file === 'git' && args[0] === 'worktree' && args[1] === 'remove'
        ? null
        : cooperativeGit(h)(file, args, h.store.dir)
    );
    h.setFsExists(() => true);

    h.tick();

    const [failed] = h.events().filter((e) => e.event === 'teardown-failed');
    expect(failed.issue).toBe(902);
    expect(failed.worktree).toBe(tree);
    expect(String(failed.detail)).toContain('NOT retried');
  });
});

/** #832: every `Members:` list a tail dispatch for `anchor` was given, in dispatch order. */
function tailMemberLists(h: BatchHarness, anchor: number): string[] {
  const file = path.join(h.truthDir, `${anchor}.tail-members`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0);
}

/** #832: tick until the batch leaves its current live phase or `maxTicks` passes, waiting out each live agent. */
async function tickThroughAgents(
  h: BatchHarness,
  batchId: string,
  maxTicks: number
): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const pid = batchSlotPid(h, batchId);
    if (pid !== undefined) expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();
  }
}

/**
 * #822: tick (waiting out every live agent — the batch's own slot and each
 * parallel member's) until `done(batch)` holds, failing with the last status
 * after `maxTicks` — an exact end state instead of a fixed tick count.
 */
async function tickUntil(
  h: BatchHarness,
  batchId: string,
  done: (b: NonNullable<ReturnType<typeof findBatch>>) => boolean,
  maxTicks = 20,
  options: { allowLiveMemberProcesses?: boolean } = {}
): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const b = findBatch(h.state(), batchId);
    if (b && done(b)) return;
    if (!options.allowLiveMemberProcesses) {
      expect(await waitAllDead(h, memberPids(h, batchId))).toBe(true);
      const pid = batchSlotPid(h, batchId);
      if (pid !== undefined) expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    }
    h.tick();
  }
  const last = findBatch(h.state(), batchId);
  if (!last || !done(last)) {
    throw new Error(
      `tickUntil: ${batchId} still ${last?.status ?? 'gone'} after ${maxTicks} ticks`
    );
  }
}

describe('#832: the batch tail runs over landed members only, and a tail verdict is never respawned', () => {
  it('AC1/AC4: a member stopped mid-run (after its hand-back) is excluded — integrate is dispatched with only the landed members', async () => {
    // b-20260924-04: #4408 handed back, the operator stopped it, and the tail
    // was dispatched with members 4216,4408 anyway — no #4408 boundary
    // commit, so the tail refused `members-mismatch` and was respawned.
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--evict-members=822'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 821, mode: 'slot', batch: 'b-832-stop', anchor: 820, tier: 'mid' },
      { issue: 822, mode: 'slot', batch: 'b-832-stop', tier: 'mid' },
      { issue: 823, mode: 'slot', batch: 'b-832-stop', tier: 'mid' },
    ]);

    h.tick(); // batch-setup + member 1 (821)
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-stop') as number)).toBe(true);
    h.tick(); // 821 validated → member 2 (822, hands back)
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-stop') as number)).toBe(true);
    h.tick(); // 822 parked handed-back → member 3 (823)
    expect(h.state().entries.find((e) => e.issue === 822)?.status).toBe('handed-back');

    // The operator's cleanup: stop the handed-back member while the batch is
    // live. A PARKED member may be stopped on its own (AC4)…
    h.store.withLock((state) => ({ state: stopIssue(state, 822).state, result: undefined }));
    expect(h.state().entries.find((e) => e.issue === 822)?.status).toBe('stopped');
    // …but a member still IN the batch (validated and landed) may not.
    expect(() => stopIssue(h.state(), 821)).toThrow(/active member of batch b-832-stop/);

    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-stop') as number)).toBe(true);
    h.tick(); // 823 validated → validate → reviewing → tail dispatched
    const batch = findBatch(h.state(), 'b-832-stop');
    expect(batch?.status).toBe('reviewing');
    expect(batch?.members).toEqual([821, 822, 823]); // the ledger still records who joined…
    expect(batch?.ranges.map((r) => r.issue)).toEqual([821, 823]); // …and what landed

    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-stop') as number)).toBe(true);
    // The tail was told ONLY the landed members.
    expect(tailMemberLists(h, 820)).toEqual(['821,823']);
    h.tick(); // tail: batch-review done + park
    expect(findBatch(h.state(), 'b-832-stop')?.status).toBe('awaiting-merge');
    expect(h.deps.journal.read().some((e) => e.event === 'batch-blocked')).toBe(false);
  }, 60_000);

  it('AC2: a tail posting `batch-review status=blocked` blocks the batch ONCE with its reason, and is never respawned', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-blocked=members-mismatch'],
      { maxSlots: 1 }
    );
    h.enqueue([{ issue: 831, mode: 'slot', batch: 'b-832-blocked', anchor: 830, tier: 'mid' }]);

    h.tick(); // setup + member
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-blocked') as number)).toBe(true);
    h.tick(); // validated → reviewing → tail (posts blocked)

    await tickThroughAgents(h, 'b-832-blocked', 5);

    const batch = findBatch(h.state(), 'b-832-blocked');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('tail-blocked:members-mismatch');
    const events = h.deps.journal.read();
    expect(events.filter((e) => e.event === 'batch-blocked')).toHaveLength(1);
    expect(
      events.filter((e) => e.event === 'unit-failed' && e.reason === 'tail-agent-exited-unverified')
    ).toHaveLength(0);
    // One tail dispatch — no respawn — and its slot is released.
    expect(tailMemberLists(h, 830)).toEqual(['831']);
    expect(h.state().slots.some((s) => s.unit === 'batch:b-832-blocked')).toBe(false);
    // The agent's own blocked milestone is the anchor's record; the engine
    // did not post a second one over it.
    const anchor = JSON.parse(fs.readFileSync(path.join(h.truthDir, '830.json'), 'utf8'));
    expect(anchor).toMatchObject({ phase: 'batch-review', status: 'blocked' });
    expect(anchor.keys.reason).toBe('members-mismatch');
    // `sched status` names the evidence and the ways out.
    const row = buildStatusReport(h.state(), h.config, 'proj').blocked.find(
      (b) => b.status === 'batch-blocked'
    );
    expect(row?.reason).toMatch(
      /^tail-blocked:members-mismatch; read the blocked milestone on anchor #830; landed member\(s\) #831 are on batch\/b-832-blocked-/
    );
    expect(row?.reason).toMatch(/sched abandon --batch b-832-blocked/);
  }, 60_000);

  it('AC3: a tail that keeps exiting unverified is respawned at most MAX_BATCH_AGENT_RESPAWNS times, then the batch blocks respawn-cap:tail', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-die=1'], {
      maxSlots: 1,
    });
    h.enqueue([{ issue: 841, mode: 'slot', batch: 'b-832-cap', anchor: 840, tier: 'mid' }]);

    h.tick(); // setup + member
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-cap') as number)).toBe(true);
    h.tick(); // validated → reviewing → tail #1

    await tickThroughAgents(h, 'b-832-cap', 12);

    const batch = findBatch(h.state(), 'b-832-cap');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('respawn-cap:tail');
    expect(batch?.agent_exits).toBeNull(); // the block ends the counted stretch
    // First dispatch + MAX_BATCH_AGENT_RESPAWNS respawns, then nothing more.
    expect(tailMemberLists(h, 840)).toHaveLength(MAX_BATCH_AGENT_RESPAWNS + 1);
    const events = h.deps.journal.read();
    const exits = events.filter(
      (e) => e.event === 'unit-failed' && e.reason === 'tail-agent-exited-unverified'
    );
    expect(exits.map((e) => String(e.detail).split(' (log')[0])).toEqual([
      'unverified exit 1/3',
      'unverified exit 2/3',
      'unverified exit 3/3',
    ]);
    expect(events.filter((e) => e.event === 'batch-blocked')).toHaveLength(1);
  }, 60_000);

  it('#976: a stray excluded gate log permits a tail respawn', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-die=1'], {
      maxSlots: 1,
    });
    const id = 'b-976-log';
    h.enqueue([{ issue: 841, mode: 'slot', batch: id, anchor: 840, tier: 'mid' }]);
    h.tick();
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);
    h.tick();
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);
    const tree = findBatch(h.state(), id)?.worktree as string;
    fs.writeFileSync(path.join(tree, 'gate-token.log'), 'diagnostic');
    expect(gitAt(['status', '--porcelain'], tree)).toContain('?? gate-token.log');
    await tickThroughAgents(h, id, 12);
    expect(tailMemberLists(h, 840)).toHaveLength(MAX_BATCH_AGENT_RESPAWNS + 1);
    expect(h.deps.journal.read().some((e) => e.event === 'tail-respawn-refused')).toBe(false);
  }, 60000);

  it('#945/#940: a tail that dies leaving uncommitted work is NOT respawned onto it — the work is preserved on a local rescue ref and the batch blocks tail-dirty-worktree', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-leave-dirty=1'],
      { maxSlots: 1 }
    );
    h.enqueue([{ issue: 871, mode: 'slot', batch: 'b-945-dirty', anchor: 870, tier: 'mid' }]);
    h.tick(); // setup + member
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-945-dirty') as number)).toBe(true);
    h.tick(); // validated → reviewing → tail #1 (leaves dirty work, dies)

    await tickThroughAgents(h, 'b-945-dirty', 8);

    const batch = findBatch(h.state(), 'b-945-dirty');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('tail-dirty-worktree');
    expect(tailMemberLists(h, 870)).toHaveLength(1); // never respawned onto the dirty tree
    // the agent's work is still in the worktree, untouched
    const worktree = batch?.worktree as string;
    expect(fs.readFileSync(path.join(worktree, 'gated-fix.txt'), 'utf8')).toContain('gated');
    // …and preserved on a LOCAL rescue ref (the dirty work is an untracked file: never pushed)
    const events = h.deps.journal.read();
    const preserved = events.find((e) => e.event === 'work-preserved' && e.branch);
    expect(preserved?.branch).toMatch(/^refs\/sched-rescue\/batch-b-945-dirty-\d{8}T\d{6}Z$/);
    const ref = preserved?.branch as string;
    expect(gitAt(['show', `${ref}:gated-fix.txt`], repo)).toContain('gated but uncommitted');
    expect(gitAt(['ls-remote', 'origin', ref], repo)).not.toContain(ref);
    expect(preserved?.detail).toMatch(/local only/);
    expect(
      events.some((e) => e.event === 'tail-respawn-refused' && e.reason === 'tail-dirty-worktree')
    ).toBe(true);
    // the operator's status names the evidence and the way out
    const row = buildStatusReport(h.state(), h.config, 'proj').blocked.find(
      (b) => b.status === 'batch-blocked'
    );
    expect(row?.reason).toMatch(
      /^tail-dirty-worktree; the batch worktree .*`refs\/sched-rescue\/batch-b-945-dirty-\*`/
    );
    expect(row?.reason).toMatch(/sched resume --batch b-945-dirty/);
  }, 60_000);

  it('#945: a tail that dies leaving only an UNPUSHED commit is respawned, told to resume from the preserved rescue ref (never the last pushed head)', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-leave-unpushed=1'],
      { maxSlots: 1 }
    );
    h.enqueue([{ issue: 881, mode: 'slot', batch: 'b-945-unpushed', anchor: 880, tier: 'mid' }]);
    h.tick();
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-945-unpushed') as number)).toBe(
      true
    );
    h.tick(); // tail #1 commits locally and dies

    await tickThroughAgents(h, 'b-945-unpushed', 8);

    const batch = findBatch(h.state(), 'b-945-unpushed');
    expect(batch?.status).toBe('awaiting-merge');
    expect(tailMemberLists(h, 880)).toHaveLength(2);
    const told = fs
      .readFileSync(path.join(h.truthDir, '880.tail-preserved'), 'utf8')
      .split('\n')
      .filter(Boolean);
    expect(told).toEqual(['false', 'true']); // only the respawn is told about preserved work
    const preserved = h.deps.journal.read().find((e) => e.event === 'work-preserved');
    expect(preserved?.branch).toMatch(/^refs\/sched-rescue\/batch-b-945-unpushed-/);
    expect(gitAt(['show', `${preserved?.branch}:local-fix.txt`], repo)).toContain('committed');
  }, 60_000);

  it("#945 H3: the engine's own legacy gate rows (no git fields) never block a tail that only left an unpushed commit", async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--tail-leave-unpushed=1'],
      { maxSlots: 1 }
    );
    h.enqueue([{ issue: 891, mode: 'slot', batch: 'b-945-legacy-row', anchor: 890, tier: 'mid' }]);
    h.tick();
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-945-legacy-row') as number)).toBe(
      true
    );
    const worktree = findBatch(h.state(), 'b-945-legacy-row')?.worktree as string;
    // what production wrote before #941: a passing gate row for this worktree, no git fields
    fs.mkdirSync(path.join(h.homeDir, '.dossier'), { recursive: true });
    fs.writeFileSync(
      path.join(h.homeDir, '.dossier', 'caps.jsonl'),
      `${JSON.stringify({
        timestamp: new Date(Date.now() + 60_000).toISOString(),
        capability: 'gate.batch',
        outcome: 'ok',
        cwd: worktree,
      })}\n`
    );
    h.tick();

    await tickThroughAgents(h, 'b-945-legacy-row', 8);

    const batch = findBatch(h.state(), 'b-945-legacy-row');
    expect(batch?.status).toBe('awaiting-merge');
    expect(batch?.blocked_reason ?? null).toBeNull();
    expect(tailMemberLists(h, 890)).toHaveLength(2);
  }, 60_000);

  it('AC3 (report phase): a report agent that keeps exiting unverified is capped too — the MERGED batch closes without its report instead of looping', async () => {
    const repo = scratchRepo();
    const h = batchHarness(repo, ['--mode=batch', '--report-die=1'], { maxSlots: 1 });
    h.enqueue([{ issue: 861, mode: 'slot', batch: 'b-832-report', anchor: 860, tier: 'mid' }]);

    h.tick(); // setup + member
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-report') as number)).toBe(true);
    h.tick(); // validated → reviewing → tail
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, 'b-832-report') as number)).toBe(true);
    h.tick(); // tail parks the PR
    expect(findBatch(h.state(), 'b-832-report')?.status).toBe('awaiting-merge');
    fs.writeFileSync(
      path.join(h.truthDir, '9000.pr.json'),
      JSON.stringify({ state: 'MERGED', mergedAt: new Date().toISOString() })
    );
    h.tick(); // merge accepted → deployed

    await tickThroughAgents(h, 'b-832-report', 12);

    // A block would not hold here: the PR is merged, so the stale-blocked
    // reconcile walks a blocked batch straight back to `deployed` and the
    // report agent respawns (observed while writing this test).
    const batch = findBatch(h.state(), 'b-832-report');
    expect(batch?.status).toBe('done');
    expect(batch?.agent_exits).toBeNull();
    const events = h.deps.journal.read();
    expect(events.filter((e) => e.event === 'report-dispatched')).toHaveLength(
      MAX_BATCH_AGENT_RESPAWNS + 1
    );
    expect(events.some((e) => e.event === 'batch-blocked')).toBe(false);
    const failures = events.filter((e) => e.event === 'report-failed').map((e) => e.detail);
    expect(failures).toHaveLength(MAX_BATCH_AGENT_RESPAWNS + 2);
    expect(failures[0]).toMatch(/^unverified exit 1\/3 \(log: .*-report\.log\)$/);
    expect(failures.at(-1)).toMatch(/^respawn-cap:report — batch closed without its report/);
  }, 60_000);

  it('a batch whose every member left before landing never dispatches a tail — it blocks no-landed-members', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--evict-members=851,852'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 851, mode: 'slot', batch: 'b-832-empty', anchor: 850, tier: 'mid' },
      { issue: 852, mode: 'slot', batch: 'b-832-empty', tier: 'mid' },
    ]);

    await tickThroughAgents(h, 'b-832-empty', 6);

    const batch = findBatch(h.state(), 'b-832-empty');
    expect(tailMemberLists(h, 850)).toEqual([]);
    // Two hand-backs never dissolve (#810); with nothing landed there is
    // nothing to integrate, so the batch blocks rather than spending a tail.
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('no-landed-members');
  }, 60_000);
});

describe("#832: tailMembersRefusal — the tail's members check, made before any agent is spent", () => {
  const batchWith = (ranges: number[]) =>
    ({
      ranges: ranges.map((issue) => ({ issue, from: 'a', to: 'a', commits: ['a'], indices: [0] })),
      evictions: [],
    }) as unknown as Parameters<typeof tailMembersRefusal>[0];

  it('nothing landed is refused outright', () => {
    expect(tailMembersRefusal(batchWith([]), [])).toBe('no-landed-members');
  });

  it('agreeing lists (or no recorded attribution) pass', () => {
    expect(tailMembersRefusal(batchWith([1, 2]), [1, 2])).toBeNull();
    expect(tailMembersRefusal(batchWith([]), [1, 2])).toBeNull();
  });

  it('a landed member with no boundary commit is refused', () => {
    expect(tailMembersRefusal(batchWith([1]), [1, 2])).toBe(
      'members-mismatch:no-boundary-commit-2'
    );
  });

  it('a boundary commit for a member that did not land is refused (the tail checks both ways)', () => {
    expect(tailMembersRefusal(batchWith([1, 2, 3]), [1])).toBe(
      'members-mismatch:unlanded-boundary-commit-2,3'
    );
  });
});

describe('#822 item 1: `sched resume --batch` ships the landed members of a batch blocked over landed work', () => {
  it('dissolve-refused (unattributable red suite) → resume → the gate re-runs and the tail integrates ONLY the landed members', async () => {
    const repo = scratchRepo();
    let red = true;
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--evict-members=882'],
      {
        maxSlots: 1,
        suite: () =>
          red
            ? {
                ok: false,
                failing: [{ file: 'x.test.ts', name: 'flaky', id: 'x.test.ts::flaky' }],
              }
            : { ok: true, failing: [] },
      }
    );
    h.enqueue([
      { issue: 881, mode: 'slot', batch: 'b-822-resume', anchor: 880, tier: 'mid' },
      { issue: 882, mode: 'slot', batch: 'b-822-resume', tier: 'mid' },
      { issue: 883, mode: 'slot', batch: 'b-822-resume', tier: 'mid' },
    ]);

    await tickUntil(h, 'b-822-resume', (b) => b.status === 'blocked'); // 881 lands, 882 hands back, 883 lands, gate red
    let batch = findBatch(h.state(), 'b-822-resume');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('dissolve-refused:unattributable-suite-failure');
    expect(tailMemberLists(h, 880)).toEqual([]);

    // The cause is fixed; resume. Refused while nothing changed? No — it is
    // resumable, and it re-runs the gate (still red would re-block once).
    red = false;
    h.store.withLock((state) => ({
      state: resumeLandedBatch(state, 'b-822-resume').state,
      result: undefined,
    }));
    batch = findBatch(h.state(), 'b-822-resume');
    expect(batch).toMatchObject({
      status: 'validating',
      blocked_reason: null,
      executing_member: 3,
    });

    h.tick(); // gate green → reviewing → tail over the landed members
    expect(findBatch(h.state(), 'b-822-resume')?.status).toBe('reviewing');
    await tickUntil(h, 'b-822-resume', (b) => b.status === 'awaiting-merge');
    expect(tailMemberLists(h, 880)).toEqual(['881,883']);
    // The handed-back member was never re-dispatched by the resume.
    expect(h.state().entries.find((e) => e.issue === 882)?.status).toBe('handed-back');
  }, 60_000);

  it('refuses, naming why: not a landed-work block, nothing landed, or a slot still held', () => {
    const base = enqueueEntries(
      createEmptyState(),
      [{ issue: 891, mode: 'slot', batch: 'b-822-refuse', anchor: 890, tier: 'mid' }],
      new Date()
    );
    const blockedOn = (reason: string) =>
      transitionBatch(
        base,
        'b-822-refuse',
        'blocked',
        { blocked_reason: reason, worktree: '/w', branch: 'batch/x', anchor: 890 },
        new Date()
      );
    expect(() =>
      resumeLandedBatch(blockedOn('gate-inconclusive:test.focused'), 'b-822-refuse')
    ).toThrow(/only a batch blocked on dissolve-refused:/);
    expect(() => resumeLandedBatch(blockedOn('dissolve-refused:x'), 'b-822-refuse')).toThrow(
      /no landed \(validated\) member/
    );
    let landed = blockedOn('tail-blocked:members-mismatch');
    for (const to of [
      'classified',
      'batched',
      'waiting',
      'in-work',
      'committed',
      'validated',
    ] as const) {
      landed = transitionIssue(landed, 891, to, {}, new Date());
    }
    const held = assignToIdleSlot(landed, 'batch:b-822-refuse', 'reviewing', new Date()).state;
    expect(() => resumeLandedBatch(held, 'b-822-refuse')).toThrow(/still holds slot/);
    // Already shipped by hand: the stale-blocked reconcile settles it instead.
    const withPr = patchBatch(landed, 'b-822-refuse', { pr: 77 }, new Date());
    expect(() => resumeLandedBatch(withPr, 'b-822-refuse')).toThrow(/already has PR #77/);
    // The tail would refuse the same landed set again — refused up front.
    const mismatch = patchBatch(
      landed,
      'b-822-refuse',
      { ranges: [{ issue: 999, from: 'a', to: 'a', commits: ['a'], indices: [0] }] },
      new Date()
    );
    expect(() => resumeLandedBatch(mismatch, 'b-822-refuse')).toThrow(
      /tail would refuse these members again \(members-mismatch:no-boundary-commit-891\)/
    );
    expect(resumeLandedBatch(landed, 'b-822-refuse').landed).toEqual([891]);
  });
});

describe('#1308: `sched resume --batch` re-runs an unreadable batch gate', () => {
  const UNREADABLE: SuiteResult = {
    ok: false,
    failing: [],
    readable: false,
    detail: 'exit 1, no report',
  };
  const GREEN: SuiteResult = { ok: true, failing: [] };

  /** A two-member batch, both landed, blocked `suite-unreadable`; `gate.next` is the next verdict. */
  async function blockedUnreadable(id: string, anchor: number) {
    const gate: { next: SuiteResult; heads: string[] } = { next: UNREADABLE, heads: [] };
    const h = batchHarness(scratchRepo(), ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 1,
      suite: (worktree) => {
        gate.heads.push(gitAt(['rev-parse', 'HEAD'], worktree).trim());
        return gate.next;
      },
    });
    const members = [anchor + 1, anchor + 2];
    h.enqueue([
      { issue: members[0], mode: 'slot', batch: id, anchor, tier: 'mid' },
      { issue: members[1], mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'blocked');
    const batch = findBatch(h.state(), id);
    expect(batch?.blocked_reason).toBe('suite-unreadable');
    return { h, gate, members, worktree: batch?.worktree as string };
  }

  const resume = (h: BatchHarness, id: string) =>
    h.store.withLock((state) => {
      const r = resumeLandedBatch(state, id);
      return { state: r.state, result: r };
    });

  /** An operator's fix: one extra commit on the integration branch. */
  function commitFix(worktree: string, subject: string): string {
    fs.writeFileSync(path.join(worktree, 'operator-fix.txt'), 'fixed\n');
    gitAt(['add', 'operator-fix.txt'], worktree);
    gitAt(['commit', '-m', subject], worktree);
    return gitAt(['rev-parse', 'HEAD'], worktree).trim();
  }

  /** Record every prompt the engine spawns an agent with. */
  function capturePrompts(h: BatchHarness): string[] {
    const prompts: string[] = [];
    const real = h.deps.spawnDeps;
    h.deps.spawnDeps = {
      ...real,
      spawn: (cmd, prompt, ...rest) => {
        prompts.push(prompt);
        return real.spawn(cmd, prompt, ...rest);
      },
    };
    return prompts;
  }

  it('gate green on the fixed head → the tail ships the landed members, with the fix commit accepted', async () => {
    const id = 'b-1308-green';
    const { h, gate, members, worktree } = await blockedUnreadable(id, 1300);
    // The subject ends in the ANCHOR's number, not a member's.
    const fix = commitFix(worktree, 'fix: vendor leak (#1300)');
    const prompts = capturePrompts(h);
    gate.next = GREEN;

    expect(resume(h, id)).toMatchObject({ landed: members, pending: [] });
    h.tick();

    expect(gate.heads.at(-1)).toBe(fix);
    expect(findBatch(h.state(), id)?.status).toBe('reviewing');
    expect(prompts.at(-1)).toContain(`never a member of this batch: ${fix.slice(0, 12)} (#1300).`);
    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(tailMemberLists(h, 1300)).toEqual([members.join(',')]);
  }, 60_000);

  it('gate still unreadable → blocked again with the same reason; commits and worktree kept, nothing requeued', async () => {
    const id = 'b-1308-again';
    const { h, gate, members, worktree } = await blockedUnreadable(id, 1310);
    const head = gitAt(['rev-parse', 'HEAD'], worktree).trim();

    resume(h, id);
    const result = h.tick();

    expect(gate.heads).toEqual([head, head]);
    expect(result.blocked).toEqual([]);
    expect(findBatch(h.state(), id)).toMatchObject({
      status: 'blocked',
      blocked_reason: 'suite-unreadable',
      members,
      worktree,
    });
    expect(gitAt(['rev-parse', 'HEAD'], worktree).trim()).toBe(head);
    expect(
      h
        .state()
        .entries.filter((e) => members.includes(e.issue))
        .map((e) => [e.status, e.mode, e.batch])
    ).toEqual(members.map(() => ['validated', 'slot', id]));
    expect(h.deps.journal.read().some((e) => e.event === 'batch-dissolved')).toBe(false);
    // ...and it can be resumed again.
    expect(resume(h, id).landed).toEqual(members);
  }, 60_000);

  it('gate readable and red → the offender is attributed and gets its fix attempt', async () => {
    const id = 'b-1308-red';
    const { h, gate, members } = await blockedUnreadable(id, 1320);
    const file = `f-${members[1]}.txt`;
    gate.next = { ok: false, failing: [{ file, name: 'breaks', id: `${file}::breaks` }] };

    resume(h, id);
    h.tick();

    const batch = findBatch(h.state(), id);
    expect(batch?.status).toBe('fixing');
    expect(batch?.fix_attempts.map((a) => a.issue)).toEqual([members[1]]);
  }, 60_000);

  it('a member admitted while the unreadable suite ran is dispatched after the green gate, never skipped', async () => {
    const id = 'b-1308-late';
    let verdict = UNREADABLE;
    let h!: BatchHarness;
    h = batchHarness(scratchRepo(), ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 1,
      suite: () => {
        if (!h.state().entries.some((e) => e.issue === 1332)) {
          h.enqueue([{ issue: 1332, mode: 'slot', batch: id, tier: 'mid' }]);
        }
        return verdict;
      },
    });
    h.enqueue([{ issue: 1331, mode: 'slot', batch: id, anchor: 1330, tier: 'mid' }]);
    await tickUntil(h, id, (b) => b.status === 'blocked');
    expect(findBatch(h.state(), id)).toMatchObject({ members: [1331, 1332], executing_member: 1 });
    // A fix commit BEFORE the late member lands: its landing recomputes every member range.
    commitFix(findBatch(h.state(), id)?.worktree as string, 'fix: vendor leak (#1330)');

    verdict = GREEN;
    expect(resume(h, id)).toMatchObject({ landed: [1331], pending: [1332] });
    h.tick();
    expect(findBatch(h.state(), id)).toMatchObject({ status: 'executing', executing_member: 2 });

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge' || b.status === 'blocked');
    const batch = findBatch(h.state(), id);
    expect(batch?.blocked_reason).toBeNull();
    expect(batch?.ranges.map((r) => r.issue)).toEqual([1331, 1332]);
    expect(tailMemberLists(h, 1330)).toEqual(['1331,1332']);
  }, 60_000);

  it('a member not yet run is still dispatched when the gate goes green only after a fix attempt', async () => {
    const id = 'b-1308-late-fix';
    const file = 'f-1341.txt';
    const red: SuiteResult = {
      ok: false,
      failing: [{ file, name: 'breaks', id: `${file}::breaks` }],
    };
    const verdicts = [UNREADABLE, red];
    let h!: BatchHarness;
    h = batchHarness(scratchRepo(), ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 1,
      suite: () => {
        if (!h.state().entries.some((e) => e.issue === 1342)) {
          h.enqueue([{ issue: 1342, mode: 'slot', batch: id, tier: 'mid' }]);
        }
        return verdicts.shift() ?? GREEN;
      },
    });
    h.enqueue([{ issue: 1341, mode: 'slot', batch: id, anchor: 1340, tier: 'mid' }]);
    await tickUntil(h, id, (b) => b.status === 'blocked');

    expect(resume(h, id)).toMatchObject({ landed: [1341], pending: [1342] });
    h.tick();
    expect(findBatch(h.state(), id)?.status).toBe('fixing');

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge' || b.status === 'blocked');
    expect(findBatch(h.state(), id)?.blocked_reason).toBeNull();
    expect(tailMemberLists(h, 1340)).toEqual(['1341,1342']);
  }, 60_000);
});

describe('#1310: an evicted member does not stop the survivors, unless its code may still be on the branch', () => {
  const GREEN: SuiteResult = { ok: true, failing: [] };
  const UNREADABLE: SuiteResult = { ok: false, failing: [], readable: false, detail: 'no report' };
  const redOn = (issue: number): SuiteResult => {
    const file = `f-${issue}.txt`;
    return { ok: false, failing: [{ file, name: 'breaks', id: `${file}::breaks` }] };
  };

  function commitOn(worktree: string, file: string, subject: string): string {
    fs.writeFileSync(path.join(worktree, file), `${subject}\n`);
    gitAt(['add', file], worktree);
    gitAt(['commit', '-m', subject], worktree);
    return gitAt(['rev-parse', 'HEAD'], worktree).trim();
  }

  /**
   * `size` members land, then the gate is red on one (the last, unless
   * `opts.offenderIndex`), its fix attempt fails and it is evicted.
   * `opts.fixAgent` is what the fix agent does in the worktree. `steps[n]` runs
   * during the n-th suite run: 0 = the gate, 1 = after the fix attempt, 2 = the
   * re-run after the eviction. Every later run returns `gate.next`.
   */
  function evictingBatch(
    id: string,
    anchor: number,
    afterEviction: SuiteResult,
    steps: Record<number, (worktree: string) => void> = {},
    opts: {
      size?: number;
      offenderIndex?: number;
      fixAgent?: (worktree: string) => void;
    } = {}
  ) {
    const members = Array.from({ length: opts.size ?? 4 }, (_, i) => anchor + 1 + i);
    const offender = members[opts.offenderIndex ?? members.length - 1];
    const gate: { next: SuiteResult } = { next: GREEN };
    const prompts: string[] = [];
    let runs = 0;
    let gateWorktree = '';
    const h = batchHarness(scratchRepo(), ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 1,
      suite: (worktree) => {
        const run = runs++;
        gateWorktree = worktree;
        steps[run]?.(worktree);
        if (run < 2) return redOn(offender);
        return run === 2 ? afterEviction : gate.next;
      },
    });
    const real = h.deps.spawnDeps;
    h.deps.spawnDeps = {
      ...real,
      spawn: (cmd, prompt, ...rest) => {
        prompts.push(prompt);
        // The only spawn between the first gate run and the second one.
        if (runs === 1) opts.fixAgent?.(gateWorktree);
        return real.spawn(cmd, prompt, ...rest);
      },
    };
    h.enqueue(
      members.map((issue, i) => ({
        issue,
        mode: 'slot' as const,
        batch: id,
        tier: 'mid' as const,
        ...(i === 0 ? { anchor } : {}),
      }))
    );
    return {
      h,
      gate,
      prompts,
      members,
      offender,
      survivors: members.filter((m) => m !== offender),
      batch: () => findBatch(h.state(), id) as BatchEntry,
      settle: () =>
        tickUntil(h, id, (b) => b.status === 'awaiting-merge' || b.status === 'blocked', 40),
      resume: () =>
        h.store.withLock((state) => {
          const r = resumeLandedBatch(state, id);
          return { state: r.state, result: r };
        }),
    };
  }

  it('AC1: evicted below the threshold, green gate → the tail runs over the survivors', async () => {
    const t = evictingBatch('b-1310-green', 13100, GREEN);
    await t.settle();

    const batch = t.batch();
    expect(batch.blocked_reason).toBeNull();
    expect(batch.status).toBe('awaiting-merge');
    expect(tailMemberLists(t.h, 13100)).toEqual([t.survivors.join(',')]);
    expect(batch.ranges.map((r) => r.issue)).toEqual(t.survivors);
    expect(batch.evictions).toMatchObject([{ issue: t.offender, unreverted: false }]);
    // The tail derives members from the same subjects, so it is told which to leave out.
    const reverted = batch.evictions[0].reverted_commits;
    expect(reverted).toHaveLength(1);
    expect(t.prompts.at(-1)).toContain(
      `members evicted from this batch (#${t.offender}): ${reverted[0].slice(0, 12)} (#${t.offender}).`
    );
  }, 90_000);

  it('AC2: evicted below the threshold, unreadable gate → `sched resume --batch` re-runs it and ships the survivors', async () => {
    const t = evictingBatch('b-1310-unreadable', 13110, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    expect(t.batch().blocked_reason).toBe('suite-unreadable');

    t.gate.next = GREEN;
    expect(t.resume()).toMatchObject({ landed: t.survivors, pending: [] });
    await t.settle();
    expect(t.batch().blocked_reason).toBeNull();
    expect(tailMemberLists(t.h, 13110)).toEqual([t.survivors.join(',')]);
  }, 90_000);

  it('a range an older engine left behind is ignored, but one with an unreverted commit still refuses', async () => {
    const t = evictingBatch('b-1310-stale', 13120, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    const { reverted_commits: commits } = t.batch().evictions[0];
    const setStaleRange = (shas: string[]) =>
      t.h.store.withLock((state) => {
        const batch = findBatch(state, 'b-1310-stale') as BatchEntry;
        const ranges = [
          ...batch.ranges.filter((r) => r.issue !== t.offender),
          {
            issue: t.offender,
            from: shas[0],
            to: shas[shas.length - 1],
            commits: shas,
            positions: shas.map((_, i) => 3 + i),
          },
        ];
        // Exactly what an older engine wrote: no `unreverted` on the record.
        const evictions = batch.evictions.map(({ unreverted: _unreverted, ...rest }) => rest);
        return {
          state: patchBatch(state, 'b-1310-stale', { ranges, evictions }, new Date()),
          result: undefined,
        };
      });

    setStaleRange([...commits, 'b'.repeat(40)]);
    expect(() => t.resume()).toThrow(
      new RegExp(`members-mismatch:unlanded-boundary-commit-${t.offender}`)
    );

    setStaleRange(commits);
    t.gate.next = GREEN;
    expect(t.resume().landed).toEqual(t.survivors);
    await t.settle();
    expect(tailMemberLists(t.h, 13120)).toEqual([t.survivors.join(',')]);
  }, 90_000);

  it.each([
    ['the member trailer', 'fix: try again (#13133)'],
    ['no trailer', 'fix: try again'],
    ['another number', 'fix: try again (#13130)'],
  ])(
    "the failed fix attempt's commit is reverted with a middle member (%s)",
    async (_, subject) => {
      const t = evictingBatch(
        'b-1310-fix',
        13130,
        GREEN,
        {},
        {
          offenderIndex: 2,
          fixAgent: (worktree) => void commitOn(worktree, 'attempt.txt', subject),
        }
      );
      await t.settle();

      const batch = t.batch();
      expect(batch.blocked_reason).toBeNull();
      expect(batch.evictions[0].reverted_commits).toHaveLength(2);
      const files = gitAt(['ls-tree', '--name-only', 'HEAD'], batch.worktree as string).split('\n');
      expect(files).not.toContain('attempt.txt');
      expect(files).not.toContain('f-13133.txt');
      expect(files).toContain('f-13134.txt');
      expect(tailMemberLists(t.h, 13130)).toEqual([t.survivors.join(',')]);
    },
    90_000
  );

  it('a group partner is evicted with the commit its own earlier fix made', async () => {
    const id = 'b-1310-partner';
    const anchor = 13230;
    const [first, partner, offender, last] = [1, 2, 3, 4].map((n) => anchor + n);
    let runs = 0;
    let worktree = '';
    const h = batchHarness(scratchRepo(), ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 1,
      suite: (wt) => {
        worktree = wt;
        const run = runs++;
        // Admitted during the first gate: lands after the partner's fix.
        if (run === 0) h.enqueue([{ issue: anchor + 9, mode: 'slot', batch: id, tier: 'mid' }]);
        return [redOn(partner), GREEN, redOn(offender), redOn(offender)][run] ?? GREEN;
      },
    });
    h.config.dissolve_policy = { fraction: 0.5, min_evictions_before_dissolve: 3 };
    const real = h.deps.spawnDeps;
    h.deps.spawnDeps = {
      ...real,
      spawn: (...args) => {
        if (runs === 1 && !fs.existsSync(path.join(worktree, 'partner-fix.txt'))) {
          commitOn(worktree, 'partner-fix.txt', 'fix: repair the partner');
        }
        return real.spawn(...args);
      },
    };
    h.enqueue(
      [first, partner, offender, last].map((issue, i) => ({
        issue,
        mode: 'slot' as const,
        batch: id,
        tier: 'mid' as const,
        ...(i === 0 ? { anchor } : {}),
      }))
    );
    h.store.withLock((state) => ({
      state: patchBatch(state, id, { eviction_groups: [[partner, offender]] }, new Date()),
      result: undefined,
    }));
    await tickUntil(h, id, (b) => b.status === 'awaiting-merge' || b.status === 'blocked', 60);

    const batch = findBatch(h.state(), id) as BatchEntry;
    expect(batch.evictions.map((e) => e.issue).sort()).toEqual([partner, offender]);
    expect(batch.blocked_reason).toBeNull();
    const files = gitAt(['ls-tree', '--name-only', 'HEAD'], worktree).split('\n');
    expect(files).not.toContain('partner-fix.txt');
    expect(files).toContain(`f-${last}.txt`);
  }, 90_000);

  it("a fix agent's own revert of the member does not bring its code back", async () => {
    const t = evictingBatch(
      'b-1310-agent-revert',
      13240,
      GREEN,
      {},
      {
        offenderIndex: 1,
        fixAgent: (worktree) => {
          const own = gitAt(['log', '--format=%H', '--grep=13242', '-n1'], worktree).trim();
          gitAt(['revert', '--no-edit', own], worktree);
          commitOn(worktree, 'f-13242.txt', 'fix: redo it (#13242)');
        },
      }
    );
    await t.settle();

    const batch = t.batch();
    expect(batch.blocked_reason).toBeNull();
    const files = gitAt(['ls-tree', '--name-only', 'HEAD'], batch.worktree as string).split('\n');
    expect(files).not.toContain('f-13242.txt');
    expect(tailMemberLists(t.h, 13240)).toEqual([t.survivors.join(',')]);
  }, 90_000);

  it('a fix agent that rewrote history leaves the eviction unverified, which refuses the tail', async () => {
    const t = evictingBatch(
      'b-1310-rewrite',
      13190,
      GREEN,
      {},
      { fixAgent: (worktree) => void gitAt(['commit', '--amend', '-m', 'oops'], worktree) }
    );
    await t.settle();

    expect(t.batch().blocked_reason).toMatch(/^members-mismatch:unreverted-member-13194$/);
    expect(tailMemberLists(t.h, 13190)).toEqual([]);
    expect(() => t.resume()).toThrow(/remove the evicted code and open the PR by hand/);
  }, 90_000);

  it('a rebase that replaces every sha does not hide that the member was reverted', async () => {
    // A survivor's edit right beside the evicted one changes the revert's context lines.
    const lines = (third: string, fifth: string) => `1\n2\n${third}\n4\n${fifth}\n6\n`;
    const edit = (worktree: string, text: string, subject: string) => {
      fs.writeFileSync(path.join(worktree, 'shared.txt'), text);
      gitAt(['add', 'shared.txt'], worktree);
      gitAt(['commit', '-m', subject], worktree);
    };
    const t = evictingBatch(
      'b-1310-rebase',
      13200,
      UNREADABLE,
      {
        0: (worktree) => {
          edit(worktree, lines('3', '5'), 'feat: shared (#13201)');
          edit(worktree, lines('evicted', '5'), 'feat: third line (#13204)');
          edit(worktree, lines('evicted', 'kept'), 'feat: fifth line (#13201)');
        },
      },
      { fixAgent: (wt) => void commitOn(wt, 'unlabelled.txt', 'fix: try again') }
    );
    t.gate.next = UNREADABLE;
    await t.settle();
    const worktree = t.batch().worktree as string;
    const rebase = () => {
      gitAt(['checkout', '-q', '--detach', 'origin/main'], worktree);
      commitOn(worktree, 'base.txt', 'base moved');
      gitAt(['push', '-q', 'origin', 'HEAD:main'], worktree);
      gitAt(['checkout', '-q', t.batch().branch as string], worktree);
      gitAt(['rebase', '-q', 'origin/main'], worktree);
    };
    rebase();
    // Publish the operator's rewritten history before the engine takes over.
    gitAt(['push', '--force-with-lease', 'origin', 'HEAD'], worktree);

    t.gate.next = GREEN;
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBeNull();
    expect(gitAt(['log', '--format=%s', 'origin/main..HEAD'], worktree)).not.toMatch(
      /try again|Revert|13204/
    );
    expect(gitAt(['rev-list', '--count', 'origin/main..HEAD'], worktree).trim()).toBe('3');
    expect(tailMemberLists(t.h, 13200)).toEqual([t.survivors.join(',')]);
  }, 90_000);

  it('a rebased branch where the evicted commit came back still refuses', async () => {
    const t = evictingBatch('b-1310-rebase-back', 13210, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    const worktree = t.batch().worktree as string;
    gitAt(['revert', '--no-edit', 'HEAD'], worktree); // the revert itself is undone
    gitAt(['rebase', '-q', '--force-rebase', 'origin/main'], worktree);

    t.gate.next = GREEN;
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBe('members-mismatch:unreverted-commits-13214');
  }, 90_000);

  it.each([
    ['all of it', 'b-1310-merged', ['f-13254.txt', 'extra.txt']],
    ['one file of it', 'b-1310-merged-part', ['extra.txt']],
  ])(
    'evicted work merged on its own (%s) is not deleted by the conflict rebase',
    async (_, id, merged) => {
      const t = evictingBatch(id, 13250, GREEN, {
        0: (worktree) => {
          fs.writeFileSync(path.join(worktree, 'extra.txt'), 'extra\n');
          gitAt(['add', 'extra.txt'], worktree);
          gitAt(['commit', '--amend', '--no-edit'], worktree);
          gitAt(['push', '--force-with-lease', 'origin', 'HEAD'], worktree);
        },
      });
      await t.settle();
      const batch = t.batch();
      expect(batch.status).toBe('awaiting-merge');
      const worktree = batch.worktree as string;
      const branch = batch.branch as string;
      const own = batch.evictions[0].reverted_commits[0];
      // The exact history exposed to the tail and remote rebase merge.
      const published = gitAt(['rev-parse', 'HEAD'], worktree).trim();
      expect(gitAt(['ls-remote', 'origin', branch], worktree).split(/\s/)[0]).toBe(published);
      const subjects = () =>
        gitAt(['log', '--reverse', '--format=%s', 'origin/main..HEAD'], worktree)
          .trim()
          .split('\n');
      expect(subjects().map((line) => line.match(/\(#(\d+)\)$/)?.[1])).toEqual(
        t.survivors.map(String)
      );
      gitAt(['checkout', '-q', '--detach', 'origin/main'], worktree);
      gitAt(['checkout', own, '--', ...merged], worktree);
      gitAt(['commit', '-m', 'feat: merged on its own (#13254)'], worktree);
      gitAt(['push', '-q', 'origin', 'HEAD:main'], worktree);
      gitAt(['checkout', '-q', branch], worktree);
      const survivors = subjects();
      gitAt(['rebase', 'origin/main'], worktree);
      expect(subjects()).toEqual(survivors);
      for (const file of merged)
        expect(gitAt(['show', `HEAD:${file}`], worktree)).toBe(
          gitAt(['show', `origin/main:${file}`], worktree)
        );
      gitAt(['checkout', '--detach', 'origin/main'], worktree);
      gitAt(['cherry-pick', `${published}~3..${published}`], worktree);
      expect(subjects()).toEqual(survivors);
      expect(gitAt(['diff', branch, 'HEAD'], worktree)).toBe('');

      // Reconstruct a legacy PR for the existing conflict-rebase guard.
      gitAt(['checkout', '-q', branch], worktree);
      gitAt(['reset', '--hard', published], worktree);
      gitAt(['cherry-pick', own], worktree);
      gitAt(['revert', '--no-edit', 'HEAD'], worktree);
      gitAt(['push', 'origin', branch], worktree);
      const tip = gitAt(['rev-parse', branch], worktree).trim();
      const pushed = gitAt(['ls-remote', 'origin', branch], worktree);

      fs.writeFileSync(
        path.join(t.h.truthDir, `${batch.pr}.pr.json`),
        JSON.stringify({ state: 'OPEN', mergedAt: null, mergeable: 'CONFLICTING', blocked: false })
      );
      t.h.tick();

      expect(t.batch().status).toBe('blocked');
      expect(t.batch().blocked_reason).toContain('rebase-changed-batch-diff');
      expect(gitAt(['rev-parse', branch], worktree).trim()).toBe(tip);
      expect(gitAt(['ls-remote', 'origin', branch], worktree)).toBe(pushed);
    },
    90_000
  );

  it.each([
    'push',
    'update-ref',
  ])('blocks before the tail when survivor %s fails and retries on resume', async (step) => {
    const t = evictingBatch('b-1322-lease', 13260, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    const wt = t.batch().worktree as string;
    const before = gitAt(['rev-parse', 'HEAD'], wt);
    failBatchExec(
      t.h,
      (file, args) =>
        file === 'git' &&
        args[0] === step &&
        args[1].startsWith(step === 'push' ? '--force-with-lease' : 'refs/heads/'),
      1
    );
    t.gate.next = GREEN;
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBe('members-mismatch:unsafe-eviction-replay');
    expect(gitAt(['rev-parse', 'HEAD'], wt)).toBe(before);
    expect(tailMemberLists(t.h, 13260)).toEqual([]);
    t.resume();
    await t.settle();
    expect(t.batch().status).toBe('awaiting-merge');
  }, 90000);

  it.each([
    true,
    false,
  ])('refuses an orphan revert after rebase (recorded=%s)', async (recorded) => {
    const t = evictingBatch('b-1322-orphan', 13270, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    const wt = t.batch().worktree as string;
    const own = t.batch().evictions[0].reverted_commits[0];
    if (!recorded)
      t.h.store.withLock((state) => ({
        state: patchBatch(
          state,
          'b-1322-orphan',
          {
            evictions: (findBatch(state, 'b-1322-orphan') as BatchEntry).evictions.map((e) => ({
              ...e,
              reverted_commits: [],
            })),
          },
          new Date()
        ),
        result: undefined,
      }));
    gitAt(['checkout', '--detach', 'origin/main'], wt);
    gitAt(['cherry-pick', own], wt);
    gitAt(['push', 'origin', 'HEAD:main'], wt);
    gitAt(['checkout', t.batch().branch as string], wt);
    gitAt(['rebase', 'origin/main'], wt);
    gitAt(['push', '--force-with-lease', 'origin', 'HEAD'], wt);
    t.gate.next = GREEN;
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBe('members-mismatch:unsafe-eviction-replay');
    expect(tailMemberLists(t.h, 13270)).toEqual([]);
  }, 90_000);

  it('a stop during survivor replay prevents publication and dispatch', async () => {
    const id = 'b-1322-stop';
    const t = evictingBatch(id, 13280, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();
    const wt = t.batch().worktree as string;
    const remote = () => gitAt(['ls-remote', 'origin', t.batch().branch as string], wt);
    const before = remote();
    let stopped = false;
    failBatchExec(t.h, (file, args) => {
      if (!stopped && file === 'git' && args[0] === 'cherry-pick') {
        stopped = true;
        t.h.store.withLock((state) => ({
          state: stopBatch(state, id, 'test').state,
          result: undefined,
        }));
      }
      return false;
    });
    t.gate.next = GREEN;
    t.resume();
    await tickUntil(t.h, id, (b) => b.status === 'stopped');
    expect(stopped).toBe(true);
    expect(remote()).toBe(before);
    expect(tailMemberLists(t.h, 13280)).toEqual([]);
  }, 90_000);

  it('a branch log that cannot be read refuses instead of looking clean', async () => {
    const t = evictingBatch('b-1310-nolog', 13220, UNREADABLE);
    t.gate.next = UNREADABLE;
    await t.settle();

    failBatchExec(t.h, (file, args) => file === 'git' && args[0] === 'log');
    t.gate.next = GREEN;
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBe('members-mismatch:branch-log-unreadable');
    expect(tailMemberLists(t.h, 13220)).toEqual([]);
  }, 90_000);

  it('AC3: an evicted member with a commit that was not reverted refuses the tail, until it is reverted', async () => {
    const t = evictingBatch('b-1310-left', 13140, GREEN, {
      2: (worktree) => commitOn(worktree, 'late.txt', 'fix: late push (#13144)'),
    });
    await t.settle();

    expect(t.batch().blocked_reason).toBe('members-mismatch:unreverted-commits-13144');
    expect(tailMemberLists(t.h, 13140)).toEqual([]);

    gitAt(['revert', '--no-edit', 'HEAD'], t.batch().worktree as string);
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBeNull();
    expect(tailMemberLists(t.h, 13140)).toEqual([t.survivors.join(',')]);
  }, 90_000);

  it('AC3: a commit without a trailer next to the evicted member refuses the tail', async () => {
    const t = evictingBatch('b-1310-wip', 13150, GREEN, {
      0: (worktree) => commitOn(worktree, 'wip.txt', 'wip(review): fixes'),
    });
    await t.settle();

    expect(t.batch().blocked_reason).toBe('members-mismatch:unreverted-commits-13154');
    expect(tailMemberLists(t.h, 13150)).toEqual([]);
  }, 90_000);

  it('a member that lands after the eviction does not bring the evicted range back', async () => {
    const id = 'b-1310-late';
    const t = evictingBatch(id, 13160, GREEN, {
      2: () => t.h.enqueue([{ issue: 13169, mode: 'slot', batch: id, tier: 'mid' }]),
    });
    await t.settle();

    const batch = t.batch();
    expect(batch.blocked_reason).toBeNull();
    expect(batch.ranges.map((r) => r.issue)).toEqual([...t.survivors, 13169]);
    expect(tailMemberLists(t.h, 13160)).toEqual([[...t.survivors, 13169].join(',')]);
  }, 90_000);

  it('a late commit that a later landing saw can still be cleared by reverting it', async () => {
    const id = 'b-1310-late-commit';
    const t = evictingBatch(id, 13180, GREEN, {
      2: (worktree) => {
        commitOn(worktree, 'late.txt', 'fix: late push (#13184)');
        t.h.enqueue([{ issue: 13189, mode: 'slot', batch: id, tier: 'mid' }]);
      },
    });
    await t.settle();
    expect(t.batch().blocked_reason).toBe('members-mismatch:unreverted-commits-13184');

    const worktree = t.batch().worktree as string;
    const late = gitAt(['log', '--format=%H', '--grep=late push'], worktree).trim();
    gitAt(['revert', '--no-edit', late], worktree);
    t.resume();
    await t.settle();
    expect(t.batch().blocked_reason).toBeNull();
    expect(tailMemberLists(t.h, 13180)).toEqual([[...t.survivors, 13189].join(',')]);
  }, 90_000);

  it('#1317: parked exits survive partial preservation, reload and explicit requeue', async () => {
    const id = 'b-1317-partial';
    const t = evictingBatch(id, 13170, GREEN, {}, { size: 3 });
    t.h.store.withLock((state) => ({
      state: patchBatch(state, id, { eviction_groups: [[13172, 13173]] }, new Date()),
      result: undefined,
    }));
    await t.settle();
    expect(t.batch()).toMatchObject({ status: 'awaiting-merge', members: [13171] });
    expect(tailMemberLists(t.h, 13170)).toEqual(['13171']);
    const saved = t.h.state();
    const parked = saved.entries.find((e) => e.issue === 13172);
    if (!parked) throw new Error('missing parked member');
    const branch = memberBranchFor(id, 2, 13172);
    expect(parked).toMatchObject({ status: 'evicted', batch: id, failure_evidence: { branch } });
    t.h.store.withLock((state) => ({
      state: requeueParkedMember(state, 13172).state,
      result: null,
    }));
    expect(t.h.state().entries.find((e) => e.issue === 13172)).toMatchObject({
      status: 'requeued',
      mode: 'full',
      batch: null,
      failure_evidence: { branch },
    });
    for (const status of ['stopped', 'failed'] as const) {
      expect(() => validateState(transitionIssue(saved, 13172, status))).not.toThrow();
    }
    const batch = findBatch(saved, id);
    if (!batch) throw new Error('missing preserved batch');
    for (const invalid of ['main', 'batch/other-m2-13172', 'batch/b-1317-partial-m2-13173']) {
      const wrongBranch = structuredClone(saved);
      const entry = wrongBranch.entries.find((e) => e.issue === 13172);
      const record = wrongBranch.batches[0].evictions.find((e) => e.issue === 13172);
      if (!entry?.failure_evidence || !record) throw new Error('missing eviction evidence');
      record.branch = entry.failure_evidence.branch = invalid;
      expect(() => validateState(wrongBranch)).toThrow(/not listed in batch/);
    }
    expect(() => validateState(transitionIssue(saved, 13172, 'blocked'))).toThrow(
      /not listed in batch/
    );
    batch.evictions = batch.evictions.filter((e) => e.issue !== 13172);
    expect(() => validateState(saved)).toThrow(/not listed in batch/);
  }, 90_000);

  it('#1317: a preserved parallel batch retains completed member runs after requeue', async () => {
    const id = 'b-1317-par';
    const t = evictingBatch(id, 13180, GREEN, {}, { size: 3 });
    delete t.h.config.member_parallelism;
    t.h.config.max_slots = 3;
    t.h.config.dissolve_policy = { fraction: 0, min_evictions_before_dissolve: 0 };
    await t.settle();
    expect(t.batch()).toMatchObject({
      status: 'awaiting-merge',
      member_dispatch: 'parallel',
      members: [13181, 13182],
    });
    const saved = t.h.state();
    const loaded = validateState(JSON.parse(JSON.stringify(saved)));
    expect(() => validateState(requeueParkedMember(loaded, 13183).state)).not.toThrow();
    const parkedRun = saved.batches[0].member_runs.find((run) => run.issue === 13183);
    if (!parkedRun) throw new Error('missing member run');
    parkedRun.status = 'running';
    expect(() => validateState(saved)).toThrow(/must be a batch member/);
  }, 90_000);

  it('a batch preserved past the threshold tells the tail about its evicted commits too', async () => {
    const id = 'b-1310-partial';
    const t = evictingBatch(id, 13170, GREEN, {}, { size: 3 });
    t.h.config.max_slots = 3;
    // No member branch left on origin: the evicted members requeue full-cycle,
    // which takes the two extra slots.
    failBatchExec(
      t.h,
      (file, args) =>
        file === 'git' && args[0] === 'ls-remote' && args.some((arg) => arg.includes('-m'))
    );
    t.h.store.withLock((state) => ({
      state: patchBatch(state, id, { eviction_groups: [[13172, 13173]] }, new Date()),
      result: undefined,
    }));
    await t.settle();

    expect(t.batch()).toMatchObject({ blocked_reason: null, members: [13171] });
    const note = 'members evicted from this batch (#13172, #13173)';
    expect(t.prompts.filter((p) => p.includes(note))).toHaveLength(1);
    expect(tailMemberLists(t.h, 13170)).toEqual(['13171']);
  }, 90_000);
});

describe('#822 item 5: a member that runs the WRONG PROCEDURE is re-prompted once, then evicted', () => {
  it('serial: a full-cycle-shaped trail is re-prompted once with the directive, and the corrected member lands', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--wrong-procedure-members=871'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 871, mode: 'slot', batch: 'b-822-wrong', anchor: 870, tier: 'mid' },
      { issue: 872, mode: 'slot', batch: 'b-822-wrong', tier: 'mid' },
    ]);

    await tickUntil(h, 'b-822-wrong', (b) => b.status === 'awaiting-merge');

    const events = h.deps.journal.read();
    expect(events.filter((e) => e.event === 'member-reprompted').map((e) => e.issue)).toEqual([
      871,
    ]);
    expect(events.some((e) => e.event === 'unit-failed' && e.issue === 871)).toBe(false);
    const batch = findBatch(h.state(), 'b-822-wrong');
    expect(batch?.reprompted_members.map((r) => r.issue)).toEqual([871]);
    expect(batch?.evictions).toEqual([]);
    // The fake member only behaves once its prompt carries the directive —
    // so landing proves the respawn was re-prompted.
    expect(batch?.ranges.map((r) => r.issue)).toEqual([871, 872]);
  }, 60_000);

  it('serial: the wrong procedure AGAIN after the re-prompt evicts `wrong-procedure` (parked, branch kept) and the batch goes on', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      [
        '--mode=batch',
        '--commit-file=f-{issue}.txt',
        '--wrong-procedure-members=873',
        '--wrong-procedure-always=1',
      ],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 873, mode: 'slot', batch: 'b-822-evict', anchor: 870, tier: 'mid' },
      { issue: 874, mode: 'slot', batch: 'b-822-evict', tier: 'mid' },
    ]);

    await tickUntil(h, 'b-822-evict', (b) => b.status === 'awaiting-merge');

    const batch = findBatch(h.state(), 'b-822-evict');
    expect(batch?.evictions.map((e) => [e.issue, e.reason, e.kind])).toEqual([
      [873, 'wrong-procedure', 'evicted'],
    ]);
    expect(h.state().entries.find((e) => e.issue === 873)?.status).toBe('evicted');
    expect(h.deps.journal.read().filter((e) => e.event === 'member-reprompted')).toHaveLength(1);
    expect(batch?.ranges.map((r) => r.issue)).toEqual([874]);
  }, 60_000);

  it('parallel: the same once-then-evict rule on the parallel rail', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--wrong-procedure-members=875'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 875, mode: 'slot', batch: 'b-822-par', anchor: 870, tier: 'mid' },
      { issue: 876, mode: 'slot', batch: 'b-822-par', tier: 'mid' },
    ]);

    await tickUntil(h, 'b-822-par', (b) => b.status === 'awaiting-merge');

    const batch = findBatch(h.state(), 'b-822-par');
    expect(batch?.reprompted_members.map((r) => r.issue)).toEqual([875]);
    expect(batch?.evictions).toEqual([]);
    expect([...(batch?.ranges.map((r) => r.issue) ?? [])].sort()).toEqual([875, 876]);
  }, 60_000);

  it('a wrong-procedure run that already SHIPPED its own PR is evicted at once (no re-prompt) and the stray PR is named', async () => {
    const repo = scratchRepo();
    const h = batchHarness(
      repo,
      [
        '--mode=batch',
        '--commit-file=f-{issue}.txt',
        '--wrong-procedure-members=877',
        '--wrong-procedure-shipped=4242',
      ],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 877, mode: 'slot', batch: 'b-822-shipped', anchor: 870, tier: 'mid' },
      { issue: 878, mode: 'slot', batch: 'b-822-shipped', tier: 'mid' },
    ]);

    await tickUntil(h, 'b-822-shipped', (b) => b.status === 'awaiting-merge');

    const batch = findBatch(h.state(), 'b-822-shipped');
    expect(batch?.reprompted_members).toEqual([]);
    expect(batch?.evictions.map((e) => [e.issue, e.reason])).toEqual([
      [877, 'wrong-procedure-shipped'],
    ]);
    const failed = h.deps.journal.read().find((e) => e.event === 'unit-failed' && e.issue === 877);
    expect(String(failed?.detail)).toContain('PR #4242');
    expect(batch?.ranges.map((r) => r.issue)).toEqual([878]);
  }, 60_000);
});

/**
 * #844: simulate the engine process dying right after the store write that
 * released `slotUnit`'s slot — that write lands, and every write after it
 * fails (a dead process commits nothing more), until `restart()`.
 */
function crashAfterSlotRelease(
  h: BatchHarness,
  slotUnit: string
): { fired: () => boolean; restart: () => void } {
  const original = h.store.withLock.bind(h.store);
  let fired = false;
  h.store.withLock = (<T>(fn: Parameters<SchedStore['withLock']>[0]): T => {
    if (fired) throw new Error('#844 injected crash: the engine is dead');
    const held = h.store.load().slots.some((s) => s.unit === slotUnit);
    const out = original(fn) as T;
    if (held && !h.store.load().slots.some((s) => s.unit === slotUnit)) {
      fired = true;
      throw new Error('#844 injected crash right after the slot-release write');
    }
    return out;
  }) as SchedStore['withLock'];
  return {
    fired: () => fired,
    restart: () => {
      h.store.withLock = original;
    },
  };
}

/** Simulate death after a member eviction is durably committed, before telemetry. */
function crashAfterMemberEviction(
  h: BatchHarness,
  batchId: string,
  issue: number
): { restart: () => void } {
  const original = h.store.withLock.bind(h.store);
  let fired = false;
  h.store.withLock = (<T>(fn: Parameters<SchedStore['withLock']>[0]): T => {
    if (fired) throw new Error('#863 injected crash: the engine is dead');
    const alreadyEvicted = findBatch(h.store.load(), batchId)?.evictions.some(
      (e) => e.issue === issue
    );
    const out = original(fn) as T;
    const newlyEvicted = findBatch(h.store.load(), batchId)?.evictions.some(
      (e) => e.issue === issue
    );
    if (!alreadyEvicted && newlyEvicted) {
      fired = true;
      throw new Error('#863 injected crash after durable member eviction');
    }
    return out;
  }) as SchedStore['withLock'];
  return {
    restart: () => {
      h.store.withLock = original;
    },
  };
}

/** How many times a batch member was dispatched — one `sched-dispatch` preamble per spawn. */
function memberDispatchCount(h: BatchHarness, batchId: string, index: number, issue: number) {
  const log = batchMemberLogPath(h.store.runsDir, batchId, index, issue);
  if (!fs.existsSync(log)) return 0;
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => parsePreambleLine(l) !== null).length;
}

describe('#844 item 1: a member slot release and its eviction commit in ONE write', () => {
  it('#863: a post-eviction pre-telemetry crash loses the row rather than duplicating it on restart', async () => {
    const repo = scratchRepo();
    const id = 'b-863-run-log';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--die-members=881'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 881, mode: 'slot', batch: id, anchor: 880, tier: 'mid' },
      { issue: 882, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(
      h,
      id,
      () => findBatch(h.state(), id)?.status === 'executing' && batchSlotPid(h, id) !== undefined
    );
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterMemberEviction(h, id, 881);
    expect(() => h.tick()).toThrow('#863 injected crash');
    crash.restart();
    h.tick();

    // The eviction is durable, so restart continues with member 2 without
    // revisiting member 1. This intentionally loses its telemetry row rather
    // than risking an append-only runs.jsonl double count.
    expect(findBatch(h.state(), id)?.evictions.map((e) => e.issue)).toContain(881);
    const runsLog = path.join(h.homeDir, '.dossier', 'runs.jsonl');
    const runs = fs.existsSync(runsLog)
      ? fs
          .readFileSync(runsLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.unit === 'issue:881')
      : [];
    expect(runs).toHaveLength(0);
  }, 60_000);

  it('serial: a crash right after the release write leaves the member evicted with its slot released, and it is never respawned', async () => {
    const repo = scratchRepo();
    const id = 'b-844-crash';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--die-members=881'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 881, mode: 'slot', batch: id, anchor: 880, tier: 'mid' },
      { issue: 882, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}`);
    try {
      h.tick();
    } catch {
      // the injected crash — the engine "died" mid-tick
    }
    crash.restart();
    expect(crash.fired()).toBe(true);

    // What the dead engine left on disk: the slot is released AND the member
    // is already evicted — never one without the other.
    const after = h.state();
    expect(after.slots.some((s) => s.unit === `batch:${id}`)).toBe(false);
    expect(findBatch(after, id)?.evictions.map((e) => [e.issue, e.reason])).toEqual([
      [881, 'agent-exited-unverified'],
    ]);
    expect(after.entries.find((e) => e.issue === 881)?.status).toBe('evicted');

    // The restarted engine continues past it — the wedge arm never respawns it.
    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 881)).toBe(1);
    expect(
      h.deps.journal
        .read()
        .filter((e) => e.event === 'member-advance-recovered')
        .map((e) => e.issue)
    ).toEqual([881]);
    expect(findBatch(h.state(), id)?.ranges.map((r) => r.issue)).toEqual([882]);
  }, 60_000);

  it('parallel: the same crash leaves the member evicted with its own slot released, and it is never respawned', async () => {
    const repo = scratchRepo();
    const id = 'b-844-par';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--die-members=883'],
      { maxSlots: 3, parallel: true }
    );
    h.enqueue([
      { issue: 883, mode: 'slot', batch: id, anchor: 880, tier: 'mid' },
      { issue: 884, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, () =>
      memberSlots(h, id).some((s) => s.unit === `batch:${id}#883` && s.pid !== null)
    );
    expect(await waitAllDead(h, memberPids(h, id))).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}#883`);
    try {
      h.tick();
    } catch {
      // the injected crash
    }
    crash.restart();
    expect(crash.fired()).toBe(true);

    const after = h.state();
    expect(after.slots.some((s) => s.unit === `batch:${id}#883`)).toBe(false);
    expect(findBatch(after, id)?.evictions.map((e) => e.issue)).toEqual([883]);
    // The run's `evicted` status landed in the same write — never a slotless `running` run.
    expect(findBatch(after, id)?.member_runs.find((r) => r.issue === 883)?.status).toBe('evicted');

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 883)).toBe(1);
    expect(findBatch(h.state(), id)?.ranges.map((r) => r.issue)).toEqual([884]);
  }, 60_000);
});

describe('#864: blocked and wrong-procedure eviction rails commit their slot release atomically', () => {
  it('a self-reported hand-back is parked with its slot released at the crash point and is not redispatched', async () => {
    const repo = scratchRepo();
    const id = 'b-864-blocked';
    const h = batchHarness(repo, ['--mode=batch', '--evict-members=8641'], { maxSlots: 1 });
    h.enqueue([
      { issue: 8641, mode: 'slot', batch: id, anchor: 8640, tier: 'mid' },
      { issue: 8642, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}`);
    expect(() => h.tick()).toThrow('#844 injected crash');
    crash.restart();

    expect(h.state().slots.some((s) => s.unit === `batch:${id}`)).toBe(false);
    expect(h.state().entries.find((e) => e.issue === 8641)).toMatchObject({
      status: 'handed-back',
      reason: 'test-failures',
    });

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 8641)).toBe(1);
  }, 60_000);

  it('a repeated wrong procedure after its re-prompt is evicted with its slot released and is not redispatched', async () => {
    const repo = scratchRepo();
    const id = 'b-864-wrong';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--wrong-procedure-members=8643', '--wrong-procedure-always=1'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 8643, mode: 'slot', batch: id, anchor: 8640, tier: 'mid' },
      { issue: 8644, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(
      h,
      id,
      (b) =>
        b.reprompted_members.some((member) => member.issue === 8643) &&
        batchSlotPid(h, id) !== undefined
    );
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}`);
    expect(() => h.tick()).toThrow('#844 injected crash');
    crash.restart();

    expect(h.state().slots.some((s) => s.unit === `batch:${id}`)).toBe(false);
    expect(h.state().entries.find((e) => e.issue === 8643)?.status).toBe('evicted');
    expect(findBatch(h.state(), id)?.evictions.map((e) => [e.issue, e.reason])).toEqual([
      [8643, 'wrong-procedure'],
    ]);

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 8643)).toBe(2);
  }, 60_000);

  it('a wrong procedure that already shipped is evicted with its slot released and is not redispatched', async () => {
    const repo = scratchRepo();
    const id = 'b-864-shipped';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--wrong-procedure-members=8645', '--wrong-procedure-shipped=8646'],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 8645, mode: 'slot', batch: id, anchor: 8640, tier: 'mid' },
      { issue: 8647, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}`);
    expect(() => h.tick()).toThrow('#844 injected crash');
    crash.restart();

    expect(h.state().slots.some((s) => s.unit === `batch:${id}`)).toBe(false);
    expect(h.state().entries.find((e) => e.issue === 8645)?.status).toBe('evicted');
    expect(findBatch(h.state(), id)?.evictions.map((e) => [e.issue, e.reason])).toEqual([
      [8645, 'wrong-procedure-shipped'],
    ]);

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 8645)).toBe(1);
  }, 60_000);
});

describe('#844 item 1: crash recovery finishes what the eviction would have done', () => {
  it('serial: an eviction that tripped the dissolve threshold, then crashed before pass 2, dissolves on restart instead of advancing', async () => {
    const repo = scratchRepo();
    const id = 'b-844-dissolve';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--die-members=887'],
      { maxSlots: 1 }
    );
    // Threshold 0: the first eviction trips the dissolve.
    h.config.dissolve_policy = { fraction: 0, min_evictions_before_dissolve: 0 };
    h.enqueue([
      { issue: 887, mode: 'slot', batch: id, anchor: 880, tier: 'mid' },
      { issue: 888, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    expect(await waitUntilDead(h.spawnDeps, batchSlotPid(h, id) as number)).toBe(true);

    const crash = crashAfterSlotRelease(h, `batch:${id}`);
    try {
      h.tick();
    } catch {
      // the injected crash, between the eviction's write and its dissolve
    }
    crash.restart();
    expect(crash.fired()).toBe(true);
    expect(findBatch(h.state(), id)?.status).toBe('executing');

    h.tick();
    const events = h.deps.journal.read();
    const recovered = events.find((e) => e.event === 'member-advance-recovered');
    expect([recovered?.issue, recovered?.reason]).toEqual([887, 'agent-exited-unverified']);
    expect(['dissolving', 'dissolved']).toContain(findBatch(h.state(), id)?.status);
    // Neither the evicted member nor the next one was dispatched again.
    expect(memberDispatchCount(h, id, 1, 887)).toBe(1);
    expect(memberDispatchCount(h, id, 2, 888)).toBe(0);
  }, 60_000);
});

describe('#844 item 2: a member agent that ignores SIGTERM is SIGKILLed after the bound', () => {
  it.skipIf(process.platform !== 'linux')(
    '#1244 a real zombie past both kill bounds never blocks agent-unkillable and is reaped',
    async () => {
      const repo = scratchRepo();
      const id = 'b-1244-zombie';
      const h = batchHarness(
        repo,
        ['--mode=batch', '--commit-file=f-{issue}.txt', '--wrong-procedure-members=12441'],
        { maxSlots: 1 }
      );
      h.enqueue([{ issue: 12441, mode: 'slot', batch: id, anchor: 12440, tier: 'mid' }]);
      await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
      const slot = h.state().slots.find((s) => s.unit === `batch:${id}`);
      if (!slot?.pid) throw new Error('missing member slot');
      expect(await waitUntilDead(h.spawnDeps, slot.pid)).toBe(true);
      const pid = h.spawnDeps.spawn(
        [process.execPath, '-e', 'process.exit(0)'],
        '',
        path.join(h.store.runsDir, 'zombie.log')
      );
      const start = h.spawnDeps.processStart(pid);
      const pastBound = Date.now() - KILL_ESCALATION_MS - 1_000;
      h.store.withLock((state) => ({
        state: patchSlot(state, slot.id, {
          pid,
          pid_start: start,
          spawned_at: new Date(pastBound - 2_000).toISOString(),
          kill_sent_at: new Date(pastBound - 1_000).toISOString(),
          kill_escalated_at: new Date(pastBound).toISOString(),
        }),
        result: undefined,
      }));
      const signals: number[] = [];
      h.deps.spawnDeps = {
        ...h.spawnDeps,
        kill: (...args) => {
          signals.push(args[0]);
          return h.spawnDeps.kill(...args);
        },
      };
      try {
        const deadline = Date.now() + 5_000;
        while (procStatFields(pid)?.[0] !== 'Z' && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        expect(procStatFields(pid)?.[0]).toBe('Z');
        expect(() => process.kill(pid, 0)).not.toThrow();
        h.tick();
        expect(findBatch(h.state(), id)?.blocked_reason).toBeNull();
        expect(findBatch(h.state(), id)?.reprompted_members.map((m) => m.issue)).toEqual([12441]);
        expect(signals).not.toContain(pid);
        expect(
          h.deps.journal
            .read()
            .filter(
              (event) =>
                event.event === 'kill-ineffective' ||
                (event.event === 'batch-blocked' && event.detail === 'agent-unkillable')
            )
        ).toEqual([]);
        for (let n = 0; n < 100 && procStatFields(pid) !== null; n++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(procStatFields(pid)).toBeNull();
        await tickUntil(h, id, (batch) => batch.status === 'awaiting-merge');
      } finally {
        h.spawnDeps.kill(pid, start ?? undefined, 'SIGKILL');
      }
    },
    60_000
  );

  it('#862: blocks once when a stubbed agent remains alive after SIGKILL', async () => {
    const repo = scratchRepo();
    const id = 'b-862-unkillable';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--wrong-procedure-members=8621'],
      { maxSlots: 1 }
    );
    h.enqueue([{ issue: 8621, mode: 'slot', batch: id, anchor: 8620, tier: 'mid' }]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    const slot = h.state().slots.find((candidate) => candidate.unit === `batch:${id}`);
    if (!slot) throw new Error('#862 test: no batch slot');
    expect(await waitUntil(() => fs.existsSync(path.join(h.truthDir, '8621.json')))).toBe(true);
    h.deps.spawnDeps = { ...h.spawnDeps, isAlive: () => true, kill: () => true };
    const pastBound = Date.now() - KILL_ESCALATION_MS - 1_000;
    h.store.withLock((s) => ({
      state: patchSlot(s, slot.id, {
        spawned_at: new Date(pastBound - 1_000).toISOString(),
        kill_sent_at: new Date(pastBound).toISOString(),
      }),
      result: undefined,
    }));
    h.tick();
    h.store.withLock((s) => ({
      state: patchSlot(s, slot.id, { kill_escalated_at: new Date(pastBound).toISOString() }),
      result: undefined,
    }));
    h.tick();
    h.tick();
    const ineffective = h.deps.journal.read().filter((event) => event.event === 'kill-ineffective');
    expect(ineffective.map((event) => [event.issue, event.pid, event.slot])).toEqual([
      [8621, slot.pid, slot.id],
    ]);
    expect(findBatch(h.state(), id)?.blocked_reason).toBe('agent-unkillable');
    // Crash-prefix recovery: a previous image saved the ineffective stamp
    // but died before persisting the batch block. The next tick completes it.
    h.store.withLock((state) => ({
      state: transitionBatch(state, id, 'executing', { blocked_reason: null }),
      result: undefined,
    }));
    h.tick();
    expect(findBatch(h.state(), id)?.blocked_reason).toBe('agent-unkillable');
    expect(
      h.deps.journal.read().filter((event) => event.event === 'kill-ineffective')
    ).toHaveLength(1);
    const blocked = h.state();
    expect(() => resumeUnkillableBatch(h.store, h.deps.spawnDeps, id)).toThrow('still has live');
    expect(h.state()).toEqual(blocked);
    // The real agent already exited; remove the artificial unkillable stub.
    expect(await waitUntilDead(h.spawnDeps, slot.pid as number)).toBe(true);
    expect(resumeUnkillableBatch(h.store, h.spawnDeps, id).outcome).toBe('resumed');
    const resumed = findBatch(h.state(), id);
    expect(resumed).toEqual({
      ...findBatch(blocked, id),
      status: 'executing',
      blocked_reason: null,
      updated_at: resumed?.updated_at,
    });
    expect(h.state().entries).toEqual(blocked.entries);
    expect(h.state().slots).toEqual(blocked.slots);
    h.deps.spawnDeps = h.spawnDeps;
    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    expect(memberDispatchCount(h, id, 1, 8621)).toBe(2); // one permitted wrong-procedure re-prompt
  }, 60_000);

  it('the wrong-procedure wait escalates to SIGKILL once past KILL_ESCALATION_MS, journals it once, then re-prompts', async () => {
    const repo = scratchRepo();
    const id = 'b-844-kill';
    const h = batchHarness(
      repo,
      [
        '--mode=batch',
        '--commit-file=f-{issue}.txt',
        '--wrong-procedure-members=885',
        '--ignore-sigterm-members=885',
      ],
      { maxSlots: 1 }
    );
    h.enqueue([
      { issue: 885, mode: 'slot', batch: id, anchor: 880, tier: 'mid' },
      { issue: 886, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    await tickUntil(h, id, (b) => b.status === 'executing' && batchSlotPid(h, id) !== undefined);
    const pid = batchSlotPid(h, id) as number;
    expect(await waitUntil(() => fs.existsSync(path.join(h.truthDir, '885.json')))).toBe(true);
    // Let the fake install its SIGTERM handler (it does so right after posting).
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Within the bound: SIGTERM only — ignored — and the decision waits.
    h.tick();
    h.tick();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.spawnDeps.isAlive(pid)).toBe(true);
    expect(findBatch(h.state(), id)?.reprompted_members).toEqual([]);
    const slot = h.state().slots.find((s) => s.unit === `batch:${id}`);
    if (!slot) throw new Error('#844 test: no batch slot');
    expect(typeof slot.kill_sent_at).toBe('string');
    expect(slot.kill_escalated_at).toBeNull();
    const stopRequests = h.deps.journal.read().filter((e) => e.event === 'member-stop-requested');
    expect(stopRequests.map((e) => [e.issue, e.pid])).toEqual([[885, pid]]);
    expect(stopRequests[0].reason).toBe('wrong-procedure');

    // A FUTURE stamp (clock step, hand edit) must not switch the escalation
    // off: it is replaced by a fresh one on the next tick.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    h.store.withLock((s) => ({
      state: patchSlot(s, slot.id, { kill_sent_at: future }),
      result: undefined,
    }));
    h.tick();
    const restamped = h.state().slots.find((s) => s.id === slot.id)?.kill_sent_at;
    expect(Date.parse(restamped as string)).toBeLessThanOrEqual(Date.now());

    // Past the bound (the first kill — and the dispatch it belongs to —
    // backdated rather than a real 2-minute wait).
    const pastBound = Date.now() - KILL_ESCALATION_MS - 1_000;
    h.store.withLock((s) => ({
      state: patchSlot(s, slot.id, {
        spawned_at: new Date(pastBound - 1_000).toISOString(),
        kill_sent_at: new Date(pastBound).toISOString(),
      }),
      result: undefined,
    }));
    h.tick();
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    h.tick();

    const escalations = h.deps.journal.read().filter((e) => e.event === 'kill-escalated');
    expect(escalations.map((e) => [e.issue, e.pid])).toEqual([[885, pid]]);

    // The wrong-procedure decision proceeds: re-prompted once, then it lands.
    await tickUntil(h, id, (b) => b.status === 'awaiting-merge');
    const batch = findBatch(h.state(), id);
    expect(batch?.reprompted_members.map((r) => r.issue)).toEqual([885]);
    expect(batch?.ranges.map((r) => r.issue)).toEqual([885, 886]);
  }, 60_000);

  it('a parallel member that posted review done is SIGKILLed before its worktree can be landed', async () => {
    const repo = scratchRepo();
    const id = 'b-861-kill';
    const h = batchHarness(
      repo,
      ['--mode=batch', '--commit-file=f-{issue}.txt', '--ignore-sigterm-after-review-members=8611'],
      { maxSlots: 2, parallel: true }
    );
    h.enqueue([
      { issue: 8611, mode: 'slot', batch: id, anchor: 8610, tier: 'mid' },
      { issue: 8612, mode: 'slot', batch: id, tier: 'mid' },
    ]);

    // This is deliberately opt-in: normal integration flows require every
    // member process to settle before ticking. This scenario proves that the
    // scheduler, not the harness, owns the intentionally live agent.
    await tickUntil(
      h,
      id,
      () =>
        memberSlots(h, id).some((slot) => slot.unit === `batch:${id}#8611` && slot.pid !== null),
      20,
      { allowLiveMemberProcesses: true }
    );
    const slot = memberSlots(h, id).find((candidate) => candidate.unit === `batch:${id}#8611`);
    if (!slot?.pid) throw new Error('#861 test: no live member slot');
    const pid = slot.pid;
    expect(await waitUntil(() => fs.existsSync(path.join(h.truthDir, '8611.json')))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The first reconciliation sends SIGTERM but must keep the member slot
    // and its worktree intact while the agent ignores it.
    h.tick();
    expect(h.spawnDeps.isAlive(pid)).toBe(true);
    expect(
      h.deps.journal
        .read()
        .find((event) => event.event === 'member-stop-requested' && event.issue === 8611)?.reason
    ).toBe('member-complete');
    expect(findBatch(h.state(), id)?.member_runs.find((run) => run.issue === 8611)?.status).toBe(
      'running'
    );

    const pastBound = Date.now() - KILL_ESCALATION_MS - 1_000;
    h.store.withLock((state) => ({
      state: patchSlot(state, slot.id, {
        spawned_at: new Date(pastBound - 1_000).toISOString(),
        kill_sent_at: new Date(pastBound).toISOString(),
      }),
      result: undefined,
    }));
    h.tick();

    // SIGKILL and death are established before inspecting any worktree state.
    expect(await waitUntilDead(h.spawnDeps, pid)).toBe(true);
    expect(
      h.deps.journal
        .read()
        .filter((event) => event.event === 'kill-escalated')
        .map((event) => [event.issue, event.pid])
    ).toEqual([[8611, pid]]);

    h.tick();
    expect(findBatch(h.state(), id)?.member_runs.find((run) => run.issue === 8611)?.status).toBe(
      'landed'
    );
    await tickUntil(h, id, (batch) => batch.status === 'awaiting-merge');
  }, 60_000);
});

describe('#793: every aggregate-suite re-run carries the batch context (DOSSIER_BATCH_* must survive refactors)', () => {
  const at = new Date('2026-09-06T12:00:00.000Z');
  const WORKTREE = '/nonexistent/b-793-wt';
  const SHA = 'a'.repeat(40);

  /** A store seeded with a 2-member batch, plus deps whose suite runner records every (worktree, ctx). */
  function ctxHarness(
    batchId: string,
    suite: (calls: number) => SuiteResult,
    seed: (state: SchedState) => SchedState
  ) {
    const store = new SchedStore(tmpDir('sched-batch-ctx-'));
    const journal = new Journal(store.dir);
    const enqueued = enqueueEntries(
      store.load(),
      [
        { issue: 7931, mode: 'slot', batch: batchId, anchor: 7930, tier: 'mid' },
        { issue: 7932, mode: 'slot', batch: batchId, tier: 'mid' },
      ],
      at
    );
    const state = seed(
      patchBatch(
        transitionBatch(enqueued, batchId, 'executing', { executing_member: 2 }, at),
        batchId,
        { worktree: WORKTREE, branch: `batch/${batchId}` },
        at
      )
    );
    store.withLock(() => ({ state, result: undefined }));
    const suiteCalls: Array<[string, BatchSuiteContext | undefined]> = [];
    const config: SchedConfig = { max_slots: 1 };
    const deps: BatchDispatchDeps = {
      store,
      journal,
      groundTruth: stubGroundTruth({}),
      spawnDeps: {
        spawn: () => {
          throw new Error('must not spawn in this test');
        },
        kill: () => true,
        isAlive: () => false,
        processStart: () => null,
      },
      now: () => at,
      repoDir: store.dir,
      // `git show --name-only` names the member's file; every other git call is a no-op success.
      exec: (_file, args) => (args[0] === 'show' ? 'src/a.test.ts\n' : ''),
      runSuite: (worktree, ctx) => {
        suiteCalls.push([worktree, ctx]);
        return suite(suiteCalls.length);
      },
    };
    return {
      store,
      suiteCalls,
      tick: () => runBatchTick(deps, config, resolveDispatch(config)),
      expectedCtx: () => ({
        batchId,
        baseRef: `origin/${findBatch(store.load(), batchId)?.base_branch}`,
      }),
    };
  }

  it('the fix-slot re-check (reconcileFixSlot → safeSuite) passes { batchId, baseRef }', () => {
    const batchId = 'b-793-fix';
    const h = ctxHarness(
      batchId,
      () => ({ ok: true, failing: [] }),
      (s) => {
        let state = transitionBatch(s, batchId, 'validating', {}, at);
        state = transitionBatch(state, batchId, 'attributing', {}, at);
        state = transitionBatch(state, batchId, 'fixing', {}, at);
        state = patchBatch(
          state,
          batchId,
          {
            fix_attempts: [
              { issue: 7931, tier: 'mid', outcome: 'dispatched', at: at.toISOString() },
            ],
          },
          at
        );
        const assigned = assignToIdleSlot(state, `batch:${batchId}`, 'fix', at);
        return transitionSlot(
          assigned.state,
          assigned.slotId,
          'running',
          { pid: 4243, pid_start: null, phase: 'fixing' },
          at
        );
      }
    );

    h.tick(); // the fix agent is dead → the fix-slot re-check runs the suite

    expect(h.suiteCalls).toEqual([[WORKTREE, h.expectedCtx()]]);
    expect(findBatch(h.store.load(), batchId)?.status).toBe('reviewing'); // the green re-check was consumed
  });

  it('#912: a red fix attempt evicts the offender (fixing → validating → evicting) instead of blocking reconcile-error', () => {
    const batchId = 'b-912-red';
    const h = ctxHarness(
      batchId,
      // Red for the fix-slot re-check, green for the survivors' re-run after the eviction.
      (call) =>
        call === 1
          ? { ok: false, failing: [{ file: 'src/a.test.ts', name: 't', id: 'src/a.test.ts::t' }] }
          : { ok: true, failing: [] },
      (s) => {
        let state = transitionBatch(s, batchId, 'validating', {}, at);
        state = transitionBatch(state, batchId, 'attributing', {}, at);
        state = transitionBatch(state, batchId, 'fixing', {}, at);
        state = patchBatch(
          state,
          batchId,
          {
            fix_attempts: [
              { issue: 7931, tier: 'mid', outcome: 'dispatched', at: at.toISOString() },
            ],
            ranges: [
              { issue: 7931, from: SHA, to: SHA, commits: [SHA], positions: [0] },
            ] as SchedState['batches'][number]['ranges'],
          },
          at
        );
        const assigned = assignToIdleSlot(state, `batch:${batchId}`, 'fix', at);
        return transitionSlot(
          assigned.state,
          assigned.slotId,
          'running',
          { pid: 4243, pid_start: null, phase: 'fixing' },
          at
        );
      }
    );

    h.tick(); // fix agent dead → suite still red → resolve red → evict the offender

    const batch = findBatch(h.store.load(), batchId);
    expect(batch?.blocked_reason ?? null).toBeNull();
    expect(batch?.status).not.toBe('blocked');
    expect(batch?.evictions?.map((e) => e.issue)).toEqual([7931]);
  });

  it('the re-run inside recovery (recoveryDeps.runSuite, after an eviction) passes { batchId, baseRef }', () => {
    const batchId = 'b-793-evict';
    const h = ctxHarness(
      batchId,
      // Red for the validate gate, green for the survivors' re-run after the eviction.
      (call) =>
        call === 1
          ? { ok: false, failing: [{ file: 'src/a.test.ts', name: 't', id: 'src/a.test.ts::t' }] }
          : { ok: true, failing: [] },
      (s) => {
        const state = transitionBatch(s, batchId, 'validating', {}, at);
        return patchBatch(
          state,
          batchId,
          {
            // Member 7931 already spent its one fix attempt, so the offender is evicted directly.
            fix_attempts: [{ issue: 7931, tier: 'mid', outcome: 'red', at: at.toISOString() }],
            ranges: [
              { issue: 7931, from: SHA, to: SHA, commits: [SHA], positions: [0] },
            ] as SchedState['batches'][number]['ranges'],
          },
          at
        );
      }
    );

    h.tick(); // validate (call 1) → attribution → eviction → recovery re-run (call 2)

    expect(h.suiteCalls.length).toBeGreaterThanOrEqual(2);
    for (const [worktree, ctx] of h.suiteCalls) {
      expect(worktree).toBe(WORKTREE);
      expect(ctx).toEqual(h.expectedCtx());
    }
  });
});

/**
 * #815: make `batchExec` calls matching `shouldFail` return null (a failed
 * command) — `budget` times when given, else always. Returns how many were
 * failed.
 */
function failBatchExec(
  h: BatchHarness,
  shouldFail: (file: string, args: string[], cwd?: string) => boolean,
  budget = Number.POSITIVE_INFINITY
): { failed: () => number } {
  const original = h.deps.batchExec as ExecFn;
  let failed = 0;
  h.deps.batchExec = (file, args, cwd) => {
    if (failed < budget && shouldFail(file, args, cwd)) {
      failed++;
      return null;
    }
    return original(file, args, cwd);
  };
  return { failed: () => failed };
}

/** A push of the batch's integration branch (`git push origin -- batch/...`). */
const isIntegrationPush = (file: string, args: string[]) =>
  file === 'git' &&
  args[0] === 'push' &&
  args[1] === 'origin' &&
  args.at(-1)?.startsWith('batch/') === true;

describe('#815 item 2: a transient push failure while landing a parallel member is retried, not an operator round-trip', () => {
  it('two failed integration pushes are retried on later ticks and the batch still ships', async () => {
    const repo = scratchRepo();
    const id = 'b-815-retry';
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 3,
      parallel: true,
    });
    h.enqueue([
      { issue: 8151, mode: 'slot', batch: id, anchor: 8150, tier: 'mid' },
      { issue: 8152, mode: 'slot', batch: id, tier: 'mid' },
    ]);
    const flaky = failBatchExec(h, isIntegrationPush, 2);

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge', 30);

    expect(flaky.failed()).toBe(2);
    const events = h.deps.journal.read();
    expect(events.filter((e) => e.event === 'landing-retry')).toHaveLength(2);
    expect(findBatch(h.state(), id)?.blocked_reason ?? null).toBeNull();
    expect(findBatch(h.state(), id)?.ranges.map((r) => r.issue)).toEqual([8151, 8152]);
  }, 90_000);

  it('a push that never recovers blocks after MAX_LAND_PUSH_RETRIES retries, naming the push failure', async () => {
    const repo = scratchRepo();
    const id = 'b-815-block';
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 3,
      parallel: true,
    });
    h.enqueue([{ issue: 8161, mode: 'slot', batch: id, anchor: 8160, tier: 'mid' }]);
    failBatchExec(h, isIntegrationPush);

    await tickUntil(h, id, (b) => b.status === 'blocked', 30);

    expect(findBatch(h.state(), id)?.blocked_reason).toBe('landing-push-failed');
    expect(h.deps.journal.read().filter((e) => e.event === 'landing-retry')).toHaveLength(
      MAX_LAND_PUSH_RETRIES
    );
  }, 90_000);
});

describe('#815 item 1: crash between a member pool claim and its run record', () => {
  it('the retry takes over the orphaned claim instead of claiming a second tree and evicting the member', async () => {
    const repo = scratchRepo();
    const id = 'b-815-crash';
    const h = batchHarness(repo, ['--mode=batch', '--commit-file=f-{issue}.txt'], {
      maxSlots: 3,
      parallel: true,
    });
    // A pool that hands out a tree already on the requested branch, at a path
    // the scheduler cannot re-derive — exactly what `worktree-pool claim` does.
    const claimed: string[] = [];
    const pool = tmpDir('sched-815-pool-');
    const original = h.deps.batchExec as ExecFn;
    h.deps.batchExec = (file, args, cwd) => {
      if (file === 'npx' && args[2] === 'claim' && args[6]?.includes('-m')) {
        const branch = args[6] as string;
        const dir = path.join(pool, branch.replaceAll('/', '-'));
        try {
          execFileSync('git', ['worktree', 'add', '-b', branch, dir, 'main'], {
            cwd: repo,
            stdio: 'ignore',
          });
        } catch {
          return null; // the branch is already checked out somewhere — a real pool's `checkout -b` fails too
        }
        claimed.push(branch);
        return dir;
      }
      return original(file, args, cwd);
    };
    h.enqueue([{ issue: 8171, mode: 'slot', batch: id, anchor: 8170, tier: 'mid' }]);

    // The engine dies after the claim, before the write that records the run.
    const realWithLock = h.store.withLock.bind(h.store);
    h.store.withLock = (<T>(fn: Parameters<SchedStore['withLock']>[0]): T => {
      const b = findBatch(h.store.load(), id);
      if (claimed.length > 0 && b !== undefined && b.member_runs.length === 0) {
        throw new Error('#815 injected crash: claimed, run never recorded');
      }
      return realWithLock(fn) as T;
    }) as SchedStore['withLock'];
    expect(() => h.tick()).toThrow('#815 injected crash');
    h.store.withLock = realWithLock;
    expect(claimed).toHaveLength(1);
    expect(findBatch(h.state(), id)?.member_runs).toEqual([]);

    await tickUntil(h, id, (b) => b.status === 'awaiting-merge', 30);

    const batch = findBatch(h.state(), id);
    expect(claimed).toHaveLength(1); // the orphan was taken over, never a second claim
    expect(batch?.evictions).toEqual([]);
    expect(batch?.ranges.map((r) => r.issue)).toEqual([8171]);
    expect(h.deps.journal.read().some((e) => e.event === 'member-claim-reused')).toBe(true);
  }, 90_000);
});
