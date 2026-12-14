import './fast-lifecycle-delays.test-setup.ts';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { buildRecycleTask, pasteTaskIfHookDroppedIt, inputBoxText, taskStillTyped, submitTaskIfStillTyped, injectRename, boxLooksEmpty, waitForInputBox } from './lifecycle.ts';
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
    assert.deepEqual(calls.find(c => c.action === 'paste'), { action: 'paste', sessionName: 'agent-ben', text: 'Your previous instance was recycled', pressEnter: true });
    assert.equal(calls.filter(c => c.action === 'send_keys').length, 0);
  });

  it('clears a leftover /rename before pasting, so the task is not submitted as the session name', async () => {
    const calls: ProxyCommand[] = [];
    const panes = [paneWithBox('/rename ent'), paneWithBox('', '❯ Your previous instance was recycled')];
    const ctx = { proxyDispatch: async (_id: string, cmd: ProxyCommand) => {
      calls.push(cmd);
      return (cmd.action === 'capture' ? { ok: true, data: panes.shift() ?? paneWithBox('') } : { ok: true }) as ProxyResponse;
    } };
    await pasteTaskIfHookDroppedIt(ctx as unknown as LifecycleContext, 'p1', 'agent-ent', pipelineJson, 'Your previous instance was recycled');
    const pasteAt = calls.findIndex(c => c.action === 'paste');
    const escapesBefore = calls.slice(0, pasteAt).filter(c => c.action === 'send_keys' && c.keys === 'Escape').length;
    assert.equal(escapesBefore, 2);
  });

  it('leaves an empty box, including the suggestion placeholder, alone', async () => {
    const calls: ProxyCommand[] = [];
    const ctx = { proxyDispatch: async (_id: string, cmd: ProxyCommand) => {
      calls.push(cmd);
      return (cmd.action === 'capture' ? { ok: true, data: paneWithBox('Try "refactor x.ts"') } : { ok: true }) as ProxyResponse;
    } };
    await pasteTaskIfHookDroppedIt(ctx as unknown as LifecycleContext, 'p1', 'agent-ent', pipelineJson, 'task');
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
    const { ctx, calls } = captureCtx([paneWithBox(''), paneWithBox('/rename pwa'), paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 0, 0);
    assert.deepEqual(calls.find(c => c.action === 'paste'), { action: 'paste', sessionName: 'agent-pwa', text: '/rename pwa', pressEnter: true });
    assert.equal(enters(calls), 1);
  });

  it('presses nothing when the rename went through', async () => {
    const { ctx, calls } = captureCtx([paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 0, 0);
    assert.equal(enters(calls), 0);
  });

  it('does nothing for an engine without a rename command', async () => {
    const { ctx, calls } = captureCtx([]);
    await injectRename(ctx, 'p1', 'agent-x', { buildRenameCommand: () => null }, 'x', 0, 0, 0, 0);
    assert.equal(calls.length, 0);
  });
  const escapes = (calls: ProxyCommand[]) => calls.filter(c => c.action === 'send_keys' && c.keys === 'Escape').length;
  const pastes = (calls: ProxyCommand[]) => calls.filter(c => c.action === 'paste').length;

  it('waits for the input box to be drawn before typing the rename', async () => {
    const { ctx, calls } = captureCtx(['Loading...', 'Loading...', paneWithBox('Try "fix lint"'), paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 1000, 0);
    const pasteAt = calls.findIndex(c => c.action === 'paste');
    assert.equal(calls.slice(0, pasteAt).filter(c => c.action === 'capture').length, 3);
  });

  it('still types the rename when the box never appears, rather than hang', async () => {
    const { ctx, calls } = captureCtx(Array(10).fill('Loading...'));
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 2, 1);
    assert.ok(pastes(calls) >= 1);
  });

  it('clears the box and types the rename again when Enter never takes', async () => {
    const stuck = paneWithBox('/rename pwa');
    // ready, then 2 submit checks + 1 verify still stuck, then the retry goes through
    const { ctx, calls } = captureCtx([paneWithBox(''), stuck, stuck, stuck, paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 0, 0);
    assert.equal(escapes(calls), 2);
    assert.equal(pastes(calls), 2);
  });

  it('leaves the box cleared when the rename fails both times', async () => {
    const stuck = paneWithBox('/rename pwa');
    const { ctx, calls } = captureCtx([paneWithBox(''), ...Array(6).fill(stuck)]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 0, 0);
    assert.equal(pastes(calls), 2);
    assert.equal(escapes(calls), 4);
    assert.equal(calls.at(-1)?.action, 'send_keys');
  });

  it('treats a rename with other text appended to it as stuck', async () => {
    const glued = paneWithBox(`/rename pwa${TASK}`);
    const { ctx, calls } = captureCtx([paneWithBox(''), glued, glued, glued, paneWithBox('')]);
    await injectRename(ctx, 'p1', 'agent-pwa', adapter, 'pwa', 0, 0, 0, 0);
    assert.equal(escapes(calls), 2);
  });
});

describe('boxLooksEmpty', () => {
  it('is true for an empty box and for the suggestion placeholder', () => {
    assert.equal(boxLooksEmpty(''), true);
    assert.equal(boxLooksEmpty('Try "refactor mock-server.ts"'), true);
  });

  it('is false for typed text', () => {
    assert.equal(boxLooksEmpty('/rename ent'), false);
    assert.equal(boxLooksEmpty('Try harder'), false);
  });
});

describe('waitForInputBox', () => {
  it('returns null after the timeout when no box appears, without polling forever', async () => {
    let captures = 0;
    const ctx = { proxyDispatch: async () => { captures++; return { ok: true, data: 'Loading...' } as ProxyResponse; } };
    assert.equal(await waitForInputBox(ctx as unknown as LifecycleContext, 'p1', 'agent-x', 3, 1), null);
    assert.equal(captures, 4);
  });

  it('keeps polling through a failed capture', async () => {
    const replies = [{ ok: false }, { ok: true, data: paneWithBox('') }];
    const ctx = { proxyDispatch: async () => (replies.shift() ?? { ok: false }) as ProxyResponse };
    assert.equal(await waitForInputBox(ctx as unknown as LifecycleContext, 'p1', 'agent-x', 10, 0), '');
  });
});
