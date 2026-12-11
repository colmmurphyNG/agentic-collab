import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { buildRecycleTask, pasteTaskIfHookDroppedIt, inputBoxText, taskStillTyped, submitTaskIfStillTyped, injectRename } from './lifecycle.ts';
import type { LifecycleContext } from './lifecycle.ts';
import { startHookCarriesTask } from './hook-resolver.ts';
import type { ProxyCommand, ProxyResponse } from '../shared/types.ts';

describe('buildRecycleTask', () => {
  it('points at the real handoff folder for the agent cwd', () => {
    const task = buildRecycleTask('pwa', '/Users/x/dev/SFCC-webapp');
    assert.match(task, /~\/\.claude\/projects\/-Users-x-dev-SFCC-webapp\/memory/);
    assert.match(task, /handoff_pwa_\*\.md/);
  });

  it('no longer tells the agent to look for MEMORY.md pointers', () => {
    assert.doesNotMatch(buildRecycleTask('pwa', '/Users/x/dev'), /MEMORY\.md/);
  });

  it('tells the agent to read the ticket state file', () => {
    assert.match(buildRecycleTask('tl', '/Users/x/dev'), /scratch\/tickets\/phx-XXXX\.md/);
  });

  it('points at the notes the previous instance left in its own scratch folder', () => {
    assert.match(buildRecycleTask('sfcc', '/Users/x/dev/SFCC-commerce'), /\/Users\/x\/dev\/SFCC-commerce\/scratch\/`/);
  });

  it('tells the agent to do owed work assigned to it before going idle', () => {
    const task = buildRecycleTask('sfcc', '/Users/x/dev/SFCC-commerce');
    assert.match(task, /## Owed/);
    assert.match(task, /names you \(sfcc\)/);
    assert.match(task, /FIRST, before going idle/);
  });

  it('lists owed lines with one command instead of a sweep of every ticket file', () => {
    const task = buildRecycleTask('sfcc', '/Users/x/dev/SFCC-commerce');
    assert.match(task, /do not read or grep every ticket file/);
    assert.match(task, /awk -v n='sfcc'/);
  });

  it('the owed command prints only Owed lines the agent owns', () => {
    const task = buildRecycleTask('tl', '/Users/x/dev');
    const program = task.match(/awk -v n='tl' '(.*)' ~\/dev/)![1]!;
    const dir = mkdtempSync(join(tmpdir(), 'owed-'));
    const file = join(dir, 'phx-1.md');
    writeFileSync(file, [
      '## Now', 'Owner tl. waiting on Colm.', '',
      '## Owed',
      '- Propose the fix to Colm. Who: tl.',
      '- Re-run the scan on 12-18. tl.',
      '- tl-ent re-measures its sweep. tl-ent.',
      '- qa writes the spec once tl briefs it. qa.',
      '- Owner: tl (after merge) relay the result',
      '',
      '## Log', '2026-12-11 tl: opened. tl.',
    ].join('\n'));
    const out = execFileSync('awk', ['-v', 'n=tl', program, file], { encoding: 'utf-8' });
    assert.deepEqual(out.trim().split('\n'), [
      'phx-1.md: - Propose the fix to Colm. Who: tl.',
      'phx-1.md: - Re-run the scan on 12-18. tl.',
      'phx-1.md: - Owner: tl (after merge) relay the result',
    ]);
  });

  it('falls back to a generic folder when cwd is not absolute', () => {
    const task = buildRecycleTask('tl', 'relative/dir');
    assert.match(task, /your project's memory folder/);
    assert.doesNotMatch(task, /undefined|null/);
  });
});

describe('startHookCarriesTask', () => {
  const pipeline = [
    { type: 'shell' as const, command: 'claude --session-id $SESSION_ID' },
    { type: 'wait' as const, ms: 5000 },
  ];

  it('is true only for the adapter preset', () => {
    assert.equal(startHookCarriesTask(null), true);
    assert.equal(startHookCarriesTask(undefined), true);
    assert.equal(startHookCarriesTask('preset:claude'), true);
    assert.equal(startHookCarriesTask({ preset: 'claude' }), true);
  });

  it('is false for custom hooks, including a pipeline stored as JSON like every persona uses', () => {
    assert.equal(startHookCarriesTask(pipeline), false);
    assert.equal(startHookCarriesTask(JSON.stringify(pipeline)), false);
    assert.equal(startHookCarriesTask({ shell: 'claude' }), false);
    assert.equal(startHookCarriesTask('claude --dangerously-skip-permissions'), false);
  });
});

describe('pasteTaskIfHookDroppedIt', () => {
  function fakeCtx() {
    const calls: ProxyCommand[] = [];
    const ctx = { proxyDispatch: async (_id: string, cmd: ProxyCommand) => { calls.push(cmd); return { ok: true } as ProxyResponse; } };
    return { ctx: ctx as unknown as LifecycleContext, calls };
  }
  const pipelineJson = JSON.stringify([{ type: 'shell', command: 'claude' }]);

  it('types the task in when a custom start hook launched without it', async () => {
    const { ctx, calls } = fakeCtx();
    await pasteTaskIfHookDroppedIt(ctx, 'p1', 'agent-ben', pipelineJson, 'Your previous instance was recycled');
    assert.deepEqual(calls[0], { action: 'paste', sessionName: 'agent-ben', text: 'Your previous instance was recycled', pressEnter: true });
    assert.equal(calls.filter(c => c.action === 'send_keys').length, 0);
  });

  it('does nothing when the preset already put the task on the launch line, or there is no task', async () => {
    const { ctx, calls } = fakeCtx();
    await pasteTaskIfHookDroppedIt(ctx, 'p1', 'agent-x', null, 'task');
    await pasteTaskIfHookDroppedIt(ctx, 'p1', 'agent-x', pipelineJson, undefined);
    assert.equal(calls.length, 0);
  });
});

const TASK = 'Your previous instance was recycled to reset context. Reconstruct from durable state:';
const RULE = '─'.repeat(40);
const paneWithBox = (box: string, above = '⏺ Ready.') => [above, '', RULE, `❯ ${box}`, RULE, '  ~/dev/x  Opus 5.5  ctx: 20% used'].join('\n');

describe('inputBoxText', () => {
  it('reads the last prompt line, not an earlier submitted message', () => {
    assert.equal(inputBoxText(paneWithBox('', `❯ ${TASK}`)), '');
  });

  it('returns null when the pane has no prompt line', () => {
    assert.equal(inputBoxText('loading...\n'), null);
  });
});

describe('taskStillTyped', () => {
  it('is true when the task text is still in the input box', () => {
    assert.equal(taskStillTyped(paneWithBox(TASK.slice(0, 60)), TASK), true);
  });

  it('is true for the collapsed paste placeholder', () => {
    assert.equal(taskStillTyped(paneWithBox('[Pasted text #1 +9 lines]'), TASK), true);
  });

  it('is false once the task is submitted and the box is empty', () => {
    assert.equal(taskStillTyped(paneWithBox('', `❯ ${TASK}`), TASK), false);
  });

  it('is false when something else is in the box, such as a half-sent /rename', () => {
    assert.equal(taskStillTyped(paneWithBox(`/rename super-qa${TASK}`), TASK), false);
  });

  it('is false for a selection menu line', () => {
    assert.equal(taskStillTyped(paneWithBox('1. Yes'), TASK), false);
  });
});

describe('submitTaskIfStillTyped', () => {
  function captureCtx(panes: string[]) {
    const calls: ProxyCommand[] = [];
    const ctx = {
      proxyDispatch: async (_id: string, cmd: ProxyCommand) => {
        calls.push(cmd);
        if (cmd.action === 'capture') return { ok: true, data: panes.shift() ?? paneWithBox('') } as ProxyResponse;
        return { ok: true } as ProxyResponse;
      },
    };
    return { ctx: ctx as unknown as LifecycleContext, calls };
  }
  const enters = (calls: ProxyCommand[]) => calls.filter(c => c.action === 'send_keys' && c.keys === 'Enter').length;

  it('presses Enter when the task is still typed, then stops once it is sent', async () => {
    const { ctx, calls } = captureCtx([paneWithBox(TASK), paneWithBox('', `❯ ${TASK}`)]);
    await submitTaskIfStillTyped(ctx, 'p1', 'agent-qa', TASK, 2, 0);
    assert.equal(enters(calls), 1);
  });

  it('presses nothing when the task was already submitted', async () => {
    const { ctx, calls } = captureCtx([paneWithBox('', `❯ ${TASK}`)]);
    await submitTaskIfStillTyped(ctx, 'p1', 'agent-qa', TASK, 2, 0);
    assert.equal(enters(calls), 0);
  });

  it('never submits other text left in the box', async () => {
    const { ctx, calls } = captureCtx([paneWithBox(`/rename qa${TASK}`)]);
    await submitTaskIfStillTyped(ctx, 'p1', 'agent-qa', TASK, 2, 0);
    assert.equal(enters(calls), 0);
  });

  it('gives up after the retry limit', async () => {
    const { ctx, calls } = captureCtx([paneWithBox(TASK), paneWithBox(TASK), paneWithBox(TASK)]);
    await submitTaskIfStillTyped(ctx, 'p1', 'agent-qa', TASK, 2, 0);
    assert.equal(enters(calls), 2);
  });

  it('does nothing when the capture fails', async () => {
    const calls: ProxyCommand[] = [];
    const ctx = { proxyDispatch: async (_id: string, cmd: ProxyCommand) => { calls.push(cmd); return { ok: false } as ProxyResponse; } };
    await submitTaskIfStillTyped(ctx as unknown as LifecycleContext, 'p1', 'agent-qa', TASK, 2, 0);
    assert.equal(enters(calls), 0);
  });
});

describe('injectRename', () => {
  const adapter = { buildRenameCommand: (n: string) => `/rename ${n}` };
  function captureCtx(panes: string[]) {
    const calls: ProxyCommand[] = [];
    const ctx = {
      proxyDispatch: async (_id: string, cmd: ProxyCommand) => {
        calls.push(cmd);
        if (cmd.action === 'capture') return { ok: true, data: panes.shift() ?? paneWithBox('') } as ProxyResponse;
        return { ok: true } as ProxyResponse;
      },
    };
    return { ctx: ctx as unknown as LifecycleContext, calls };
  }
  const enters = (calls: ProxyCommand[]) => calls.filter(c => c.action === 'send_keys' && c.keys === 'Enter').length;

  it('presses Enter again when the rename is left unsent, so the next paste is not appended to it', async () => {
    const { ctx, calls } = captureCtx([paneWithBox('/rename pwa'), paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0);
    assert.deepEqual(calls[0], { action: 'paste', sessionName: 'agent-pwa', text: '/rename pwa', pressEnter: true });
    assert.equal(enters(calls), 1);
  });

  it('presses nothing when the rename went through', async () => {
    const { ctx, calls } = captureCtx([paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0);
    assert.equal(enters(calls), 0);
  });

  it('does nothing for an engine without a rename command', async () => {
    const { ctx, calls } = captureCtx([]);
    await injectRename(ctx, 'p1', 'agent-x', { buildRenameCommand: () => null }, 'x', 0, 0);
    assert.equal(calls.length, 0);
  });
});
