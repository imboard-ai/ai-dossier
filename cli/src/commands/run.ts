import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeDryRun, type ParsedDossier, parseDossierContent } from '@ai-dossier/core';
import type { Command } from 'commander';
import {
  cachedContentPath,
  parseMaxAgeOption,
  type ResolutionSource,
  resolveCachedVersion,
  writeCachedContent,
} from '../cache-resolver';
import {
  codexChildEnvironment,
  codexRunContext,
  requiredClaudeTools,
  statedClaudeRequirement,
} from '../codex-context';
import { runHeadlessCodex } from '../codex-exec';
import * as config from '../config';
import { buildPlanFile, renderDryRun } from '../dry-run-render';
import {
  type AgentExitError,
  type AgentRunUsage,
  buildLlmCommand,
  detectLlm,
  detectNestedHost,
  downloadUrlToTempFile,
  parseAgentUsage,
  parseOpenCodeUsage,
  printRegistryNotFoundError,
  runVerification,
} from '../helpers';
import { multiRegistryGetContent } from '../multi-registry';
import { parseNameVersion } from '../registry-client';
import { askYesNo, decideRiskConfirmation } from '../risk-prompt';
import { appendRunLog, type RunLogEntry } from '../run-log';
import { detectHostSession } from '../usage/host-session';

/**
 * spawnSync's default 1MB maxBuffer kills a headless child whose JSON result
 * exceeds it (claude emits the whole result as one blob), so give captured
 * headless stdout a generous, still-bounded cap.
 */
