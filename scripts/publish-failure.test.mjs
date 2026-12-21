import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(new URL('../.github/workflows/publish-failure.yml', import.meta.url), 'utf8')
);

// github-script runs each body inside an async function, including top-level await.
function compile(job) {
  const steps = workflow.jobs[job].steps.filter((s) =>
    s.uses?.startsWith('actions/github-script@')
  );
  expect(steps).toHaveLength(1);
  const [step] = steps;
  return new Script(`(async () => {\n${step.with.script}\n})()`, { filename: job });
}

it('opens one tracking issue, comments on repeat failure, then closes it on recovery', async () => {
  const report = compile('report-failure');
  const resolve = compile('resolve-on-success');
  const title = workflow.env.TRACKING_TITLE;
  const repo = { owner: 'org', repo: 'project' };
  const run = {
    id: 1,
    name: 'Publish',
    run_number: 1,
    html_url: 'https://example.org/run/1',
    head_sha: 'abc1234',
  };
  const issues = {
    listForRepo: vi
      .fn()
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValue({ data: [{ number: 42, title }] }),
    create: vi.fn().mockResolvedValue({ data: { number: 42 } }),
    createComment: vi.fn(),
    update: vi.fn(),
  };
  const actions = {
    listJobsForWorkflowRun: async () => ({
      data: { jobs: [{ name: 'publish', conclusion: 'failure' }] },
    }),
  };
  const sandbox = {
    github: { rest: { issues, actions } },
    context: { repo, payload: { workflow_run: run } },
    process: { env: workflow.env },
    core: { info: vi.fn() },
  };

  await report.runInNewContext(sandbox);
  expect(issues.create).toHaveBeenCalledWith({
    ...repo,
    title,
    body: expect.stringContaining(run.html_url),
  });
  await report.runInNewContext(sandbox);
  expect(issues.create).toHaveBeenCalledTimes(1);
  expect(issues.createComment).toHaveBeenCalledWith({
    ...repo,
    issue_number: 42,
    body: expect.stringContaining('**publish**'),
  });
  expect(issues.update).not.toHaveBeenCalled();
  await resolve.runInNewContext(sandbox);
  expect(issues.createComment).toHaveBeenLastCalledWith({
    ...repo,
    issue_number: 42,
    body: expect.stringContaining('Recovered'),
  });
  expect(issues.update).toHaveBeenCalledWith({ ...repo, issue_number: 42, state: 'closed' });
});
