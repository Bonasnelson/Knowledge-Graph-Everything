import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
}

async function load(): Promise<{ workflow: Workflow; steps: Step[]; text: string }> {
  const text = await readFile(new URL('../examples/github-actions/kg-diff.yml', import.meta.url), 'utf8');
  const workflow = parse(text) as Workflow;
  return { workflow, steps: workflow.jobs['kg-diff']!.steps, text };
}
const step = (steps: Step[], name: string): Step => {
  const s = steps.find((x) => x.name === name);
  if (!s) throw new Error(`no step called ${name}`);
  return s;
};

describe('the pull request workflow example', () => {
  it('runs on pull_request, never pull_request_target, which would give fork code a write token', async () => {
    // Bug it catches: a copy-paste "fix" to pull_request_target that runs untrusted code with secrets and write access.
    const { workflow, text } = await load();
    expect(Object.keys(workflow.on)).toEqual(['pull_request']);
    expect(text).not.toContain('pull_request_target');
  });

  it('asks for read access to the code and write access only to pull requests', async () => {
    const { workflow } = await load();
    expect(workflow.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
  });

  it('clones the whole history, so the base commit is there to build', async () => {
    const { steps } = await load();
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout'))!;
    expect(checkout.with).toMatchObject({ 'fetch-depth': 0 });
  });

  it('builds the base commit in a separate worktree and both graphs outside the project folder', async () => {
    // Bug it catches: the base graph written into the project, or the base files checked out over the pull request.
    const { steps } = await load();
    const run = step(steps, 'Build the graph of the base commit and of this pull request').run!;
    expect(run).toContain('git worktree add "$RUNNER_TEMP/base" "$BASE_SHA"');
    expect(run).toContain('build "$RUNNER_TEMP/base" --db "$RUNNER_TEMP/base.db"');
    expect(run).toContain('build . --db "$RUNNER_TEMP/head.db"');
  });

  it('passes the base commit through an environment variable, not into the script text', async () => {
    const { steps } = await load();
    const s = step(steps, 'Build the graph of the base commit and of this pull request');
    expect(s.run).not.toContain('${{');
    expect((s as { env?: Record<string, string> }).env).toEqual({ BASE_SHA: '${{ github.event.pull_request.base.sha }}' });
  });

  it('keeps the exit code of kg diff, so the comment is posted before the job fails', async () => {
    const { steps } = await load();
    const run = step(steps, 'Compare').run!;
    expect(run).toContain('--markdown --fail-on cycles');
    expect(run).toContain('set +e');
    expect(run).toContain('echo "code=$?" >> "$GITHUB_OUTPUT"');
    expect(run).toContain('>> "$GITHUB_STEP_SUMMARY"');
    const last = steps[steps.length - 1]!;
    expect(last.if).toBe("steps.diff.outputs.code != '0'");
    expect(last.run).toContain('exit 1');
  });

  it('comments only on a pull request from this repository, and edits its earlier comment', async () => {
    // Bug it catches: a failing comment step on fork pull requests (read-only token), or one new comment per push.
    const { steps } = await load();
    const s = step(steps, 'Comment on the pull request');
    expect(s.if).toBe('always() && github.event.pull_request.head.repo.full_name == github.repository');
    const script = String(s.with!['script']);
    expect(script).toContain("const marker = '<!-- kg-diff -->'");
    // Only the workflow's own comment is edited: a person who starts a comment with the marker must not get theirs rewritten.
    expect(script).toContain("c.user.type === 'Bot'");
    expect(script).toContain('updateComment');
    expect(script).toContain('createComment');
    expect(script).toContain('.slice(0, 60000)');
  });
});