const HEADLESS_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export function registerRunCommand(program: Command): void {
  program
    .command('run')
    .description(
      'Verify, audit, and execute dossier. Registry names are resolved across all configured registries.'
    )
    .argument('<file>', 'Dossier file, URL, or registry name to run')
    .option('--llm <name>', 'LLM to use (claude-code, opencode, codex, auto)')
    .option('--headless', 'Run in headless mode (non-interactive, for CI/CD)')
    .option('--model <name>', 'Model alias/name (forwarded to the selected agent as --model)')
    .option(
      '--budget <usd>',
      'Max USD budget (headless only; claude only — opencode has no equivalent)',
      parseFloat
    )
    .option(
      '--permission-mode <mode>',
      'Permission mode (headless only; claude only — opencode permissions live in opencode.json)'
    )
    .option(
      '--allowed-tools <list>',
      'Comma- or space-separated allowed tools (headless only; claude only — opencode tool access lives in opencode.json)'
    )
    .option(
      '--dry-run',
      'Show a static preview (files, commands, network, env, risk score) without executing'
    )
    .option('--plan-out <file>', 'With --dry-run: also write the plan as JSON to <file>')
    .option('--force', 'Skip the high-risk confirmation prompt')
    .option('--no-prompt', "Don't ask for confirmation")
    .option('--fresh', 'Skip cache, fetch fresh from registry')
    .option('--pull', 'Update cache before running')
    .option(
      '--max-age <seconds>',
      'Max age of cached version resolution before re-checking the registry (default: 300, 0 = always check)'
    )
    .option('--skip-checksum', 'Skip checksum verification (DANGEROUS)')
    .option('--skip-all-checks', 'Skip ALL verifications (VERY DANGEROUS)')
    .action(
      async (
        file: string,
        options: {
          llm?: string;
          headless?: boolean;
          model?: string;
          budget?: number;
          permissionMode?: string;
          allowedTools?: string;
          dryRun?: boolean;
          planOut?: string;
          force?: boolean;
          prompt?: boolean;
          fresh?: boolean;
          pull?: boolean;
          maxAge?: string;
          skipChecksum?: boolean;
          skipAllChecks?: boolean;
        }
      ) => {
        if (options.planOut && !options.dryRun) {
          console.error('Error: --plan-out requires --dry-run');
          process.exit(1);
        }
        // Run-log duration includes agent selection, resolution, and verification.
        const startTime = Date.now();
        const codexContext = codexRunContext();
        const inCodex = codexContext.launched || codexContext.threadId !== null;
        const codexHandoff = inCodex && options.llm === undefined;
        const handoffContent = codexHandoff && !options.dryRun;
        const llmOption = codexHandoff
          ? 'codex'
          : options.llm || (config.getConfig('defaultLlm') as string | undefined) || 'auto';
        if (llmOption === 'codex') {
          if (codexContext.launched && !codexHandoff && !options.dryRun) {
            console.error(
              'Error: this workflow already launched a Codex session. Omit --llm to use that session.'
            );
            process.exit(2);
          }
          const unsupportedFlags = [
            options.budget !== undefined ? '--budget' : null,
            options.permissionMode !== undefined ? '--permission-mode' : null,
            options.allowedTools !== undefined ? '--allowed-tools' : null,
            codexHandoff && options.model !== undefined ? '--model' : null,
            codexHandoff && options.headless ? '--headless' : null,
            codexHandoff && options.skipChecksum ? '--skip-checksum' : null,
            codexHandoff && options.skipAllChecks ? '--skip-all-checks' : null,
          ].filter((flag) => flag !== null);
          if (unsupportedFlags.length > 0) {
            const mode = codexHandoff ? 'a Codex session handoff' : '--llm codex';
            console.error(`Error: ${mode} does not support ${unsupportedFlags.join(', ')}`);
            process.exit(2);
          }
        }
        let resolvedFile = file;
        const isUrl = file.startsWith('http://') || file.startsWith('https://');
        const isLocalFile = !isUrl && fs.existsSync(path.resolve(file));
        const nestedHost = inCodex ? null : detectNestedHost();
        // Keep the legacy shortcut for existing Claude Code and OpenCode callers.
        const isNested = nestedHost !== null && llmOption !== 'codex';
        const report = handoffContent ? console.error : console.log;
        const log = isNested ? console.error : report;
        const passthrough = {
          model: options.model,
          budget: options.budget,
          permissionMode: options.permissionMode,
          allowedTools: options.allowedTools,
        };

        const runContext = {
          dossierArg: file,
          resolvedVersion: 'unknown',
          source: 'local' as 'cache' | 'registry' | 'local' | 'url',
          registry: undefined as string | undefined,
          resolutionSource: undefined as
            | 'cache'
            | 'registry'
            | 'stale-cache'
            | 'pinned'
            | undefined,
        };

        // If not a URL or local file, treat as a registry name
        if (!isUrl && !isLocalFile) {
          const [dossierName, pinnedVersion] = parseNameVersion(file);

          // resolvedVersion starts as pinnedVersion (string | null); when null, the
          // resolver below populates it. After that block it's guaranteed non-null.
          let resolvedVersion: string | null = pinnedVersion;
          let resolvedRegistry: string | undefined;
          // `'pinned'` is added locally for name@version requests that bypass the resolver.
          let resolutionSource: ResolutionSource | 'pinned' = 'pinned';

          // For versionless requests: resolve which version to use via the TTL'd resolver.
          // Pinned versions skip resolution — they're content-addressable.
          if (!pinnedVersion) {
            let maxAgeSeconds: number | undefined;
            try {
              maxAgeSeconds = parseMaxAgeOption(options.maxAge);
            } catch (err: unknown) {
              console.error(`\n❌ ${(err as Error).message}\n`);
              process.exit(1);
            }
            try {
              const resolved = await resolveCachedVersion(dossierName, {
                fresh: options.fresh || options.pull,
                maxAgeSeconds,
              });
              resolvedVersion = resolved.version;
              resolvedRegistry = resolved.registry;
              resolutionSource = resolved.source;
            } catch (err: unknown) {
              console.error(`\n❌ ${(err as Error).message}\n`);
              process.exit(1);
            }
          }

          const contentFile = cachedContentPath(dossierName, resolvedVersion as string);
          const haveCachedContent = !options.fresh && !options.pull && fs.existsSync(contentFile);

          runContext.resolutionSource = resolutionSource;

          if (haveCachedContent) {
            resolvedFile = contentFile;
            runContext.source = 'cache';
            runContext.resolvedVersion = resolvedVersion as string;
            runContext.registry = resolvedRegistry;
            // Make the resolution path explicit so users can tell:
            //   - "cache hit, fresh resolution" (resolver hit registry, content already on disk)
            //   - "cache hit, TTL'd resolution" (resolver served from resolution cache)
            //   - "cache hit, STALE resolution" (registry was unreachable; resolver fell back)
            //   - "pinned version" (no resolution involved)
            let suffix = '';
            if (resolutionSource === 'stale-cache') {
              suffix = ' (version resolution is STALE — registry was unreachable)';
            } else if (resolutionSource === 'cache') {
              suffix = ' (version resolution from TTL cache; pass --max-age 0 to recheck)';
            } else if (resolutionSource === 'registry') {
              suffix = ' (version freshly resolved from registry)';
            }
            log(`📦 Using cached: ${dossierName}@${resolvedVersion}${suffix}\n`);
          } else {
            try {
              const { result, errors: contentErrors } = await multiRegistryGetContent(
                dossierName,
                resolvedVersion
              );
              if (!result) {
                printRegistryNotFoundError(file, contentErrors);
                process.exit(1);
              }

              if (!options.fresh) {
                writeCachedContent(
                  dossierName,
                  resolvedVersion as string,
                  result.content,
                  result._registry,
                  { throwOnError: true }
                );
                resolvedFile = contentFile;
                // "Refreshed" earlier was misleading: resolver served from cache, but the *content*
                // was newly downloaded. Be explicit about both axes.
                if (resolutionSource === 'cache') {
                  log(
                    `📥 Fetched content for ${dossierName}@${resolvedVersion} (version resolution from TTL cache)\n`
                  );
                } else {
                  log(`📥 Fetched: ${dossierName}@${resolvedVersion}\n`);
                }
              } else {
                const tmpFile = path.join(os.tmpdir(), `dossier-${Date.now()}.ds.md`);
                fs.writeFileSync(tmpFile, result.content, 'utf8');
                resolvedFile = tmpFile;
                log(`📥 Fetched: ${dossierName}@${resolvedVersion} (not cached)\n`);
              }
              runContext.source = 'registry';
              runContext.resolvedVersion = resolvedVersion as string;
              runContext.registry = result._registry;
            } catch (err: unknown) {
              const e = err as { statusCode?: number; message: string };
              if (e.statusCode === 404) {
                console.error(`\n❌ Not found: ${file}`);
                console.error('   Not a local file and not found in registry\n');
              } else {
                console.error(`\n❌ Failed to fetch: ${e.message}\n`);
              }
              process.exit(1);
            }
          }
        }

        // If resolvedFile is still a URL, download it first
        if (resolvedFile.startsWith('http://') || resolvedFile.startsWith('https://')) {
          runContext.source = 'url';
          try {
            resolvedFile = downloadUrlToTempFile(resolvedFile);
          } catch (err: unknown) {
            console.error(`\n❌ Failed to download: ${(err as Error).message}\n`);
            process.exit(1);
          }
        }

        // TOCTOU mitigation: read the file once and create a private copy.
        // This prevents an attacker from swapping the file between verification
        // and execution (threat T13).
        let dossierContent: string;
        try {
          dossierContent = fs.readFileSync(path.resolve(resolvedFile), 'utf8');
        } catch (err: unknown) {
          console.error(`\n❌ Failed to read dossier: ${(err as Error).message}\n`);
          process.exit(1);
        }

        const secureTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dossier-run-'));
        const secureTmpFile = path.join(secureTmpDir, path.basename(resolvedFile));
        fs.writeFileSync(secureTmpFile, dossierContent, { mode: 0o600 });
        resolvedFile = secureTmpFile;

        const cleanupSecureTmp = () => {
          try {
            fs.unlinkSync(secureTmpFile);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              process.stderr.write(
                `Warning: failed to clean up secure temp file: ${String((err as Error).message || err)}\n`
              );
            }
          }
          try {
            fs.rmdirSync(secureTmpDir);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              process.stderr.write(
                `Warning: failed to clean up secure temp dir: ${String((err as Error).message || err)}\n`
              );
            }
          }
        };

        // Append the run-log entry at each exit point with the run's outcome
        // (duration, spawned command, exit code, usage) — #458. Null-defaults
        // every unavailable field; overrides supplied by the caller. The
        // verification/nested defaults assume post-verification exits — early
        // exits must override them.
        const finishRunLog = (extra: Partial<RunLogEntry>): void => {
          // #769: record which host agent session invoked this run, and — for
          // the no-spawn path, where the host itself executes the dossier —
          // the host's resolved model, so the entry is attributable instead
          // of `model: null`. A spawned agent's own reported model (via
          // `usageLogFields` in `extra`) still wins below.
          const host = inCodex
            ? { agent: 'codex', session_id: codexContext.threadId, model: null }
            : detectHostSession();
          appendRunLog({
            timestamp: new Date().toISOString(),
            dossier: file,
            resolved_version: runContext.resolvedVersion,
            source: runContext.source,
            registry: runContext.registry,
            resolution_source: runContext.resolutionSource,
            verification: options.skipAllChecks ? 'skipped' : 'passed',
            llm: llmOption,
            user: `${process.env.USER || 'unknown'}@${os.hostname()}`,
            cwd: process.cwd(),
            nested: handoffContent,
            duration_ms: Date.now() - startTime,
            spawned_command: null,
            model: options.model ?? host.model ?? null,
            provider: null,
            exit_code: null,
            input_tokens: null,
            output_tokens: null,
            reasoning_tokens: null,
            steps: null,
            cache_creation_tokens: null,
            cache_read_tokens: null,
            total_cost_usd: null,
            cost_available: null,
            unit: null,
            session_id: host.session_id,
            agent: host.agent,
            ...extra,
          });
        };

        // Map parsed agent usage onto run-log fields; null when the agent did
        // not report usage (interactive mode, non-JSON output).
        const usageLogFields = (usage: AgentRunUsage | null) => ({
          model: usage?.model ?? options.model ?? null,
          provider: usage?.provider ?? null,
          input_tokens: usage?.input_tokens ?? null,
          output_tokens: usage?.output_tokens ?? null,
          reasoning_tokens: usage?.reasoning_tokens ?? null,
          steps: usage?.steps ?? null,
          cache_creation_tokens: usage?.cache_creation_tokens ?? null,
          cache_read_tokens: usage?.cache_read_tokens ?? null,
          total_cost_usd: usage?.total_cost_usd ?? null,
          cost_available: usage?.cost_available ?? null,
        });

        // Show metadata summary
        let parsedDossier: ParsedDossier | null = null;
        try {
          try {
            parsedDossier = parseDossierContent(dossierContent);
          } catch (err) {
            process.stderr.write(
              `Warning: failed to parse dossier metadata: ${(err as Error).message}\n`
            );
          }

          const fm = parsedDossier?.frontmatter;
          if (fm && (fm.title || fm.risk_level || fm.objective)) {
            log('📄 Dossier Summary:');
            if (fm.title) log(`   Title:      ${fm.title}`);
            if (fm.version) log(`   Version:    ${fm.version}`);
            if (fm.risk_level) log(`   Risk Level: ${fm.risk_level}`);
            if (fm.objective || fm.description) {
              const obj = (fm.objective || fm.description) as string;
              const snippet = obj.length > 100 ? `${obj.slice(0, 100)}...` : obj;
              log(`   Objective:  ${snippet}`);
            }
            log('');
          }
        } catch (err) {
          process.stderr.write(
            `Warning: failed to read dossier summary: ${(err as Error).message}\n`
          );
        }

        // Nested session detection (a dry-run only previews, so it never hands off the dossier)
        if (isNested && !options.dryRun) {
          console.error(`ℹ️  Running inside ${nestedHost} — outputting dossier content\n`);

          finishRunLog({ verification: 'nested-skip', nested: true, exit_code: 0 });

          process.stdout.write(dossierContent);
          cleanupSecureTmp();
          process.exit(0);
        }

        // `resolvedFile` is the private copy, which is deleted on exit. Name what the
        // user asked for instead, pinned to the version that was checked.
        const fromRegistry = runContext.source === 'registry' || runContext.source === 'cache';
        const source =
          fromRegistry && runContext.resolvedVersion
            ? {
                name: `${parseNameVersion(file)[0]}@${runContext.resolvedVersion}`,
                registry: true,
              }
            : { name: file, registry: fromRegistry };
        const result = await runVerification(resolvedFile, options, report, source);

        if (!result.passed) {
          report('❌ Verification failed - cannot execute\n');
          finishRunLog({ verification: 'failed', exit_code: 1 });
          cleanupSecureTmp();
          process.exit(1);
        }

        report('📝 Audit Log:');
        report('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        report(`   Timestamp:   ${new Date().toISOString()}`);
        report(`   Dossier:     ${file}`);
        report(`   User:        ${process.env.USER}@${os.hostname()}`);
        report(`   LLM:         ${llmOption}`);
        report('   Action:      RUN');
        report('   Status:      VERIFIED');
        report('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

        // High-risk dossiers: show what they declare and ask first. Never blocks a
        // non-interactive session (CI, pipes) or an explicit --force/--no-prompt.
        const riskFm = parsedDossier?.frontmatter;
        if (riskFm) {
          const decision = decideRiskConfirmation(
            riskFm,
            options,
            Boolean(process.stdin.isTTY && process.stdout.isTTY)
          );
          if (decision.action !== 'none') {
            report('⚠️  High-risk dossier');
            for (const line of decision.lines) report(`   ${line}`);
            report('');
            if (decision.action === 'proceed') {
              report(`   Continuing without confirmation (${decision.reason}).\n`);
            } else if (
              !(await askYesNo(
                'Continue? [y/N] ',
                handoffContent ? process.stderr : process.stdout
              ))
            ) {
              report('\n❌ Aborted - not executed (pass --force to skip this prompt)\n');
              finishRunLog({ exit_code: 1 });
              cleanupSecureTmp();
              process.exit(1);
            }
          }
        }

        if (llmOption === 'codex' && parsedDossier) {
          const unsupported = requiredClaudeTools(parsedDossier.frontmatter);
          if (unsupported.length > 0) {
            console.error(
              `Error: this dossier requires Claude Code tools unavailable in Codex: ${unsupported.join(', ')}. Use a Codex-compatible dossier or explicitly select --llm claude-code.`
            );
            finishRunLog({ exit_code: 2 });
            cleanupSecureTmp();
            process.exit(2);
          }
          const statedRequirement = statedClaudeRequirement(parsedDossier.body);
          if (statedRequirement) {
            console.error(
              `Warning: this dossier describes a Claude Code requirement (${statedRequirement}). Confirm a Codex equivalent before executing the dependent step.`
            );
          }
        }

        if (handoffContent) {
          console.error('ℹ️  Handing the verified dossier to the current Codex session.\n');
          finishRunLog({ exit_code: 0 });
          cleanupSecureTmp();
          process.stdout.write(dossierContent);
          return;
        }

        if (
          !options.headless &&
          (options.budget != null || options.permissionMode || options.allowedTools)
        ) {
          process.stderr.write(
            'Warning: --budget, --permission-mode, and --allowed-tools are forwarded to claude only, and only in headless mode; opencode ignores them entirely (configure permissions/tools in opencode.json).\n'
          );
        }

        if (options.dryRun) {
          console.log('🧪 DRY RUN MODE - No execution\n');
          console.log(`File: ${source.name}`);
          console.log(`LLM:  ${llmOption}\n`);

          let llmCommand: string | null =
            'Hand off the verified dossier to the current Codex session';
          if (!codexHandoff) {
            const llmToUse = detectLlm(llmOption, true);
            llmCommand = llmToUse
              ? (buildLlmCommand(llmToUse, resolvedFile, options.headless, passthrough)
                  ?.description ?? null)
              : null;
          }

          let exitCode = 0;
          try {
            const plan = analyzeDryRun(dossierContent);
            for (const line of renderDryRun(plan, llmCommand)) console.log(line);
            if (options.planOut) {
              const planFile = buildPlanFile(plan, {
                file: resolvedFile,
                llm: String(llmOption),
                command: llmCommand,
              });
              fs.writeFileSync(
                path.resolve(options.planOut),
                `${JSON.stringify(planFile, null, 2)}\n`
              );
              console.log(`\nPlan written to ${options.planOut}`);
            }
          } catch (err) {
            console.error(
              `Could not analyze dossier for dry-run: ${err instanceof Error ? err.message : String(err)}`
            );
            exitCode = 1;
          }
          console.log(
            exitCode === 0
              ? '\n✅ All verifications passed - ready to execute'
              : '\n❌ Dry-run analysis failed'
          );
          finishRunLog({ exit_code: exitCode });
          cleanupSecureTmp();
          process.exit(exitCode);
        }

        console.log('🤖 Executing Dossier...\n');

        const llmToUse = detectLlm(llmOption as string);
        if (!llmToUse) {
          finishRunLog({ exit_code: 2 });
          cleanupSecureTmp();
          process.exit(2);
        }

        const descriptor = buildLlmCommand(llmToUse, resolvedFile, options.headless, passthrough);
        if (!descriptor) {
          console.log(`❌ Unknown LLM: ${llmToUse}\n`);
          console.log('Supported: claude-code, opencode, codex, auto\n');
          finishRunLog({ exit_code: 2 });
          cleanupSecureTmp();
          process.exit(2);
        }

        // Descriptors carrying prompts provide a redacted command for runs.jsonl.
        const spawnedCommand =
          descriptor.commandForLog ?? [descriptor.cmd, ...descriptor.args].join(' ');

        try {
          const mode = options.headless ? 'headless' : 'interactive';
          const isOpencode = descriptor.agent === 'opencode';
          if (descriptor.agent === 'codex' && !options.headless && dossierContent.includes('\0')) {
            // Node would include the offending argument in its validation error.
            throw new Error('The Codex prompt contains a null byte');
          }
          console.log(`   Mode: ${mode}`);
          console.log(`   Executing: ${descriptor.description}\n`);
          const completeRun = (usage: AgentRunUsage | null) => {
            console.log('\n✅ Execution completed');
            finishRunLog({
              llm: llmToUse,
              spawned_command: spawnedCommand,
              exit_code: 0,
              ...usageLogFields(usage),
            });
          };
          if (options.headless && descriptor.agent === 'codex') {
            const outcome = await runHeadlessCodex(
              descriptor.args,
              resolvedFile,
              codexChildEnvironment(true)
            );
            if ('cause' in outcome) {
              const exitError: AgentExitError = {
                __agentExit: true,
                status: outcome.status,
                signal: null,
                spawn_error: outcome.cause,
                usage: null,
              };
              throw exitError;
            }
            const { text, usage } = outcome;
            process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
            completeRun(usage);
            cleanupSecureTmp();
            return;
          }
          // Headless: capture stdout so the agent's usage report (claude
          // `--output-format json` blob / opencode `--format json` JSONL
          // events) can be mined; stderr still streams. maxBuffer is explicit
          // because spawnSync's 1MB default kills children whose JSON result
          // exceeds it. Interactive: the TUI owns the terminal — nothing to
          // capture.
          const agentEnv =
            descriptor.agent === 'codex' || inCodex
              ? codexChildEnvironment(descriptor.agent === 'codex')
              : undefined;
          const result = options.headless
            ? spawnSync(descriptor.cmd, descriptor.args, {
                stdio: ['pipe', 'pipe', 'inherit'],
                input: descriptor.stdin,
                maxBuffer: HEADLESS_MAX_BUFFER_BYTES,
                ...(agentEnv && { env: agentEnv }),
              })
            : spawnSync(descriptor.cmd, descriptor.args, {
                stdio: descriptor.stdin ? ['pipe', 'inherit', 'inherit'] : 'inherit',
                input: descriptor.stdin,
                ...(agentEnv && { env: agentEnv }),
              });
          // Normalize captured stdout to a string (spawnSync types it as
          // string | Buffer depending on the stdio configuration).
          const stdoutText =
            result.stdout == null
              ? undefined
              : typeof result.stdout === 'string'
                ? result.stdout
                : result.stdout.toString('utf8');
          // Usage parsing is agent-specific: claude emits one JSON blob,
          // opencode a JSONL event stream (#459).
          const usage = options.headless
            ? isOpencode
              ? parseOpenCodeUsage(stdoutText)
              : parseAgentUsage(stdoutText)
            : null;
          const expectedFormat = isOpencode
            ? 'an opencode JSONL event stream'
            : 'a claude JSON result';
          if (options.headless && stdoutText && usage === null) {
            process.stderr.write(
              `Warning: agent output was not ${expectedFormat} — usage/cost not recorded; raw output re-emitted\n`
            );
          } else if (options.headless && stdoutText && usage?.result_text === null) {
            process.stderr.write(
              `Warning: no result text found in ${expectedFormat} — raw output re-emitted\n`
            );
          }
          if (options.headless) {
            // Headless agents buffer their whole result (claude emits one JSON
            // blob; opencode one JSONL event stream); re-emit the agent's text
            // so headless consumers still see the output on stdout. Falls back
            // to raw stdout when unparseable.
            const text = usage?.result_text ?? stdoutText ?? '';
            if (text) {
              process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
            }
          }
          if (result.status !== 0) {
            let spawnError = result.error?.message ?? null;
            if (descriptor.agent === 'codex') {
              const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
              if (code === 'ENOENT') {
                spawnError =
                  'Codex executable not found. Install the Codex CLI and put codex on PATH.';
                if (process.platform === 'win32') {
                  // Node cannot spawn the codex.cmd script that npm installs on Windows.
                  spawnError +=
                    '\n   If `codex --version` works in this terminal, Codex is installed as a .cmd' +
                    ' script,\n   which Dossier cannot start. Install the skill and run it inside' +
                    ' Codex instead:\n   ai-dossier install-skill <name> --for codex';
                }
              } else if (code === 'E2BIG') {
                spawnError = 'The Codex prompt exceeds the operating system argument size limit.';
              }
            }
            const exitError: AgentExitError = {
              __agentExit: true,
              status: result.status,
              signal: result.signal ?? null,
              spawn_error: spawnError,
              usage,
            };
            throw exitError;
          }
          completeRun(usage);
        } catch (error: unknown) {
          console.log('\n❌ Execution failed');
          // Narrow on the discriminant — never duck-type on `status`, which
          // ordinary library errors can also carry.
          const exitError =
            error !== null && typeof error === 'object' && '__agentExit' in error
              ? (error as AgentExitError)
              : null;
          if (exitError) {
            const cause = exitError.spawn_error ?? exitError.signal;
            if (cause) {
              process.stderr.write(`   Cause: ${cause}\n`);
            }
          } else if (error instanceof Error && error.message) {
            process.stderr.write(`   Cause: ${error.message}\n`);
          }
          const status = exitError?.status ?? null;
          const usage = exitError?.usage ?? null;
          finishRunLog({
            llm: llmToUse,
            spawned_command: spawnedCommand,
            exit_code: status,
            spawn_error: exitError?.spawn_error ?? exitError?.signal ?? null,
            ...usageLogFields(usage),
          });
          cleanupSecureTmp();
          process.exit(status || 2);
        }
        cleanupSecureTmp();
      }
    );
}
