import './fast-lifecycle-delays.test-setup.ts';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import type { ProxyCommand, ProxyResponse } from '../shared/types.ts';
import { shellQuote } from '../shared/utils.ts';
import {
  spawnAgent, resumeAgent, suspendAgent, destroyAgent,
  reloadAgent, deliverToAgent, isMenuOpen, isDeliveryUnsent, DELIVERY_TYPED_PREFIX, interruptAgent, compactAgent, killAgent, startWatchdog,
  executeCustomButton, executeIndicatorAction, normalizePipelineSteps,
  claudeAddDirFlags, withLaunchEnv, composeHandoffBody, HANDOFF_MESSAGE_MAX_CHARS, routeCustomButtonSteps,
  _resetLitellmKeysCacheForTesting,
  type LifecycleContext,
} from './lifecycle.ts';
import type { AgentRecord } from '../shared/types.ts';

describe('Lifecycle', () => {
  let db: Database;
  let tmpDir: string;
  let proxyCommands: ProxyCommand[];
  let ctx: LifecycleContext;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'lifecycle-test-'));
    db = new Database(join(tmpDir, 'test.db'));
  });

  after(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    proxyCommands = [];
    ctx = {
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
        proxyCommands.push(command);
        if (command.action === 'has_session') {
          return { ok: true, data: true };
        }
        if (command.action === 'capture') {
          return { ok: true, data: '> \n' };
        }
        return { ok: true };
      },
      orchestratorHost: 'http://localhost:3000',
    };
  });

  describe('spawnAgent', () => {
    it('spawns a void agent through to active state', async () => {
      db.createAgent({ name: 'spawn-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');

      const result = await spawnAgent(ctx, {
        name: 'spawn-test',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.equal(result.state, 'active');
      assert.equal(result.spawnCount, 1);
      assert.ok(proxyCommands.some(c => c.action === 'create_session'));
      assert.ok(proxyCommands.some(c => c.action === 'paste'));
    });

    it('rejects spawning active agent', async () => {
      await assert.rejects(
        spawnAgent(ctx, {
          name: 'spawn-test',
          engine: 'claude',
          cwd: '/tmp',
          proxyId: 'p1',
        }),
        /expected void or failed/,
      );
    });

    it('rejects agent with no proxy', async () => {
      db.createAgent({ name: 'no-proxy-spawn', engine: 'claude', cwd: '/tmp' });
      await assert.rejects(
        spawnAgent(ctx, {
          name: 'no-proxy-spawn',
          engine: 'claude',
          cwd: '/tmp',
          proxyId: '',
        }),
        /no proxy/,
      );
    });

    it('marks agent failed on tmux creation failure', async () => {
      db.createAgent({ name: 'fail-spawn', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const failCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async () => ({ ok: false, error: 'tmux error' }),
      };

      await assert.rejects(spawnAgent(failCtx, {
        name: 'fail-spawn',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      }), /Spawn failed/);

      const agent = db.getAgent('fail-spawn');
      assert.equal(agent?.state, 'failed');
    });

    it('should clear failed_at + failure_reason stigmata when transitioning to active via spawn', async () => {
      // Seed an agent in 'failed' state with stigmata populated — simulates
      // a prior failure that we're now spawning past.
      db.createAgent({ name: 'stigmata-spawn', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const a = db.getAgent('stigmata-spawn')!;
      db.updateAgentState('stigmata-spawn', 'failed', a.version, {
        failedAt: '2026-05-23T00:00:00Z',
        failureReason: 'CLI session not found — resume failed',
      });
      const before = db.getAgent('stigmata-spawn')!;
      assert.equal(before.state, 'failed');
      assert.equal(before.failureReason, 'CLI session not found — resume failed');

      const result = await spawnAgent(ctx, {
        name: 'stigmata-spawn',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.equal(result.state, 'active', 'agent should transition to active');
      assert.equal(result.failedAt, null, 'failedAt must be cleared on transition to active');
      assert.equal(result.failureReason, null, 'failureReason must be cleared on transition to active');
    });

    it('should preserve lastFailedAt + lastFailureReason across recovery for operator visibility (HH)', async () => {
      // Operator pain point: after auto-recovery, the orchestrator clears failedAt
      // + failureReason on the agent record, so the operator loses all visibility
      // into WHY the agent died. The lastFailedAt / lastFailureReason columns
      // mirror those values at failure-transition time and survive the recovery
      // clear, giving a durable "last known failure cause" view.
      db.createAgent({ name: 'hh-preserve', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('hh-preserve')!;
      // Simulate the orchestrator's failure transition writing BOTH pairs.
      const failedAt = '2026-05-30T17:38:00Z';
      const reason = 'Health check failed 3x: capture-pane returned 500';
      db.updateAgentState('hh-preserve', 'failed', a.version, {
        failedAt,
        failureReason: reason,
        lastFailedAt: failedAt,
        lastFailureReason: reason,
      });

      const before = db.getAgent('hh-preserve')!;
      assert.equal(before.failedAt, failedAt);
      assert.equal(before.failureReason, reason);
      assert.equal(before.lastFailedAt, failedAt, 'lastFailedAt mirrors failedAt at failure transition');
      assert.equal(before.lastFailureReason, reason, 'lastFailureReason mirrors failureReason at failure transition');

      // Now recover via spawn (the path finalizeToActive clears failedAt + failureReason).
      const result = await spawnAgent(ctx, {
        name: 'hh-preserve',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.equal(result.state, 'active');
      assert.equal(result.failedAt, null, 'failedAt cleared (existing behaviour)');
      assert.equal(result.failureReason, null, 'failureReason cleared (existing behaviour)');
      assert.equal(result.lastFailedAt, failedAt, 'lastFailedAt MUST survive recovery — durable historical record');
      assert.equal(result.lastFailureReason, reason, 'lastFailureReason MUST survive recovery — durable historical record');
    });
  });

  describe('spawnAgent — idempotent session creation (Sammons#5)', () => {
    it('kills existing tmux session before create when one already exists', async () => {
      db.createAgent({ name: 'idem-existing', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      proxyCommands = [];

      // Default ctx mock returns has_session: true (line ~40), so a preserved
      // pane is simulated for this spawn.
      await spawnAgent(ctx, {
        name: 'idem-existing',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const killIdx = proxyCommands.findIndex(c => c.action === 'kill_session');
      const createIdx = proxyCommands.findIndex(c => c.action === 'create_session');
      assert.ok(killIdx >= 0, 'kill_session must be issued when session exists');
      assert.ok(createIdx >= 0, 'create_session must still be issued');
      assert.ok(killIdx < createIdx, 'kill_session must occur before create_session');
    });

    it('skips kill_session when no existing session is present', async () => {
      db.createAgent({ name: 'idem-clean', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      proxyCommands = [];

      const cleanCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') {
            return { ok: true, data: false };
          }
          if (command.action === 'capture') {
            return { ok: true, data: '> \n' };
          }
          return { ok: true };
        },
      };

      await spawnAgent(cleanCtx, {
        name: 'idem-clean',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.ok(
        !proxyCommands.some(c => c.action === 'kill_session'),
        'kill_session must NOT be issued when no session exists',
      );
      assert.ok(
        proxyCommands.some(c => c.action === 'create_session'),
        'create_session must still be issued',
      );
    });

    it('proceeds with create_session even when kill_session fails', async () => {
      db.createAgent({ name: 'idem-kill-fail', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      proxyCommands = [];

      const killFailCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') {
            return { ok: true, data: true };
          }
          if (command.action === 'kill_session') {
            return { ok: false, error: 'proxy lost' };
          }
          if (command.action === 'capture') {
            return { ok: true, data: '> \n' };
          }
          return { ok: true };
        },
      };

      await spawnAgent(killFailCtx, {
        name: 'idem-kill-fail',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.ok(
        proxyCommands.some(c => c.action === 'kill_session'),
        'kill_session must be attempted',
      );
      assert.ok(
        proxyCommands.some(c => c.action === 'create_session'),
        'create_session must still proceed even after kill failure',
      );
    });
  });

  describe('spawnAgent — capture miss is reported, not swallowed', () => {
    const OLD_ID = 'dbf96e82-bd82-407e-80ac-3f0bd2d24c49';
    const NEW_ID = 'acbc5499-5a68-41d9-8970-424fe3804d90';
    // A bare test DB seeds no engine config and leaves hook_start NULL, and the
    // fallback hook dispatches no capture step at all — so the pipeline has to be
    // supplied here or these tests assert against a path they never reach.
    // One attempt keeps the miss tests from sleeping through the retry budget.
    const HOOK_WITH_CAPTURE = JSON.stringify([
      { type: 'shell', command: 'claude' },
      { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID', attempts: 1 },
    ]);

    function ctxWithPane(pane: string): LifecycleContext {
      return {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') return { ok: true, data: false };
          if (command.action === 'capture') return { ok: true, data: pane };
          return { ok: true };
        },
      };
    }

    it('should log a capture_miss event when the regex matches nothing', async () => {
      db.createAgent({ name: 'cap-miss', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: HOOK_WITH_CAPTURE });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      db.updateAgentCapturedVar('cap-miss', 'SESSION_ID', OLD_ID);

      // A pane with no UUID anywhere — what a wedged /status modal leaves behind.
      await spawnAgent(ctxWithPane('some pane text with no uuid in it\n> \n'), {
        name: 'cap-miss', engine: 'claude', cwd: '/tmp', proxyId: 'p1',
      });

      const miss = db.getEvents('cap-miss', 50).find(e => e.event === 'capture_miss');
      assert.ok(miss, 'a capture that matches nothing must emit capture_miss');
      const meta = typeof miss.meta === 'string' ? JSON.parse(miss.meta) : miss.meta;
      assert.equal(meta.var, 'SESSION_ID');
      assert.equal(meta.retainedValue, OLD_ID, 'the event must name the stale value it kept');
    });

    it('should retain the previous captured value on a miss rather than clearing it', async () => {
      db.createAgent({ name: 'cap-miss-keep', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: HOOK_WITH_CAPTURE });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      db.updateAgentCapturedVar('cap-miss-keep', 'SESSION_ID', OLD_ID);

      await spawnAgent(ctxWithPane('no uuid here\n> \n'), {
        name: 'cap-miss-keep', engine: 'claude', cwd: '/tmp', proxyId: 'p1',
      });

      assert.equal(
        db.getAgent('cap-miss-keep')?.capturedVars?.['SESSION_ID'], OLD_ID,
        'clearing would discard the only pointer to a transcript that may still be on disk',
      );
    });

    // The control. Without it, capture_miss firing unconditionally would pass the
    // test above and the event would carry no information.
    it('should not log capture_miss when the regex does match', async () => {
      db.createAgent({ name: 'cap-hit', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: HOOK_WITH_CAPTURE });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      db.updateAgentCapturedVar('cap-hit', 'SESSION_ID', OLD_ID);

      await spawnAgent(ctxWithPane(`session uuid: ${NEW_ID}\n> \n`), {
        name: 'cap-hit', engine: 'claude', cwd: '/tmp', proxyId: 'p1',
      });

      assert.equal(
        db.getEvents('cap-hit', 50).some(e => e.event === 'capture_miss'), false,
        'a successful capture must not report a miss',
      );
      assert.equal(
        db.getAgent('cap-hit')?.capturedVars?.['SESSION_ID'], NEW_ID,
        'a successful capture must overwrite the stale value',
      );
    });
  });

  describe('spawnAgent — capture waits for a slow screen', () => {
    const NEW_ID = 'acbc5499-5a68-41d9-8970-424fe3804d90';

    // The pane shows the id only from the Nth read on, as when /status renders late.
    // Counts reads before the rename: the start hook's, plus one by the rename's wait for the input box.
    function ctxWithLatePane(showFrom: number): { ctx: LifecycleContext; reads: () => number } {
      let reads = 0;
      let renamed = false;
      return {
        reads: () => reads,
        ctx: {
          ...ctx,
          proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
            proxyCommands.push(command);
            if (command.action === 'has_session') return { ok: true, data: false };
            if (command.action === 'paste' && command.text?.startsWith('/rename')) renamed = true;
            if (command.action === 'capture') {
              if (!renamed) reads++;
              return { ok: true, data: (reads >= showFrom ? `Session ID: ${NEW_ID}\n` : '') + '❯ \n' };
            }
            return { ok: true };
          },
        },
      };
    }

    it('should keep reading until the id appears, then stop', async () => {
      const hook = JSON.stringify([
        { type: 'shell', command: '/status' },
        { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID', attempts: 5, intervalMs: 1 },
      ]);
      db.createAgent({ name: 'cap-late', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const late = ctxWithLatePane(3);

      await spawnAgent(late.ctx, { name: 'cap-late', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

      assert.equal(db.getAgent('cap-late')?.capturedVars?.['SESSION_ID'], NEW_ID);
      assert.equal(late.reads(), 4, 'reading must stop at the first match');
      assert.equal(db.getEvents('cap-late', 50).some(e => e.event === 'capture_miss'), false);
    });

    it('should report a miss only after the last attempt', async () => {
      const hook = JSON.stringify([
        { type: 'shell', command: '/status' },
        { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID', attempts: 3, intervalMs: 1 },
      ]);
      db.createAgent({ name: 'cap-never', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const never = ctxWithLatePane(Infinity);

      await spawnAgent(never.ctx, { name: 'cap-never', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

      assert.equal(never.reads(), 4);
      const misses = db.getEvents('cap-never', 50).filter(e => e.event === 'capture_miss');
      assert.equal(misses.length, 1, 'one miss per step, not one per read');
    });

    // The live engine config sets no attempts, so the default is what protects it.
    it('should retry by default when the step sets no attempts', async () => {
      const hook = JSON.stringify([
        { type: 'shell', command: '/status' },
        { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID' },
      ]);
      db.createAgent({ name: 'cap-default', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const late = ctxWithLatePane(2);

      await spawnAgent(late.ctx, { name: 'cap-default', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

      assert.equal(db.getAgent('cap-default')?.capturedVars?.['SESSION_ID'], NEW_ID);
    });
  });

  describe('spawnAgent — /status screen is never left open', () => {
    const ID = 'acbc5499-5a68-41d9-8970-424fe3804d90';
    // Layout captured from a live Claude Code 2.1.325 pane: tab row first, then a
    // diagnostics list long enough to push the tab row out of a short tail window.
    const DIAGNOSTICS = Array.from({ length: 30 }, (_, i) => `    ⚠ Permission allow rule ${i}: example warning`).join('\n');
    const MODAL = `   Settings  Status   Config   Usage   Stats\n   Version:                2.1.325\n   Session ID:             ${ID}\n   Model:                  claude-opus-5-5\n   System diagnostics\n${DIAGNOSTICS}\n`;
    const status = [
      { type: 'shell', command: '/status' },
      { type: 'wait', ms: 1 },
      { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID', intervalMs: 1 },
      { type: 'keystroke', key: 'Escape' },
    ];

    // Models the real pane: the launch line (with the id) is visible from the start,
    // the screen renders `renderAfter` reads after /status is pasted, and an Escape
    // only closes it if it arrives once rendered. `lostEscapes` Escapes are swallowed.
    function simCtx(renderAfter: number, lostEscapes = 0) {
      let statusPasted = false, rendered = false, early = 0, reads = 0, open = false, lost = lostEscapes;
      const log: string[] = [];
      const c: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_p: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') return { ok: true, data: false };
          if (command.action === 'paste') {
            log.push(`paste:${command.text.slice(0, 12)}`);
            if (command.text.trim() === '/status') { statusPasted = true; reads = 0; }
            return { ok: true };
          }
          if (command.action === 'send_keys') {
            log.push(`keys:${command.keys}`);
            if (command.keys === 'Escape' && statusPasted && !rendered) early++;
            if (command.keys === 'Escape' && open) { if (lost > 0) lost--; else open = false; }
            return { ok: true };
          }
          if (command.action === 'capture') {
            if (statusPasted && !rendered) { reads++; if (reads > renderAfter) { open = true; rendered = true; } }
            return { ok: true, data: `$ claude --resume ${ID} --append\n` + (open ? MODAL : '> \n') };
          }
          return { ok: true };
        },
      };
      return { c, log, isOpen: () => open, early: () => early };
    }

    it('should skip the scrape when the launch line passes --session-id', async () => {
      const hook = JSON.stringify([{ type: 'shell', command: `claude --session-id ${ID} --x` }, ...status]);
      db.createAgent({ name: 'st-skip', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const sim = simCtx(0);

      await spawnAgent(sim.c, { name: 'st-skip', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

      assert.equal(sim.log.some(l => l.startsWith('paste:/status')), false, '/status must not be sent');
      assert.equal(sim.log.includes('keys:Escape'), false, 'no Escape without a screen to close');
      assert.equal(db.getAgent('st-skip')?.capturedVars?.['SESSION_ID'], ID);
    });

    it('should wait for the screen to render before sending Escape', async () => {
      const hook = JSON.stringify([{ type: 'shell', command: `claude --resume ${ID}` }, ...status]);
      db.createAgent({ name: 'st-late', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const sim = simCtx(3);

      await spawnAgent(sim.c, { name: 'st-late', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

      assert.equal(sim.early(), 0, 'Escape must not reach the CLI before the screen has rendered');
      assert.equal(sim.isOpen(), false, 'the screen must be closed when the spawn returns');
    });

    it('should retry Escape once when the screen is confirmed still open, not blindly', async () => {
      const hook = JSON.stringify([{ type: 'shell', command: `claude --resume ${ID}` }, ...status]);
      db.createAgent({ name: 'st-lost', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const lost = simCtx(0, 1);
      await spawnAgent(lost.c, { name: 'st-lost', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      assert.equal(lost.log.filter(l => l === 'keys:Escape').length, 2);
      assert.equal(lost.isOpen(), false);

      db.createAgent({ name: 'st-clean', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: hook });
      const clean = simCtx(0);
      await spawnAgent(clean.c, { name: 'st-clean', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      assert.equal(clean.log.filter(l => l === 'keys:Escape').length, 1, 'no second Escape on a clear pane');
    });

    it('should dismiss the screen before typing a delivered message', async () => {
      db.createAgent({ name: 'st-deliver', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      const sim = simCtx(0);
      // Open the screen first, as after a recycle that left it up.
      await sim.c.proxyDispatch('p1', { action: 'paste', sessionName: 's', text: '/status', pressEnter: false });
      await sim.c.proxyDispatch('p1', { action: 'capture', sessionName: 's', lines: 30 });
      assert.equal(sim.isOpen(), true);
      sim.log.length = 0;

      const err = await deliverToAgent(sim.c, db.getAgent('st-deliver')!, 'hello');

      assert.equal(err, null);
      const esc = sim.log.indexOf('keys:Escape');
      const msg = sim.log.findIndex(l => l.startsWith('paste:'));
      assert.ok(esc >= 0 && esc < msg, 'Escape must come before the message paste');
    });

    it('should report an error rather than type into a screen that will not close', async () => {
      db.createAgent({ name: 'st-stuck', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const sim = simCtx(0, 99);
      await sim.c.proxyDispatch('p1', { action: 'paste', sessionName: 's', text: '/status', pressEnter: false });
      await sim.c.proxyDispatch('p1', { action: 'capture', sessionName: 's', lines: 30 });
      sim.log.length = 0;

      const err = await deliverToAgent(sim.c, db.getAgent('st-stuck')!, 'hello');

      assert.match(err ?? '', /\/status/);
      assert.equal(sim.log.some(l => l.startsWith('paste:')), false, 'nothing may be typed into the modal');
    });
  });

  describe('delivery check in the agent pane', () => {
    const RULE = '─'.repeat(60);
    const IDLE = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
    const BUSY = `${IDLE} · esc to interrupt`;
    const box = (typed: string, footer: string, above = '✻ Baked for 9s · done 19:29') =>
      [above, RULE, `❯ ${typed}`, RULE, '  ~/dev  Opus  ctx: 9% used', footer].join('\n');
    const MENU = ['Which one?', '❯ 1. First', '  2. Second', RULE, 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    const held = `${DELIVERY_TYPED_PREFIX}[Pasted text #1 +4 lines]`;

    it('sees a menu only when it has replaced the input box', () => {
      assert.equal(isMenuOpen(MENU), true);
      assert.equal(isMenuOpen(`${RULE}\n${MENU}`), true);
      assert.equal(isMenuOpen('  ❯ 7.  Haiku ✔\n  ↑/↓ to navigate · enter to save · esc to cancel'), true, 'the /model menu');
      assert.equal(isMenuOpen(box('', IDLE, 'It said "Enter to select · Esc to cancel"')), false);
      assert.equal(isMenuOpen(box('', BUSY)), false);
      assert.equal(isMenuOpen('$ '), false);
    });

    it('calls a delivery unsent only when the agent is idle', () => {
      assert.equal(isDeliveryUnsent(box(held, IDLE)), true);
      assert.equal(isDeliveryUnsent(box(held, BUSY)), false, 'queued behind the current turn');
      assert.equal(isDeliveryUnsent(box(held, IDLE, '✽ Compacting… (4s)')), false);
      assert.equal(isDeliveryUnsent(box('', IDLE)), false);
      assert.equal(isDeliveryUnsent(box('Standing by.', IDLE)), false, 'a suggestion is not our text');
      assert.equal(isDeliveryUnsent([`❯ ${held}`, box('', IDLE)].join('\n')), false, 'a sent message in the transcript');
    });

    async function deliver(name: string, pane: (enters: number) => string) {
      db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      db.registerProxy('p1', 'tok', 'localhost:3100');
      let enters = 0;
      let pastes = 0;
      const c: LifecycleContext = { ...ctx, proxyDispatch: async (_p, cmd) => {
        if (cmd.action === 'paste') pastes++;
        if (cmd.action === 'send_keys' && cmd.keys === 'Enter') enters++;
        return cmd.action === 'capture' ? { ok: true, data: pastes ? pane(enters) : pane(-1) } : { ok: true };
      } };
      const err = await deliverToAgent(c, db.getAgent(name)!, 'hello');
      return { err, enters, pastes };
    }

    it('does not type into an open menu', async () => {
      const r = await deliver('dc-menu', () => MENU);
      assert.match(r.err ?? '', /menu is open/);
      assert.equal(r.pastes, 0);
    });

    it('presses Enter again when the first one was lost', async () => {
      const r = await deliver('dc-enter', (n) => box(n === 1 ? held : '', IDLE));
      assert.equal(r.err, null);
      assert.equal(r.enters, 2);
      assert.equal(r.pastes, 1);
    });

    it('reports an error when the text never leaves the box', async () => {
      const r = await deliver('dc-stuck', (n) => box(n < 0 ? '' : held, IDLE));
      assert.match(r.err ?? '', /still unsent/);
    });

    it('treats a message queued by a busy agent as delivered', async () => {
      const r = await deliver('dc-busy', (n) => box(n < 0 ? '' : held, BUSY));
      assert.equal(r.err, null);
      assert.equal(r.enters, 1);
    });
  });

  describe('spawnAgent — paste command verification', () => {
    it('claude spawn includes --model, --effort, and -p flags', async () => {
      db.createAgent({ name: 'cmd-claude', engine: 'claude', cwd: '/tmp', proxyId: 'p1', permissions: 'skip' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'cmd-claude',
        engine: 'claude',
        model: 'opus',
        thinking: 'high',
        task: 'fix the bug',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('claude'), 'should start with claude');
      assert.ok(paste.text.includes('--model opus'), 'should include --model');
      assert.ok(paste.text.includes('--effort high'), 'should include --effort');
      assert.ok(paste.text.includes('fix the bug'), 'should include task');
      assert.ok(paste.text.includes('--dangerously-skip-permissions'), 'should include skip-permissions');
      // --add-dir flag only emitted when CLAUDE_HOME_DIR env var is set (operator opt-in)
    });

    it('codex spawn includes --model and positional task', async () => {
      db.createAgent({ name: 'cmd-codex', engine: 'codex', cwd: '/tmp', proxyId: 'p1', permissions: 'skip' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'cmd-codex',
        engine: 'codex',
        model: 'o3',
        task: 'refactor auth',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('codex'), 'should start with codex');
      assert.ok(paste.text.includes('--model o3'), 'should include --model');
      assert.ok(paste.text.includes('refactor auth'), 'should include task');
      assert.ok(paste.text.includes('--dangerously-bypass-approvals-and-sandbox'), 'should include bypass flag');
      assert.ok(paste.text.includes('--no-alt-screen'), 'should include --no-alt-screen');
    });

    it('opencode spawn launches TUI with -m flag (no run subcommand)', async () => {
      db.createAgent({ name: 'cmd-opencode', engine: 'opencode', cwd: '/tmp', proxyId: 'p1' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'cmd-opencode',
        engine: 'opencode',
        model: 'claude-3.5',
        thinking: 'high',
        task: 'write tests',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      // TUI mode: spawn command is `opencode -m <model> --variant <thinking>`
      // Task is NOT in the spawn command — it's delivered separately via paste
      assert.ok(paste.text.includes('opencode'), 'should include opencode');
      assert.ok(!paste.text.includes('opencode run'), 'should NOT use run subcommand (TUI mode)');
      assert.ok(paste.text.includes('-m claude-3.5'), 'should include -m flag');
      assert.ok(paste.text.includes('--variant high'), 'should include --variant for thinking');
    });

    it('claude spawn omits optional flags when not provided', async () => {
      db.createAgent({ name: 'cmd-minimal', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'cmd-minimal',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(!paste.text.includes('--model'), 'should not include --model');
      assert.ok(!paste.text.includes('--effort'), 'should not include --effort');
      // System prompt is always present (--append-system-prompt), but task flag (-p 'xxx') should not
      assert.ok(paste.text.includes('--append-system-prompt'), 'should include system prompt');
      assert.ok(!paste.text.includes('--dangerously-skip-permissions'), 'should not include skip-permissions without permissions=skip');
      assert.ok(paste.text.startsWith("export COLLAB_AGENT='cmd-minimal' COLLAB_PERSONA_FILE='"), 'should have quoted launch env prefix');
      assert.ok(paste.text.includes("COLLAB_PERSONA_FILE='"), 'should export COLLAB_PERSONA_FILE during launch');
      assert.ok(paste.text.includes(' && claude'), 'should prefix the claude command with exports');
    });

    it('injects launchEnv with shell-quoted values during spawn', async () => {
      db.createAgent({
        name: 'cmd-env-spawn',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        launchEnv: {
          GIT_AUTHOR_NAME: "O'Brian",
          GIT_CONFIG_GLOBAL: '$PWD/agent config.gitconfig',
          COLLAB_AGENT: 'should-not-win',
          COLLAB_PERSONA_FILE: '/tmp/should-not-win.md',
        },
      });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'cmd-env-spawn',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes(`COLLAB_AGENT=${shellQuote('cmd-env-spawn')}`), 'base COLLAB_AGENT should win');
      assert.ok(!paste.text.includes(`COLLAB_AGENT=${shellQuote('should-not-win')}`), 'launchEnv must not override base COLLAB_AGENT');
      assert.ok(!paste.text.includes(shellQuote('/tmp/should-not-win.md')), 'launchEnv must not override base COLLAB_PERSONA_FILE');
      assert.ok(paste.text.includes(`GIT_AUTHOR_NAME=${shellQuote("O'Brian")}`), 'should shell-quote single quotes');
      assert.ok(paste.text.includes(`GIT_CONFIG_GLOBAL=${shellQuote('$PWD/agent config.gitconfig')}`), 'should shell-quote launch env values');
    });
  });

  describe('suspendAgent', () => {
    it('suspends an active agent', async () => {
      db.createAgent({ name: 'suspend-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('suspend-test')!;
      db.updateAgentState('suspend-test', 'active', a.version, {
        tmuxSession: 'agent-suspend-test',
        proxyId: 'p1',
      });

      const result = await suspendAgent(ctx, 'suspend-test');
      assert.equal(result.state, 'suspended');
      assert.ok(proxyCommands.some(c => c.action === 'paste'));
    });

    it('rejects suspending void agent', async () => {
      db.createAgent({ name: 'void-suspend', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      await assert.rejects(
        suspendAgent(ctx, 'void-suspend'),
        /expected active or idle/,
      );
    });
  });

  describe('resumeAgent', () => {
    it('resumes a suspended agent', async () => {
      const a = db.getAgent('suspend-test')!;
      assert.equal(a.state, 'suspended');

      const result = await resumeAgent(ctx, 'suspend-test');
      assert.equal(result.state, 'active');
      // Session already exists (mock returns has_session: true), so create_session is skipped
      assert.ok(proxyCommands.some(c => c.action === 'has_session'));
      assert.ok(!proxyCommands.some(c => c.action === 'create_session'));
      assert.ok(proxyCommands.some(c => c.action === 'paste'));
    });

    it('injects launchEnv with shell-quoted values during resume', async () => {
      db.createAgent({
        name: 'resume-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        launchEnv: {
          GIT_AUTHOR_EMAIL: 'resume agent@example.com',
        },
      });
      const created = db.getAgent('resume-env')!;
      db.updateAgentState('resume-env', 'suspended', created.version, {
        tmuxSession: 'agent-resume-env',
        proxyId: 'p1',
        currentSessionId: 'resume-session-123',
      });

      proxyCommands = [];
      await resumeAgent(ctx, 'resume-env');

      const paste = proxyCommands.find((c) => c.action === 'paste' && c.text.includes('--resume')) as Extract<ProxyCommand, { action: 'paste' }> | undefined;
      assert.ok(paste, 'should have resume paste command');
      assert.ok(paste.text.includes(`COLLAB_AGENT=${shellQuote('resume-env')}`), 'should include base COLLAB_AGENT');
      assert.ok(paste.text.includes("COLLAB_PERSONA_FILE='"), 'should include COLLAB_PERSONA_FILE during resume');
      assert.ok(paste.text.includes(`GIT_AUTHOR_EMAIL=${shellQuote('resume agent@example.com')}`), 'should shell-quote launch env during resume');
    });

    it('creates tmux session when prior session is gone', async () => {
      db.createAgent({ name: 'resume-no-session', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('resume-no-session')!;
      db.updateAgentState('resume-no-session', 'suspended', a.version, {
        tmuxSession: 'agent-resume-no-session',
        proxyId: 'p1',
        currentSessionId: 'session-gone',
      });

      const noSessionCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') return { ok: true, data: false };
          if (command.action === 'capture') return { ok: true, data: '> \n' };
          return { ok: true };
        },
      };

      proxyCommands = [];
      const result = await resumeAgent(noSessionCtx, 'resume-no-session');
      assert.equal(result.state, 'active');
      assert.ok(proxyCommands.some(c => c.action === 'has_session'));
      assert.ok(proxyCommands.some(c => c.action === 'create_session'));
      assert.ok(proxyCommands.some(c => c.action === 'paste'));
    });

    it('marks agent failed when create_session returns ok:false', async () => {
      db.createAgent({ name: 'resume-fail-session', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('resume-fail-session')!;
      db.updateAgentState('resume-fail-session', 'suspended', a.version, {
        tmuxSession: 'agent-resume-fail-session',
        proxyId: 'p1',
        currentSessionId: 'some-session',
      });

      const failCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async () => ({ ok: false, error: 'session exists' }),
      };

      await assert.rejects(
        resumeAgent(failCtx, 'resume-fail-session'),
        /Resume failed/,
      );

      const agent = db.getAgent('resume-fail-session');
      assert.equal(agent?.state, 'failed');
      assert.ok(agent?.failureReason?.includes('Failed to create tmux session'));
    });
  });

  describe('destroyAgent', () => {
    it('destroys an agent and removes from registry', async () => {
      db.createAgent({ name: 'destroy-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('destroy-test')!;
      db.updateAgentState('destroy-test', 'active', a.version, {
        tmuxSession: 'agent-destroy-test',
        proxyId: 'p1',
      });

      await destroyAgent(ctx, 'destroy-test');
      assert.equal(db.getAgent('destroy-test'), undefined);
      assert.ok(proxyCommands.some(c => c.action === 'kill_session'));
    });

    it('throws for unknown agent', async () => {
      await assert.rejects(
        destroyAgent(ctx, 'nonexistent'),
        /not found/,
      );
    });

    it('deletes persona file on destroy', async () => {
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-destroy-'));
      const origDir = process.env['PERSONAS_DIR'];
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // Create a persona file
        const personaFile = join(personasDir, 'destroy-persona.md');
        writeFileSync(personaFile, '---\nengine: claude\ncwd: /tmp\n---\nTest persona\n');
        assert.ok(existsSync(personaFile), 'persona file should exist before destroy');

        // Create agent with matching persona name
        db.createAgent({ name: 'destroy-persona', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

        await destroyAgent(ctx, 'destroy-persona');

        assert.equal(db.getAgent('destroy-persona'), undefined, 'agent should be deleted from DB');
        assert.ok(!existsSync(personaFile), 'persona file should be deleted on destroy');
      } finally {
        process.env['PERSONAS_DIR'] = origDir;
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('destroys agent even if no persona file exists', async () => {
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-nopersona-'));
      const origDir = process.env['PERSONAS_DIR'];
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        db.createAgent({ name: 'destroy-nofile', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
        // No persona file — should still destroy without error
        await destroyAgent(ctx, 'destroy-nofile');
        assert.equal(db.getAgent('destroy-nofile'), undefined, 'agent should be deleted from DB');
      } finally {
        process.env['PERSONAS_DIR'] = origDir;
        rmSync(personasDir, { recursive: true, force: true });
      }
    });
  });

  describe('destroyAgent — handoff snapshot (item Q)', () => {
    it('writes a handoff page at /pages/handoff-<name>-<ts>/ before kill_session', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-handoff-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-handoff-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // Seed an agent with an active session + a recent message.
        db.createAgent({ name: 'handoff-agent', engine: 'claude', cwd: '/tmp/handoff', proxyId: 'p1' });
        const a = db.getAgent('handoff-agent')!;
        db.updateAgentState('handoff-agent', 'active', a.version, {
          tmuxSession: 'agent-handoff-agent',
          proxyId: 'p1',
        });
        db.addDashboardMessage('handoff-agent', 'to_agent', 'work in progress on TICKET-1234', { topic: 'TICKET-1234' });

        proxyCommands = [];
        await destroyAgent(ctx, 'handoff-agent');

        // Capture MUST have been dispatched before kill_session.
        const captureIdx = proxyCommands.findIndex((c) => c.action === 'capture');
        const killIdx = proxyCommands.findIndex((c) => c.action === 'kill_session');
        assert.ok(captureIdx >= 0, 'capture should have been issued for handoff');
        assert.ok(killIdx >= 0, 'kill_session should still happen');
        assert.ok(captureIdx < killIdx, 'capture must precede kill_session so the pane is still alive');

        // A page row exists for the handoff slug.
        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-handoff-agent-'));
        assert.ok(handoffPage, `expected a handoff page; got: ${pages.map((p) => p.slug).join(', ')}`);
        assert.equal(handoffPage.fileCount, 1);
        assert.ok(handoffPage.totalBytes > 100, 'handoff page should have substantive body');

        // The index.md on disk contains the expected sections.
        const indexPath = join(pagesDir, handoffPage.slug, 'index.md');
        assert.ok(existsSync(indexPath), 'handoff index.md must exist on disk');
        const body = readFileSync(indexPath, 'utf-8');
        assert.match(body, /# Handoff: handoff-agent →/);
        assert.match(body, /State at destroy/);
        assert.match(body, /Recent dashboard messages/);
        assert.match(body, /work in progress on TICKET-1234/);

        // DB row for the agent is gone.
        assert.equal(db.getAgent('handoff-agent'), undefined);
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('resolves master persona via name-pattern stripping (e.g. pwa-a → pwa)', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-master-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-master-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // Seed: pwa.md exists in personas dir (the master); pwa-a is the scaled copy.
        writeFileSync(join(personasDir, 'pwa.md'), '---\nengine: claude\ncwd: /tmp/pwa\n---\n');
        db.createAgent({ name: 'pwa-a', engine: 'claude', cwd: '/tmp/pwa-a', proxyId: 'p1' });
        const a = db.getAgent('pwa-a')!;
        db.updateAgentState('pwa-a', 'active', a.version, {
          tmuxSession: 'agent-pwa-a',
          proxyId: 'p1',
        });

        await destroyAgent(ctx, 'pwa-a');

        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-pwa-a-'));
        assert.ok(handoffPage);
        // The agent column on the page record is the resolved master.
        assert.equal(handoffPage.agent, 'pwa', 'master should be derived as pwa (pwa.md exists)');

        const body = readFileSync(join(pagesDir, handoffPage.slug, 'index.md'), 'utf-8');
        assert.match(body, /# Handoff: pwa-a → pwa/);
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('never indexes handoff snapshots in MEMORY.md, however many destroys happen', async () => {
      // The mirror used to append one pointer row per destroy, forever, to the END of a file the
      // memory loader truncates from the END. 68 such rows had accumulated across 10 of 12 indexes.
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-mem-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-mem-'));
      const projectsDir = mkdtempSync(join(tmpdir(), 'projects-mem-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      const origProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;
      process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

      try {
        writeFileSync(join(personasDir, 'memmaster.md'), '---\nengine: claude\ncwd: /tmp/memmaster\n---\n');
        const memoryDir = join(projectsDir, '-tmp-memmaster', 'memory');

        const sizes: number[] = [];
        for (const name of ['memmaster-a', 'memmaster-b', 'memmaster-c']) {
          db.createAgent({ name, engine: 'claude', cwd: `/tmp/${name}`, proxyId: 'p1' });
          const a = db.getAgent(name)!;
          db.updateAgentState(name, 'active', a.version, { tmuxSession: `agent-${name}`, proxyId: 'p1' });
          await destroyAgent(ctx, name);
          sizes.push(readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8').length);
        }

        // FIRST: prove the mirror actually ran. Without this the assertions below pass trivially
        // whenever the mirror no-ops, which is the whole family of test that cannot fail.
        const snapshots = readdirSync(memoryDir).filter((f) => f.startsWith('handoff_') && f.endsWith('.md'));
        assert.equal(snapshots.length, 3, `expected 3 snapshots on disk, got: ${readdirSync(memoryDir).join(', ')}`);

        // The index must not grow with them, and must not link them.
        const index = readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8');
        assert.ok(
          !/destroy-time snapshot for master/.test(index),
          `no per-destroy pointer may be written; index was:\n${index}`,
        );
        for (const snap of snapshots) {
          assert.ok(!index.includes(snap), `${snap} must not be linked from the index`);
        }
        assert.deepEqual(
          new Set(sizes).size,
          1,
          `index must be byte-identical after every destroy, got sizes ${sizes.join(', ')}`,
        );

        // And it should tell a reader how to find them instead.
        assert.match(index, /handoff_<agent>_\*\.md/, 'the index should say how to locate snapshots');
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        if (origProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
        else process.env['CLAUDE_PROJECTS_DIR'] = origProjectsDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
        rmSync(projectsDir, { recursive: true, force: true });
      }
    });

    it('treats singleton agents as their own master (no master persona detected)', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-singleton-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-singleton-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // No master persona file. Agent name has no hyphen → self-master.
        db.createAgent({ name: 'solo', engine: 'claude', cwd: '/tmp/solo', proxyId: 'p1' });
        const a = db.getAgent('solo')!;
        db.updateAgentState('solo', 'active', a.version, {
          tmuxSession: 'agent-solo',
          proxyId: 'p1',
        });

        await destroyAgent(ctx, 'solo');

        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-solo-'));
        assert.ok(handoffPage);
        assert.equal(handoffPage.agent, 'solo', 'singleton agent should be its own master');

        const body = readFileSync(join(pagesDir, handoffPage.slug, 'index.md'), 'utf-8');
        assert.match(body, /singleton agent, no scale-up parent/);
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('skips silently when PAGES_DIR is not set', async () => {
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-no-pages-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      delete process.env['PAGES_DIR'];
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        db.createAgent({ name: 'no-pages', engine: 'claude', cwd: '/tmp/no-pages', proxyId: 'p1' });
        const a = db.getAgent('no-pages')!;
        db.updateAgentState('no-pages', 'active', a.version, {
          tmuxSession: 'agent-no-pages',
          proxyId: 'p1',
        });

        await destroyAgent(ctx, 'no-pages');

        // No page created.
        const pages = db.listPages();
        assert.ok(!pages.some((p) => p.slug.startsWith('handoff-no-pages-')), 'no handoff page should be created without PAGES_DIR');
        // Destroy still completed.
        assert.equal(db.getAgent('no-pages'), undefined);
      } finally {
        if (origPagesDir === undefined) delete process.env['PAGES_DIR'];
        else process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('prefers derived_from frontmatter over name-pattern stripping (item Q v2)', async () => {
      // Without derived_from, name-stripping would pick the LONGEST prefix that
      // has a matching persona file. With derived_from, the persona explicitly
      // declares its master, side-stepping the heuristic entirely.
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-derived-from-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-derived-from-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // Seed: both `qa.md` and `qa-runner.md` exist. Name-stripping on
        // "qa-runner-1701" would yield "qa-runner" (last-hyphen-stripping).
        // But the persona declares `derived_from: qa`, so master must be `qa`.
        writeFileSync(join(personasDir, 'qa.md'), '---\nengine: claude\ncwd: /tmp/qa\n---\n');
        writeFileSync(join(personasDir, 'qa-runner.md'), '---\nengine: claude\ncwd: /tmp/qar\n---\n');
        writeFileSync(
          join(personasDir, 'qa-runner-1701.md'),
          '---\nengine: claude\ncwd: /tmp/qar-1701\nderived_from: qa\n---\n',
        );

        db.createAgent({ name: 'qa-runner-1701', engine: 'claude', cwd: '/tmp/qar-1701', proxyId: 'p1' });
        const a = db.getAgent('qa-runner-1701')!;
        db.updateAgentState('qa-runner-1701', 'active', a.version, {
          tmuxSession: 'agent-qa-runner-1701',
          proxyId: 'p1',
        });

        await destroyAgent(ctx, 'qa-runner-1701');

        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-qa-runner-1701-'));
        assert.ok(handoffPage);
        assert.equal(handoffPage.agent, 'qa', 'master should be qa (declared via derived_from), not qa-runner (name-stripping)');

        const body = readFileSync(join(pagesDir, handoffPage.slug, 'index.md'), 'utf-8');
        assert.match(body, /# Handoff: qa-runner-1701 → qa/);
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('falls back to name-stripping when derived_from points at a non-existent persona (item Q v2)', async () => {
      // A dangling derived_from must not write the handoff to a master that
      // doesn't exist on disk — we silently fall through to the legacy
      // name-stripping heuristic so the snapshot still has a home.
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-dangling-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-dangling-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        // `pwa.md` exists; `nope.md` does not.
        writeFileSync(join(personasDir, 'pwa.md'), '---\nengine: claude\ncwd: /tmp/pwa\n---\n');
        writeFileSync(
          join(personasDir, 'pwa-a.md'),
          '---\nengine: claude\ncwd: /tmp/pwa-a\nderived_from: nope\n---\n',
        );

        db.createAgent({ name: 'pwa-a', engine: 'claude', cwd: '/tmp/pwa-a', proxyId: 'p1' });
        const a = db.getAgent('pwa-a')!;
        db.updateAgentState('pwa-a', 'active', a.version, { tmuxSession: 'agent-pwa-a', proxyId: 'p1' });

        await destroyAgent(ctx, 'pwa-a');

        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-pwa-a-'));
        assert.ok(handoffPage);
        assert.equal(handoffPage.agent, 'pwa', 'dangling derived_from should fall through to name-stripping → pwa');
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('mirrors handoff to project memory dir when CLAUDE_PROJECTS_DIR is set (item Q v2)', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-mirror-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-mirror-'));
      const projectsDir = mkdtempSync(join(tmpdir(), 'claude-projects-mirror-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      const origProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;
      process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

      try {
        // Master persona with a host-style cwd that the slug derivation can
        // convert: `/Users/<user>/dev/project-a` → `-Users-<user>-dev-project-a`.
        writeFileSync(
          join(personasDir, 'agent-a.md'),
          '---\nengine: claude\ncwd: /Users/test-user/dev/project-a\n---\n',
        );
        writeFileSync(
          join(personasDir, 'agent-a-b.md'),
          '---\nengine: claude\ncwd: /tmp/agent-a-b\nderived_from: agent-a\n---\n',
        );

        db.createAgent({ name: 'agent-a-b', engine: 'claude', cwd: '/tmp/agent-a-b', proxyId: 'p1' });
        const a = db.getAgent('agent-a-b')!;
        db.updateAgentState('agent-a-b', 'active', a.version, { tmuxSession: 'agent-agent-a-b', proxyId: 'p1' });

        await destroyAgent(ctx, 'agent-a-b');

        const expectedMemoryDir = join(projectsDir, '-Users-test-user-dev-project-a', 'memory');
        assert.ok(existsSync(expectedMemoryDir), 'project memory dir should be created');

        // Find the handoff_*.md file (timestamp varies per run).
        const memoryFiles = readdirSync(expectedMemoryDir).filter((f) => f.startsWith('handoff_agent-a-b_'));
        assert.equal(memoryFiles.length, 1, `expected exactly one handoff mirror; got: ${memoryFiles.join(', ')}`);

        const mirroredBody = readFileSync(join(expectedMemoryDir, memoryFiles[0]!), 'utf-8');
        assert.match(mirroredBody, /^---$/m, 'mirror must have frontmatter');
        assert.match(mirroredBody, /^type: project$/m, 'mirror frontmatter must declare type: project');
        assert.match(mirroredBody, /^name: Handoff from agent-a-b$/m);
        assert.match(mirroredBody, /# Handoff: agent-a-b → agent-a/);

        // MEMORY.md is created once with a hint, and never carries a per-destroy pointer.
        // Inverted 2026-09-02: it used to require the pointer, which grew the index without bound
        // and landed below the loader's truncation cut on any index large enough to matter.
        const memoryIndex = readFileSync(join(expectedMemoryDir, 'MEMORY.md'), 'utf-8');
        assert.doesNotMatch(memoryIndex, /Handoff: agent-a-b/, 'no per-destroy pointer row');
        assert.ok(
          !memoryIndex.includes(memoryFiles[0]!),
          'the snapshot filename must not be linked from the index',
        );
        assert.match(memoryIndex, /handoff_<agent>_\*\.md/, 'a fresh index says how to find snapshots');
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        if (origProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
        else process.env['CLAUDE_PROJECTS_DIR'] = origProjectsDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
        rmSync(projectsDir, { recursive: true, force: true });
      }
    });

    it('leaves an existing MEMORY.md byte-identical (item Q v2, revised 2026-09-02)', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-append-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-append-'));
      const projectsDir = mkdtempSync(join(tmpdir(), 'claude-projects-append-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      const origProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;
      process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

      try {
        writeFileSync(
          join(personasDir, 'agent-c.md'),
          '---\nengine: claude\ncwd: /Users/test-user/dev/project-b\n---\n',
        );
        writeFileSync(
          join(personasDir, 'agent-c-x.md'),
          '---\nengine: claude\ncwd: /tmp/agent-c-x\nderived_from: agent-c\n---\n',
        );

        // Seed an existing MEMORY.md with an unrelated entry.
        const memoryDir = join(projectsDir, '-Users-test-user-dev-project-b', 'memory');
        mkdirSync(memoryDir, { recursive: true });
        const preexisting = '- [Existing entry](existing.md) — preserved across handoff writes\n';
        writeFileSync(join(memoryDir, 'MEMORY.md'), preexisting);

        db.createAgent({ name: 'agent-c-x', engine: 'claude', cwd: '/tmp/algo-x', proxyId: 'p1' });
        const a = db.getAgent('agent-c-x')!;
        db.updateAgentState('agent-c-x', 'active', a.version, { tmuxSession: 'agent-algo-x', proxyId: 'p1' });

        await destroyAgent(ctx, 'agent-c-x');

        // The snapshot file must exist, or the assertions below are vacuous — the mirror no-ops
        // silently on a missing persona cwd, and then "no pointer was written" is trivially true.
        const snapshots = readdirSync(memoryDir).filter((f) => f.startsWith('handoff_agent-c-x_'));
        assert.equal(snapshots.length, 1, `expected the snapshot on disk, got: ${readdirSync(memoryDir).join(', ')}`);

        // This assertion was inverted on 2026-09-02. It used to require the pointer to be appended.
        // Appending one row per destroy grew the index without bound, in a file the memory loader
        // truncates from the END — so the row was also below the load cut on any index large enough
        // for the budget to matter. 68 rows had accumulated across 10 of the 12 indexes.
        const memoryIndex = readFileSync(join(memoryDir, 'MEMORY.md'), 'utf-8');
        assert.equal(
          memoryIndex,
          preexisting,
          'an existing index must be left byte-identical — no pointer row, nothing appended',
        );
        assert.ok(
          !memoryIndex.includes(snapshots[0]!),
          'the snapshot must not be linked from the index; it is found by directory listing',
        );
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        if (origProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
        else process.env['CLAUDE_PROJECTS_DIR'] = origProjectsDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
        rmSync(projectsDir, { recursive: true, force: true });
      }
    });

    it('skips project-memory mirror silently when CLAUDE_PROJECTS_DIR is unset (item Q v2)', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-no-mirror-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-no-mirror-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      const origProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;
      delete process.env['CLAUDE_PROJECTS_DIR'];

      try {
        writeFileSync(join(personasDir, 'agent-d.md'), '---\nengine: claude\ncwd: /Users/test-user/dev/project-c\n---\n');

        db.createAgent({ name: 'agent-d', engine: 'claude', cwd: '/Users/test-user/dev/project-c', proxyId: 'p1' });
        const a = db.getAgent('agent-d')!;
        db.updateAgentState('agent-d', 'active', a.version, { tmuxSession: 'agent-agent-d', proxyId: 'p1' });

        await destroyAgent(ctx, 'agent-d');

        // The /pages handoff must still exist (mirror is additive, not a
        // replacement). And destroy must complete.
        const pages = db.listPages();
        assert.ok(pages.some((p) => p.slug.startsWith('handoff-agent-d-')), 'handoff page must still be written without CLAUDE_PROJECTS_DIR');
        assert.equal(db.getAgent('agent-d'), undefined, 'destroy must complete');
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        if (origProjectsDir !== undefined) process.env['CLAUDE_PROJECTS_DIR'] = origProjectsDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });

    it('tolerates proxy capture failure and still completes destroy', async () => {
      const pagesDir = mkdtempSync(join(tmpdir(), 'pages-capture-fail-'));
      const personasDir = mkdtempSync(join(tmpdir(), 'personas-capture-fail-'));
      const origPagesDir = process.env['PAGES_DIR'];
      const origPersonasDir = process.env['PERSONAS_DIR'];
      process.env['PAGES_DIR'] = pagesDir;
      process.env['PERSONAS_DIR'] = personasDir;

      try {
        db.createAgent({ name: 'capture-fail', engine: 'claude', cwd: '/tmp/cf', proxyId: 'p1' });
        const a = db.getAgent('capture-fail')!;
        db.updateAgentState('capture-fail', 'active', a.version, {
          tmuxSession: 'agent-capture-fail',
          proxyId: 'p1',
        });

        // Custom ctx: capture throws, everything else succeeds.
        const failCaptureCtx: LifecycleContext = {
          ...ctx,
          proxyDispatch: async (_proxyId, command) => {
            proxyCommands.push(command);
            if (command.action === 'capture') throw new Error('proxy unreachable');
            if (command.action === 'has_session') return { ok: true, data: true };
            return { ok: true };
          },
        };

        // Destroy should still complete; the page should still be written (with
        // the "no tmux capture available" fallback).
        await destroyAgent(failCaptureCtx, 'capture-fail');

        assert.equal(db.getAgent('capture-fail'), undefined, 'destroy must complete despite capture failure');
        const pages = db.listPages();
        const handoffPage = pages.find((p) => p.slug.startsWith('handoff-capture-fail-'));
        assert.ok(handoffPage, 'handoff page should still be created');
        const body = readFileSync(join(pagesDir, handoffPage.slug, 'index.md'), 'utf-8');
        assert.match(body, /no tmux capture available/);
      } finally {
        process.env['PAGES_DIR'] = origPagesDir;
        process.env['PERSONAS_DIR'] = origPersonasDir;
        rmSync(pagesDir, { recursive: true, force: true });
        rmSync(personasDir, { recursive: true, force: true });
      }
    });
  });

  describe('reloadAgent', () => {
    it('queues reload when not immediate', async () => {
      db.createAgent({ name: 'reload-queue', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('reload-queue')!;
      db.updateAgentState('reload-queue', 'active', a.version, {
        tmuxSession: 'agent-reload-queue',
        proxyId: 'p1',
      });

      const result = await reloadAgent(ctx, 'reload-queue', { task: 'check PR' });
      assert.equal(result.reloadQueued, 1);
      assert.equal(result.reloadTask, 'check PR');
    });

    it('executes immediate reload on active agent', async () => {
      db.createAgent({ name: 'reload-imm', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('reload-imm')!;
      db.updateAgentState('reload-imm', 'active', a.version, {
        tmuxSession: 'agent-reload-imm',
        proxyId: 'p1',
      });

      const result = await reloadAgent(ctx, 'reload-imm', { immediate: true });
      assert.equal(result.state, 'active');
      assert.equal(result.reloadQueued, 0);
      assert.ok(result.spawnCount > 0);
      assert.ok(proxyCommands.some(c => c.action === 'kill_session'));
      assert.ok(proxyCommands.some(c => c.action === 'create_session'));
    });
  });

  describe('interruptAgent', () => {
    it('sends interrupt keys', async () => {
      db.createAgent({ name: 'int-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('int-test')!;
      db.updateAgentState('int-test', 'active', a.version, {
        tmuxSession: 'agent-int-test',
        proxyId: 'p1',
      });

      await interruptAgent(ctx, 'int-test');
      const sendKeyCmds = proxyCommands.filter(c => c.action === 'send_keys');
      assert.ok(sendKeyCmds.length >= 2); // Claude sends 3 escapes
    });
  });

  describe('compactAgent', () => {
    it('sends compact command', async () => {
      db.createAgent({ name: 'compact-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('compact-test')!;
      db.updateAgentState('compact-test', 'active', a.version, {
        tmuxSession: 'agent-compact-test',
        proxyId: 'p1',
      });

      await compactAgent(ctx, 'compact-test');
      assert.ok(proxyCommands.some(c => c.action === 'paste'));
    });

    it('skips compaction for engines that do not support it', async () => {
      db.createAgent({ name: 'compact-codex', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('compact-codex')!;
      db.updateAgentState('compact-codex', 'active', a.version, {
        tmuxSession: 'agent-compact-codex',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await compactAgent(ctx, 'compact-codex');
      assert.ok(!proxyCommands.some(c => c.action === 'paste'), 'should not paste when engine has no compact');
      const events = db.getEvents('compact-codex', 5);
      assert.ok(events.some((e: { event: string }) => e.event === 'compact_skipped'), 'should log compact_skipped event');
    });
  });

  describe('killAgent', () => {
    it('kills an active agent', async () => {
      db.createAgent({ name: 'kill-active', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('kill-active')!;
      db.updateAgentState('kill-active', 'active', a.version, {
        tmuxSession: 'agent-kill-active',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await killAgent(ctx, 'kill-active');

      const agent = db.getAgent('kill-active');
      assert.equal(agent?.state, 'suspended');
      assert.ok(proxyCommands.some(c => c.action === 'kill_session'));
    });

    it('kills an agent in spawning state', async () => {
      db.createAgent({ name: 'kill-spawning', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('kill-spawning')!;
      db.updateAgentState('kill-spawning', 'spawning', a.version, {
        tmuxSession: 'agent-kill-spawning',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await killAgent(ctx, 'kill-spawning');

      const agent = db.getAgent('kill-spawning');
      assert.equal(agent?.state, 'suspended');
    });

    it('kills an agent in suspending state', async () => {
      db.createAgent({ name: 'kill-suspending', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('kill-suspending')!;
      db.updateAgentState('kill-suspending', 'suspending', a.version, {
        tmuxSession: 'agent-kill-suspending',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await killAgent(ctx, 'kill-suspending');

      const agent = db.getAgent('kill-suspending');
      assert.equal(agent?.state, 'suspended');
    });

    it('kills an agent in resuming state', async () => {
      db.createAgent({ name: 'kill-resuming', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('kill-resuming')!;
      db.updateAgentState('kill-resuming', 'resuming', a.version, {
        tmuxSession: 'agent-kill-resuming',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await killAgent(ctx, 'kill-resuming');

      const agent = db.getAgent('kill-resuming');
      assert.equal(agent?.state, 'suspended');
    });
  });

  describe('spawnAgent — interrupted by kill', () => {
    it('returns current state if killed during spawn phase 2', async () => {
      db.createAgent({ name: 'spawn-kill', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      let callCount = 0;
      const slowCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          callCount++;
          // After create_session, simulate kill by changing state
          if (command.action === 'create_session') {
            const agent = db.getAgent('spawn-kill')!;
            if (agent.state === 'spawning') {
              db.updateAgentState('spawn-kill', 'suspended', agent.version, {
                tmuxSession: null,
              });
            }
          }
          return { ok: true };
        },
      };

      const result = await spawnAgent(slowCtx, {
        name: 'spawn-kill',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      // Phase 3 should detect state changed and return current state
      assert.equal(result.state, 'suspended');
    });
  });

  describe('startWatchdog', () => {
    it('marks agent failed if still in intermediate state after timeout', async () => {
      db.createAgent({ name: 'wd-stuck', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('wd-stuck')!;
      db.updateAgentState('wd-stuck', 'spawning', a.version, {
        tmuxSession: 'agent-wd-stuck',
        proxyId: 'p1',
      });

      // Use a very short timeout (50ms)
      const timer = startWatchdog(ctx, 'wd-stuck', 'spawning', 50, 'p1', 'agent-wd-stuck');

      // Wait for watchdog to fire
      await new Promise<void>((r) => setTimeout(r, 200));
      clearTimeout(timer);

      const agent = db.getAgent('wd-stuck');
      assert.equal(agent?.state, 'failed');
      assert.ok(agent?.failureReason?.includes('spawning timeout'));
    });

    it('does not mark agent failed if state already changed', async () => {
      db.createAgent({ name: 'wd-ok', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('wd-ok')!;
      db.updateAgentState('wd-ok', 'spawning', a.version, {
        tmuxSession: 'agent-wd-ok',
        proxyId: 'p1',
      });

      // Transition to active before watchdog fires
      const b = db.getAgent('wd-ok')!;
      db.updateAgentState('wd-ok', 'active', b.version, {});

      const timer = startWatchdog(ctx, 'wd-ok', 'spawning', 50, 'p1', 'agent-wd-ok');

      await new Promise<void>((r) => setTimeout(r, 200));
      clearTimeout(timer);

      const agent = db.getAgent('wd-ok');
      assert.equal(agent?.state, 'active'); // watchdog didn't touch it
    });

    it('attempts to kill tmux session on timeout', async () => {
      db.createAgent({ name: 'wd-kill', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('wd-kill')!;
      db.updateAgentState('wd-kill', 'suspending', a.version, {
        tmuxSession: 'agent-wd-kill',
        proxyId: 'p1',
      });

      proxyCommands = [];
      const timer = startWatchdog(ctx, 'wd-kill', 'suspending', 50, 'p1', 'agent-wd-kill');

      await new Promise<void>((r) => setTimeout(r, 200));
      clearTimeout(timer);

      assert.ok(proxyCommands.some(c => c.action === 'kill_session'));
    });
  });

  describe('frontmatter hooks', () => {
    it('spawnAgent uses hookStart instead of adapter command', async () => {
      db.createAgent({ name: 'hook-spawn', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: 'my-custom-spawn-cmd --flag' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'hook-spawn',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('my-custom-spawn-cmd --flag'), 'should use hookStart');
      // Verify the command portion (after &&) uses the hook, not the adapter default.
      // We can't assert !includes('claude') because COLLAB_PERSONA_FILE path may contain it.
      const cmdPart = paste.text.split('&&').pop()!.trim();
      assert.ok(!cmdPart.startsWith('claude '), 'command should not be the claude adapter default');
      assert.ok(paste.text.includes(`COLLAB_AGENT=${shellQuote('hook-spawn')}`), 'should have quoted COLLAB_AGENT');
      assert.ok(paste.text.includes('COLLAB_PERSONA_FILE='), 'should export COLLAB_PERSONA_FILE');
    });

    it('spawnAgent keeps top-level launch env separate from shell-hook env', async () => {
      db.createAgent({
        name: 'hook-spawn-shell-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        launchEnv: {
          GIT_CONFIG_GLOBAL: './agent-shell.gitconfig',
          COLLAB_PERSONA_FILE: '/tmp/bad-persona.md',
        },
        hookStart: JSON.stringify({
          shell: './run.sh',
          env: {
            MY_VAR: 'hello',
          },
        }),
      });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'hook-spawn-shell-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes(`GIT_CONFIG_GLOBAL=${shellQuote('./agent-shell.gitconfig')}`), 'should inject top-level launch env');
      assert.ok(paste.text.includes("MY_VAR='hello'"), 'should preserve hook-local shell env (shell-quoted)');
      assert.ok(!paste.text.includes('/tmp/bad-persona.md'), 'reserved COLLAB_PERSONA_FILE should not be overridden');
      assert.ok(paste.text.includes('./run.sh'), 'should still execute the shell hook command');
    });

    it('spawnAgent falls back to adapter when hookStart is null', async () => {
      db.createAgent({ name: 'hook-spawn-null', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      proxyCommands = [];

      await spawnAgent(ctx, {
        name: 'hook-spawn-null',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('claude'), 'should use adapter command');
      assert.ok(paste.text.includes('COLLAB_PERSONA_FILE='), 'should export COLLAB_PERSONA_FILE during launch');
    });

    it('resumeAgent uses hookResume for existing session', async () => {
      db.createAgent({ name: 'hook-resume', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookResume: 'my-resume-cmd --session' });
      const a = db.getAgent('hook-resume')!;
      db.updateAgentState('hook-resume', 'active', a.version, {
        tmuxSession: 'agent-hook-resume',
        proxyId: 'p1',
        currentSessionId: 'test-session-123',
      });
      // Suspend it first
      const b = db.getAgent('hook-resume')!;
      db.updateAgentState('hook-resume', 'suspended', b.version, {});

      proxyCommands = [];
      await resumeAgent(ctx, 'hook-resume');

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('my-resume-cmd --session'), 'should use hookResume');
      assert.ok(!paste.text.includes('--resume'), 'should not contain adapter resume flag');
      assert.ok(paste.text.includes('COLLAB_PERSONA_FILE='), 'should export COLLAB_PERSONA_FILE');
    });

    it('resumeAgent uses hookStart when no session exists', async () => {
      db.createAgent({ name: 'hook-resume-nosess', engine: 'claude', cwd: '/tmp', proxyId: 'p1', hookStart: 'my-spawn-for-resume', hookResume: 'my-resume-cmd' });
      const a = db.getAgent('hook-resume-nosess')!;
      db.updateAgentState('hook-resume-nosess', 'suspended', a.version, {
        tmuxSession: 'agent-hook-resume-nosess',
        proxyId: 'p1',
        currentSessionId: null,
      });

      proxyCommands = [];
      await resumeAgent(ctx, 'hook-resume-nosess');

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('my-spawn-for-resume'), 'should use hookStart when no session');
      assert.ok(!paste.text.includes('my-resume-cmd'), 'should not use hookResume');
    });

    it('compactAgent uses hookCompact instead of adapter', async () => {
      db.createAgent({
        name: 'hook-compact',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookCompact: 'my-compact-cmd',
        launchEnv: {
          GIT_CONFIG_GLOBAL: './should-not-appear.gitconfig',
        },
      });
      const a = db.getAgent('hook-compact')!;
      db.updateAgentState('hook-compact', 'active', a.version, {
        tmuxSession: 'agent-hook-compact',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await compactAgent(ctx, 'hook-compact');

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should have paste command');
      assert.ok(paste.text.includes('my-compact-cmd'), 'should use hookCompact');
      // Compact is not a launch hook — no env wrapping
      assert.ok(!paste.text.includes('COLLAB_AGENT='), 'compact should not have env wrapping');
      assert.ok(!paste.text.includes('GIT_CONFIG_GLOBAL='), 'top-level launch env should not apply to compact hooks');
    });

    it('compactAgent falls back to adapter compactKeys when hookCompact is null', async () => {
      db.createAgent({ name: 'hook-compact-null', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent('hook-compact-null')!;
      db.updateAgentState('hook-compact-null', 'active', a.version, {
        tmuxSession: 'agent-hook-compact-null',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await compactAgent(ctx, 'hook-compact-null');

      // Claude adapter uses compactKeys (paste /compact), not hookCompact
      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should fall back to adapter compact');
      assert.ok(!paste.text.includes('COLLAB_PERSONA_FILE='), 'should not export COLLAB_PERSONA_FILE');
    });
  });

  describe('pipeline hooks', () => {
    it('dispatches pipeline steps in order during exit', async () => {
      const pipelineHook = JSON.stringify([
        { type: 'keystrokes', actions: [{ keystroke: 'Escape' }] },
        { type: 'shell', command: '/exit' },
        { type: 'keystrokes', actions: [{ keystroke: 'Enter' }] },
      ]);
      db.createAgent({
        name: 'pipeline-exit',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipelineHook,
      });
      const a = db.getAgent('pipeline-exit')!;
      db.updateAgentState('pipeline-exit', 'active', a.version, {
        tmuxSession: 'agent-pipeline-exit',
        proxyId: 'p1',
      });
      proxyCommands = [];

      await suspendAgent(ctx, 'pipeline-exit');

      // Should have: send_keys(Escape), paste(/exit), send_keys(Enter) — session preserved for inspection
      const sendKeys = proxyCommands.filter(c => c.action === 'send_keys');
      const pastes = proxyCommands.filter(c => c.action === 'paste');
      assert.ok(sendKeys.length >= 2, `expected at least 2 send_keys, got ${sendKeys.length}`);
      assert.ok(pastes.length >= 1, `expected at least 1 paste, got ${pastes.length}`);
      const exitPaste = pastes.find(c => 'text' in c && (c as { text: string }).text === '/exit');
      assert.ok(exitPaste, 'should have pasted /exit');
    });
  });

  describe('pipeline env injection', () => {
    it('injects COLLAB_AGENT into first shell step of pipeline start', async () => {
      const startPipeline = JSON.stringify([
        { type: 'shell', command: 'claude --model opus' },
        { type: 'keystroke', key: 'Escape' },
      ]);
      db.createAgent({
        name: 'env-inject-pipeline',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookStart: startPipeline,
      });

      proxyCommands = [];
      const result = await spawnAgent(ctx, {
        name: 'env-inject-pipeline',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      assert.equal(result.state, 'active');
      const paste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text.includes('claude --model opus')) as Extract<ProxyCommand, { action: 'paste' }> | undefined;
      assert.ok(paste, 'should have paste command with claude launch');
      assert.ok(paste!.text.includes(`COLLAB_AGENT=${shellQuote('env-inject-pipeline')}`), 'should include COLLAB_AGENT');
      assert.ok(paste!.text.includes('COLLAB_PERSONA_FILE='), 'should include COLLAB_PERSONA_FILE');
      // Should also have keystroke Escape
      assert.ok(proxyCommands.some(c => c.action === 'send_keys' && 'keys' in c && (c as { keys: string }).keys === 'Escape'));
    });
  });

  describe('wait pipeline step', () => {
    it('pauses execution between pipeline steps', async () => {
      const pipelineHook = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'wait', ms: 100 },
        { type: 'keystrokes', actions: [{ keystroke: 'Enter' }] },
      ]);
      db.createAgent({
        name: 'wait-step-agent',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipelineHook,
      });
      const a = db.getAgent('wait-step-agent')!;
      db.updateAgentState('wait-step-agent', 'active', a.version, {
        tmuxSession: 'agent-wait-step-agent',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'has_session') return { ok: true, data: false };
          return { ok: true };
        },
      };

      proxyCommands = [];
      const start = Date.now();
      await suspendAgent(captureCtx, 'wait-step-agent');
      const elapsed = Date.now() - start;

      // Should have waited at least 100ms (the wait step)
      assert.ok(elapsed >= 90, `expected >= 90ms elapsed, got ${elapsed}ms`);
      // Verify steps executed: paste /exit, then send_keys Enter
      assert.ok(proxyCommands.some(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text === '/exit'));
      assert.ok(proxyCommands.some(c => c.action === 'send_keys' && 'keys' in c && (c as { keys: string }).keys === 'Enter'));
    });
  });

  describe('session capture via exit pipeline', () => {
    it('captures session ID via capture step in exit pipeline on suspend', async () => {
      const exitPipeline = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'codex resume ([0-9a-f-]+)', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-exit-suspend',
        engine: 'codex',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: exitPipeline,
      });
      const a = db.getAgent('capture-exit-suspend')!;
      db.updateAgentState('capture-exit-suspend', 'active', a.version, {
        tmuxSession: 'agent-capture-exit-suspend',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'Session saved.\ncodex resume 019ce018-ff0a-7ba0-9537-e4eb16a75970\n$' };
          }
          if (command.action === 'has_session') {
            return { ok: true, data: false };
          }
          return { ok: true };
        },
      };

      proxyCommands = [];
      const result = await suspendAgent(captureCtx, 'capture-exit-suspend');

      assert.equal(result.state, 'suspended');
      const agent = db.getAgent('capture-exit-suspend')!;
      assert.ok(agent.capturedVars, 'capturedVars should be set');
      assert.equal(agent.capturedVars!['SESSION_ID'], '019ce018-ff0a-7ba0-9537-e4eb16a75970');
      assert.equal(agent.currentSessionId, '019ce018-ff0a-7ba0-9537-e4eb16a75970');
    });

    it('supports uuid shorthand in capture regex', async () => {
      const exitPipeline = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'uuid', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-uuid-shorthand',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: exitPipeline,
      });
      const a = db.getAgent('capture-uuid-shorthand')!;
      db.updateAgentState('capture-uuid-shorthand', 'active', a.version, {
        tmuxSession: 'agent-capture-uuid-shorthand',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'Session: a1b2c3d4-e5f6-7890-abcd-ef1234567890\nModel: opus\n' };
          }
          if (command.action === 'has_session') return { ok: true, data: false };
          return { ok: true };
        },
      };

      proxyCommands = [];
      await suspendAgent(captureCtx, 'capture-uuid-shorthand');

      const agent = db.getAgent('capture-uuid-shorthand')!;
      assert.equal(agent.capturedVars!['SESSION_ID'], 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    });

    it('persists the CLI-chosen session id over the generated one on spawn', async () => {
      // Regression test for the 2026-08-11 fleet-wide resume failure. The
      // orchestrator generates a UUID up front, but a persona whose custom
      // `start` hook omits --session-id leaves the CLI to pick its own. The
      // generated id then names no transcript, and finalize used to write it
      // over the correct id the capture step had just stored — so every later
      // resume failed on an id that had never existed.
      const cliChosenId = 'deadbeef-1111-2222-3333-444444444444';
      const startPipeline = JSON.stringify([
        // Note: no --session-id, exactly as every persona's start hook is written.
        { type: 'shell', command: 'claude --dangerously-skip-permissions' },
        { type: 'shell', command: '/status' },
        { type: 'capture', lines: 30, regex: 'uuid', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'spawn-cli-chosen-session',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookStart: startPipeline,
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: `Session ID: ${cliChosenId}\nModel: opus\n` };
          }
          if (command.action === 'has_session') return { ok: true, data: false };
          return { ok: true };
        },
      };

      proxyCommands = [];
      await spawnAgent(captureCtx, {
        name: 'spawn-cli-chosen-session',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const agent = db.getAgent('spawn-cli-chosen-session')!;
      assert.equal(agent.capturedVars?.['SESSION_ID'], cliChosenId);
      assert.equal(agent.currentSessionId, cliChosenId,
        'finalize must not overwrite the captured session id with the generated one');
    });

    it('keeps the generated session id when the start hook captures nothing', async () => {
      // The reconcile must only defer to a capture that actually happened.
      // A persona with no capture step still needs its generated id persisted.
      db.createAgent({
        name: 'spawn-no-capture-session',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await spawnAgent(ctx, {
        name: 'spawn-no-capture-session',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const agent = db.getAgent('spawn-no-capture-session')!;
      assert.match(
        agent.currentSessionId ?? '',
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        'generated session id should still be persisted when nothing was captured',
      );
    });

    it('refuses to capture a UUID that appears inside a CLI failure line', async () => {
      // Regression test for the resume-deadlock bug
      // (scratch/brain/lifecycle-resume-bug.md). Without the strip-failure-lines
      // guard in lifecycle.ts, the capture step happily extracts the dead UUID
      // from "No conversation found with session ID: <uuid>" and writes it back
      // to the DB as the live session id — kicking off an infinite recovery loop.
      const exitPipeline = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'uuid', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-deadlock-uuid',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: exitPipeline,
      });
      const a = db.getAgent('capture-deadlock-uuid')!;
      db.updateAgentState('capture-deadlock-uuid', 'active', a.version, {
        tmuxSession: 'agent-capture-deadlock-uuid',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return {
              ok: true,
              data: 'No conversation found with session ID: 67749c98-1c7b-4bdb-8f0e-5a1c5ed7e9be\nuser@host:~$ ',
            };
          }
          if (command.action === 'has_session') return { ok: true, data: false };
          return { ok: true };
        },
      };

      proxyCommands = [];
      await suspendAgent(captureCtx, 'capture-deadlock-uuid');

      const agent = db.getAgent('capture-deadlock-uuid')!;
      // The dead UUID from the error message must NOT be captured.
      assert.equal(agent.capturedVars?.['SESSION_ID'], undefined,
        'SESSION_ID must not be captured from a CLI-failure error line');
      assert.equal(agent.currentSessionId, null,
        'currentSessionId must not be written from a CLI-failure error line');
    });

    it('captures a fresh UUID even when the pane also contains a failure line with a different UUID', async () => {
      // A noisier variant of the regression above — scrollback may contain a
      // historical failure line while a live /status output below carries the
      // real session id. The strip filter must remove only the failure line
      // and leave the live UUID intact.
      const exitPipeline = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'uuid', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-prefers-live-uuid',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: exitPipeline,
      });
      const a = db.getAgent('capture-prefers-live-uuid')!;
      db.updateAgentState('capture-prefers-live-uuid', 'active', a.version, {
        tmuxSession: 'agent-capture-prefers-live-uuid',
        proxyId: 'p1',
      });

      const liveUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return {
              ok: true,
              data: [
                'No conversation found with session ID: 11111111-2222-3333-4444-555555555555',
                'Session abc-123 not found',
                `Session: ${liveUuid}`,
                '$',
              ].join('\n'),
            };
          }
          if (command.action === 'has_session') return { ok: true, data: false };
          return { ok: true };
        },
      };

      proxyCommands = [];
      await suspendAgent(captureCtx, 'capture-prefers-live-uuid');

      const agent = db.getAgent('capture-prefers-live-uuid')!;
      assert.equal(agent.capturedVars!['SESSION_ID'], liveUuid);
    });

    it('captures session ID via exit pipeline on reload', async () => {
      const exitPipeline = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'codex resume ([0-9a-f-]+)', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-exit-reload',
        engine: 'codex',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: exitPipeline,
      });
      const a = db.getAgent('capture-exit-reload')!;
      db.updateAgentState('capture-exit-reload', 'active', a.version, {
        tmuxSession: 'agent-capture-exit-reload',
        proxyId: 'p1',
        currentSessionId: null,
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'codex resume abc-def-123\n$' };
          }
          return { ok: true };
        },
      };

      proxyCommands = [];
      const result = await reloadAgent(captureCtx, 'capture-exit-reload', { immediate: true });

      assert.equal(result.state, 'active');
      const agent = db.getAgent('capture-exit-reload')!;
      assert.equal(agent.capturedVars!['SESSION_ID'], 'abc-def-123');
    });

    it('injects launchEnv with shell-quoted values during reload', async () => {
      db.createAgent({
        name: 'reload-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        launchEnv: {
          GIT_COMMITTER_NAME: 'Reload Agent',
        },
      });
      const a = db.getAgent('reload-env')!;
      db.updateAgentState('reload-env', 'active', a.version, {
        tmuxSession: 'agent-reload-env',
        proxyId: 'p1',
        currentSessionId: 'reload-session-123',
      });

      proxyCommands = [];
      const result = await reloadAgent(ctx, 'reload-env', { immediate: true });

      assert.equal(result.state, 'active');
      const paste = proxyCommands.find((c) => c.action === 'paste' && c.text.includes('--resume')) as Extract<ProxyCommand, { action: 'paste' }> | undefined;
      assert.ok(paste, 'should have reload resume paste command');
      assert.ok(paste.text.includes(`COLLAB_AGENT=${shellQuote('reload-env')}`), 'should include base COLLAB_AGENT');
      assert.ok(paste.text.includes("COLLAB_PERSONA_FILE='"), 'should include COLLAB_PERSONA_FILE during reload');
      assert.ok(paste.text.includes(`GIT_COMMITTER_NAME=${shellQuote('Reload Agent')}`), 'should shell-quote launch env during reload');
    });
  });

  describe('pipeline capture steps', () => {
    it('captures variable from pane output and stores in DB', async () => {
      const pipelineHook = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'codex resume ([0-9a-f-]+)', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-pipeline',
        engine: 'codex',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipelineHook,
      });
      const a = db.getAgent('capture-pipeline')!;
      db.updateAgentState('capture-pipeline', 'active', a.version, {
        tmuxSession: 'agent-capture-pipeline',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'Session saved.\ncodex resume 019ce018-ff0a-7ba0-9537-e4eb16a75970\n$' };
          }
          if (command.action === 'has_session') {
            return { ok: true, data: false };
          }
          return { ok: true };
        },
      };

      proxyCommands = [];
      const result = await suspendAgent(captureCtx, 'capture-pipeline');

      assert.equal(result.state, 'suspended');
      // Capture step should have stored SESSION_ID in captured_vars
      const agent = db.getAgent('capture-pipeline')!;
      assert.ok(agent.capturedVars, 'capturedVars should not be null');
      assert.equal(agent.capturedVars!['SESSION_ID'], '019ce018-ff0a-7ba0-9537-e4eb16a75970');
      // SESSION_ID capture should also update currentSessionId for legacy resume
      assert.equal(agent.currentSessionId, '019ce018-ff0a-7ba0-9537-e4eb16a75970');
    });

    it('stores non-SESSION_ID captured variables without updating currentSessionId', async () => {
      const pipelineHook = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 20, regex: 'build: ([a-z0-9]+)', var: 'BUILD_HASH' },
      ]);
      db.createAgent({
        name: 'capture-custom-var',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipelineHook,
      });
      const a = db.getAgent('capture-custom-var')!;
      db.updateAgentState('capture-custom-var', 'active', a.version, {
        tmuxSession: 'agent-capture-custom-var',
        proxyId: 'p1',
        currentSessionId: 'existing-session',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'Completed. build: abc123def\n$' };
          }
          if (command.action === 'has_session') {
            return { ok: true, data: false };
          }
          return { ok: true };
        },
      };

      proxyCommands = [];
      const result = await suspendAgent(captureCtx, 'capture-custom-var');

      assert.equal(result.state, 'suspended');
      const agent = db.getAgent('capture-custom-var')!;
      assert.deepEqual(agent.capturedVars, { BUILD_HASH: 'abc123def' });
    });

    it('does not store when regex does not match', async () => {
      const pipelineHook = JSON.stringify([
        { type: 'shell', command: '/exit' },
        { type: 'capture', lines: 50, regex: 'codex resume ([0-9a-f-]+)', var: 'SESSION_ID' },
      ]);
      db.createAgent({
        name: 'capture-no-match',
        engine: 'codex',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipelineHook,
      });
      const a = db.getAgent('capture-no-match')!;
      db.updateAgentState('capture-no-match', 'active', a.version, {
        tmuxSession: 'agent-capture-no-match',
        proxyId: 'p1',
      });

      const captureCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
          proxyCommands.push(command);
          if (command.action === 'capture') {
            return { ok: true, data: 'No session here\n$' };
          }
          if (command.action === 'has_session') {
            return { ok: true, data: false };
          }
          return { ok: true };
        },
      };

      proxyCommands = [];
      await suspendAgent(captureCtx, 'capture-no-match');

      const agent = db.getAgent('capture-no-match')!;
      assert.equal(agent.capturedVars, null, 'capturedVars should remain null when regex does not match');
    });
  });

  describe('executeCustomButton', () => {
    it('dispatches pipeline steps for a custom button', async () => {
      const buttons = {
        compact: [
          { type: 'shell', command: '/compact' },
          { type: 'keystrokes', actions: [{ keystroke: 'Enter' }] },
        ],
      };
      db.createAgent({
        name: 'custom-btn-agent',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        customButtons: JSON.stringify(buttons),
      });
      const a = db.getAgent('custom-btn-agent')!;
      db.updateAgentState('custom-btn-agent', 'active', a.version, {
        tmuxSession: 'agent-custom-btn-agent',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await executeCustomButton(ctx, 'custom-btn-agent', 'compact');

      const pastes = proxyCommands.filter(c => c.action === 'paste');
      const keys = proxyCommands.filter(c => c.action === 'send_keys');
      assert.ok(pastes.some(c => 'text' in c && (c as { text: string }).text === '/compact'), 'should paste /compact');
      assert.ok(keys.some(c => 'keys' in c && (c as { keys: string }).keys === 'Enter'), 'should send Enter');
    });

    it('throws for non-existent button', async () => {
      db.createAgent({
        name: 'custom-btn-missing',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        customButtons: JSON.stringify({ other: [{ type: 'shell', command: 'echo' }] }),
      });
      const a = db.getAgent('custom-btn-missing')!;
      db.updateAgentState('custom-btn-missing', 'active', a.version, {
        tmuxSession: 'agent-custom-btn-missing',
        proxyId: 'p1',
      });

      await assert.rejects(
        () => executeCustomButton(ctx, 'custom-btn-missing', 'nonexistent'),
        /not found/,
      );
    });

    it('fills in launch variables for a button that relaunches the engine', async () => {
      const buttons = {
        reload: [
          { type: 'shell', command: 'claude --resume $SESSION_ID $ADD_DIR_FLAGS --append-system-prompt-file $PERSONA_PROMPT_FILEPATH' },
        ],
      };
      db.createAgent({
        name: 'custom-btn-reload',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        customButtons: JSON.stringify(buttons),
      });
      const a = db.getAgent('custom-btn-reload')!;
      db.updateAgentState('custom-btn-reload', 'active', a.version, {
        tmuxSession: 'agent-custom-btn-reload',
        proxyId: 'p1',
        currentSessionId: 'sess-123',
      });

      proxyCommands = [];
      await executeCustomButton(ctx, 'custom-btn-reload', 'reload');

      const text = proxyCommands
        .filter(c => c.action === 'paste')
        .map(c => (c as { text: string }).text)
        .find(t => t.startsWith('claude --resume'));
      assert.ok(text, 'should paste the relaunch command');
      assert.ok(!text.includes('$'), `no variable left unfilled: ${text}`);
      assert.match(text, /--append-system-prompt-file \S+/);
      assert.match(text, /--resume sess-123/);
    });

    it('throws for agent with no custom buttons', async () => {
      db.createAgent({
        name: 'custom-btn-none',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });
      const a = db.getAgent('custom-btn-none')!;
      db.updateAgentState('custom-btn-none', 'active', a.version, {
        tmuxSession: 'agent-custom-btn-none',
        proxyId: 'p1',
      });

      await assert.rejects(
        () => executeCustomButton(ctx, 'custom-btn-none', 'anything'),
        /not found/,
      );
    });
  });

  describe('hook dispatch output validation', () => {
    // Golden output tests: verify the exact commands dispatched for each hook type.
    // These catch env wrapping, template interpolation, and pipeline dispatch bugs.

    it('compact dispatches bare command without env wrapping', async () => {
      db.createAgent({
        name: 'golden-compact',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookCompact: '/compact',
      });
      const a = db.getAgent('golden-compact')!;
      db.updateAgentState('golden-compact', 'active', a.version, {
        tmuxSession: 'agent-golden-compact',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await compactAgent(ctx, 'golden-compact');

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should dispatch paste command');
      assert.equal(paste.text, '/compact', 'compact should dispatch bare command, no env wrapping');
      // Enter is now sent as a separate send_keys command (GH #2 fix)
      assert.equal(paste.pressEnter, false, 'paste should not include Enter (split for delay)');
      const enterKey = proxyCommands.find(c => c.action === 'send_keys' && 'keys' in c && (c as { keys: string }).keys === 'Enter');
      assert.ok(enterKey, 'compact should send Enter via send_keys');
    });

    it('compact pipeline dispatches steps without env wrapping', async () => {
      const pipeline = JSON.stringify([
        { type: 'keystroke', key: 'Escape' },
        { type: 'shell', command: '/compact' },
      ]);
      db.createAgent({
        name: 'golden-compact-pipeline',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookCompact: pipeline,
      });
      const a = db.getAgent('golden-compact-pipeline')!;
      db.updateAgentState('golden-compact-pipeline', 'active', a.version, {
        tmuxSession: 'agent-golden-compact-pipeline',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await compactAgent(ctx, 'golden-compact-pipeline');

      const keys = proxyCommands.filter(c => c.action === 'send_keys');
      const pastes = proxyCommands.filter(c => c.action === 'paste');
      assert.ok(keys.some(c => 'keys' in c && (c as { keys: string }).keys === 'Escape'), 'should send Escape');
      assert.ok(pastes.length >= 1, 'should have paste');
      const compactPaste = pastes.find(c => 'text' in c && (c as { text: string }).text === '/compact');
      assert.ok(compactPaste, 'compact paste should be bare /compact without env');
    });

    it('interrupt dispatches bare keystrokes without env wrapping', async () => {
      db.createAgent({
        name: 'golden-interrupt',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });
      const a = db.getAgent('golden-interrupt')!;
      db.updateAgentState('golden-interrupt', 'active', a.version, {
        tmuxSession: 'agent-golden-interrupt',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await interruptAgent(ctx, 'golden-interrupt');

      // Interrupt should only send keystrokes — no paste, no env
      const pastes = proxyCommands.filter(c => c.action === 'paste');
      assert.equal(pastes.length, 0, 'interrupt should not paste anything');
      const keys = proxyCommands.filter(c => c.action === 'send_keys');
      assert.ok(keys.length >= 1, 'interrupt should send at least one keystroke');
    });

    it('exit dispatches bare command without env wrapping', async () => {
      db.createAgent({
        name: 'golden-exit',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: '/exit',
      });
      const a = db.getAgent('golden-exit')!;
      db.updateAgentState('golden-exit', 'active', a.version, {
        tmuxSession: 'agent-golden-exit',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await suspendAgent(ctx, 'golden-exit');

      const paste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text === '/exit') as Extract<ProxyCommand, { action: 'paste' }> | undefined;
      assert.ok(paste, 'exit should dispatch bare /exit');
      // Should NOT have env wrapping
      const envPastes = proxyCommands.filter(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text.includes('COLLAB_AGENT='));
      assert.equal(envPastes.length, 0, 'exit should not have env wrapping');
    });

    it('exit pipeline dispatches steps without env wrapping', async () => {
      const pipeline = JSON.stringify([
        { type: 'keystroke', key: 'Escape' },
        { type: 'shell', command: '/exit' },
      ]);
      db.createAgent({
        name: 'golden-exit-pipeline',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookExit: pipeline,
      });
      const a = db.getAgent('golden-exit-pipeline')!;
      db.updateAgentState('golden-exit-pipeline', 'active', a.version, {
        tmuxSession: 'agent-golden-exit-pipeline',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await suspendAgent(ctx, 'golden-exit-pipeline');

      const exitPaste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text === '/exit');
      assert.ok(exitPaste, 'exit pipeline should paste bare /exit');
    });

    it('custom button dispatches bare command without env wrapping', async () => {
      const buttons = { myaction: [{ type: 'shell', command: '/my-command' }] };
      db.createAgent({
        name: 'golden-custom',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        customButtons: JSON.stringify(buttons),
      });
      const a = db.getAgent('golden-custom')!;
      db.updateAgentState('golden-custom', 'active', a.version, {
        tmuxSession: 'agent-golden-custom',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await executeCustomButton(ctx, 'golden-custom', 'myaction');

      const paste = proxyCommands.find(c => c.action === 'paste') as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'custom button should dispatch paste');
      assert.equal(paste.text, '/my-command', 'custom button should paste bare command');
    });

    it('start dispatches command WITH env wrapping', async () => {
      db.createAgent({
        name: 'golden-start',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookStart: 'claude --model opus',
      });

      proxyCommands = [];
      await spawnAgent(ctx, {
        name: 'golden-start',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text.includes('claude --model opus')) as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'start should dispatch paste with launch command');
      assert.ok(paste.text.includes('COLLAB_AGENT='), 'start SHOULD have env wrapping');
      assert.ok(paste.text.includes('COLLAB_PERSONA_FILE='), 'start SHOULD include persona file');
    });

    it('resume dispatches command WITH env wrapping', async () => {
      db.createAgent({
        name: 'golden-resume',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookResume: 'claude --resume test-session',
      });
      const a = db.getAgent('golden-resume')!;
      db.updateAgentState('golden-resume', 'suspended', a.version, {
        currentSessionId: 'test-session',
        proxyId: 'p1',
      });

      proxyCommands = [];
      await resumeAgent(ctx, 'golden-resume');

      const paste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text.includes('claude --resume')) as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'resume should dispatch paste');
      assert.ok(paste.text.includes('COLLAB_AGENT='), 'resume SHOULD have env wrapping');
    });

    it('start with ShellHook env does NOT duplicate COLLAB_AGENT', async () => {
      // ShellHook format: { shell: "...", env: { CUSTOM: "val" } }
      const hookStart = JSON.stringify({ shell: 'claude --model opus', env: { MY_VAR: 'hello world' } });
      db.createAgent({
        name: 'golden-shell-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
        hookStart,
      });

      proxyCommands = [];
      await spawnAgent(ctx, {
        name: 'golden-shell-env',
        engine: 'claude',
        cwd: '/tmp',
        proxyId: 'p1',
      });

      const paste = proxyCommands.find(c => c.action === 'paste' && 'text' in c && (c as { text: string }).text.includes('claude --model opus')) as Extract<ProxyCommand, { action: 'paste' }>;
      assert.ok(paste, 'should dispatch paste with claude command');
      // Count COLLAB_AGENT occurrences — should be exactly 1 (from withLaunchEnv, not from ShellHook resolver)
      const matches = paste.text.match(/COLLAB_AGENT=/g) || [];
      assert.equal(matches.length, 1, `COLLAB_AGENT should appear exactly once, got ${matches.length}: ${paste.text}`);
      // Custom env should be present and shell-quoted
      assert.ok(paste.text.includes('MY_VAR='), 'custom env should be present');
      assert.ok(paste.text.includes("'hello world'"), 'custom env values should be shell-quoted');
    });
  });
});

describe('claudeAddDirFlags — CLAUDE_ADD_DIRS env → --add-dir flags', () => {
  let savedEnv: string | undefined;

  before(() => {
    savedEnv = process.env['CLAUDE_ADD_DIRS'];
  });

  after(() => {
    if (savedEnv === undefined) delete process.env['CLAUDE_ADD_DIRS'];
    else process.env['CLAUDE_ADD_DIRS'] = savedEnv;
  });

  beforeEach(() => {
    delete process.env['CLAUDE_ADD_DIRS'];
  });

  it('should return empty string when CLAUDE_ADD_DIRS is unset', () => {
    assert.equal(claudeAddDirFlags(), '');
  });

  it('should return empty string for empty CLAUDE_ADD_DIRS', () => {
    process.env['CLAUDE_ADD_DIRS'] = '';
    assert.equal(claudeAddDirFlags(), '');
  });

  it('should emit a single --add-dir flag for one path', () => {
    process.env['CLAUDE_ADD_DIRS'] = '/Users/x/dev/project-a-worktrees';
    assert.equal(claudeAddDirFlags(), `--add-dir '/Users/x/dev/project-a-worktrees'`);
  });

  it('should emit one --add-dir per comma-separated path', () => {
    process.env['CLAUDE_ADD_DIRS'] = '/Users/x/dev/a,/Users/x/dev/b,/Users/x/dev/c';
    assert.equal(
      claudeAddDirFlags(),
      `--add-dir '/Users/x/dev/a' --add-dir '/Users/x/dev/b' --add-dir '/Users/x/dev/c'`,
    );
  });

  it('should trim whitespace around each path', () => {
    process.env['CLAUDE_ADD_DIRS'] = '  /Users/x/dev/a  ,  /Users/x/dev/b  ';
    assert.equal(
      claudeAddDirFlags(),
      `--add-dir '/Users/x/dev/a' --add-dir '/Users/x/dev/b'`,
    );
  });

  it('should skip empty entries from extra commas', () => {
    process.env['CLAUDE_ADD_DIRS'] = '/Users/x/dev/a,,/Users/x/dev/b,';
    assert.equal(
      claudeAddDirFlags(),
      `--add-dir '/Users/x/dev/a' --add-dir '/Users/x/dev/b'`,
    );
  });

  it('should shell-quote paths with spaces correctly', () => {
    process.env['CLAUDE_ADD_DIRS'] = '/Users/x/dev folder/a';
    assert.equal(claudeAddDirFlags(), `--add-dir '/Users/x/dev folder/a'`);
  });

  it('should shell-quote paths with single quotes (defensive)', () => {
    process.env['CLAUDE_ADD_DIRS'] = "/Users/x/d'ev/a";
    // shellQuote replaces ' with '\'' → '/Users/x/d'\''ev/a'
    const result = claudeAddDirFlags();
    assert.ok(result.includes("'\\''"), 'inner single-quote must be shell-escaped');
  });
});

// ── LiteLLM env injection (Phase 1 of /pages/brain-litellm-pilot) ──────────
//
// withLaunchEnv must:
//   - inject ANTHROPIC_BASE_URL + virtual key when LITELLM_PROXY_ENABLED=true,
//     agent is claude-engine, and a key is in litellm-keys.json
//   - NOT inject when LITELLM_PROXY_ENABLED is unset / false
//   - NOT inject when the agent has no key in the keys file (graceful pass-through)
//   - NOT inject for non-claude engines (codex personas hit OpenAI, not Anthropic)
describe('withLaunchEnv — LiteLLM proxy injection (Phase 1)', () => {
  let tmpConfigDir: string;
  let prevConfigDir: string | undefined;
  let prevProxyEnabled: string | undefined;
  let prevProxyUrl: string | undefined;

  function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
    return {
      name: 'test-agent',
      engine: 'claude',
      model: null,
      thinking: null,
      cwd: '/tmp/agent-cwd',
      persona: null,
      permissions: null,
      proxyId: null,
      agentGroup: null,
      account: null,
      launchEnv: null,
      sortOrder: 0,
      hookStart: null,
      hookResume: null,
      hookExit: null,
      hookInterrupt: null,
      hookCompact: null,
      hookReload: null,
      customButtons: null,
      indicators: null,
      sessionId: null,
      state: 'void',
      capturedVars: null,
      version: 1,
      tmuxSessionName: null,
      lastActivity: null,
      spawnCount: 0,
      idleSince: null,
      contextPct: null,
      createdAt: new Date().toISOString(),
      ...overrides,
    } as AgentRecord;
  }

  before(() => {
    tmpConfigDir = mkdtempSync(join(tmpdir(), 'litellm-keys-test-'));
    prevConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    prevProxyEnabled = process.env['LITELLM_PROXY_ENABLED'];
    prevProxyUrl = process.env['LITELLM_PROXY_URL'];
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = tmpConfigDir;
  });

  after(() => {
    rmSync(tmpConfigDir, { recursive: true, force: true });
    if (prevConfigDir !== undefined) process.env['AGENTIC_COLLAB_CONFIG_DIR'] = prevConfigDir;
    else delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    if (prevProxyEnabled !== undefined) process.env['LITELLM_PROXY_ENABLED'] = prevProxyEnabled;
    else delete process.env['LITELLM_PROXY_ENABLED'];
    if (prevProxyUrl !== undefined) process.env['LITELLM_PROXY_URL'] = prevProxyUrl;
    else delete process.env['LITELLM_PROXY_URL'];
  });

  beforeEach(() => {
    _resetLitellmKeysCacheForTesting();
  });

  it('injects ANTHROPIC_BASE_URL + virtual key when LITELLM_PROXY_ENABLED=true and key is present', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-conductor-test-agent-abc12345' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude --some-flag', '/path/to/persona.md');
    assert.match(cmd, /ANTHROPIC_BASE_URL=/);
    assert.match(cmd, /ANTHROPIC_API_KEY=/);
    assert.match(cmd, /sk-conductor-test-agent-abc12345/);
    assert.match(cmd, /http:\/\/litellm-proxy:8080/);
  });

  it('respects LITELLM_PROXY_URL override', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    process.env['LITELLM_PROXY_URL'] = 'http://my-litellm:9999';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-foo' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.match(cmd, /http:\/\/my-litellm:9999/);
    delete process.env['LITELLM_PROXY_URL'];
  });

  it('does NOT inject when LITELLM_PROXY_ENABLED is unset (default behaviour)', () => {
    delete process.env['LITELLM_PROXY_ENABLED'];
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-conductor-test-agent-abc12345' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude --x', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
    assert.doesNotMatch(cmd, /sk-conductor-test-agent/);
  });

  it('does NOT inject when LITELLM_PROXY_ENABLED=false explicitly', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'false';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-foo' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
  });

  it('does NOT inject when keys file is missing (graceful pass-through)', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    // Ensure file doesn't exist
    const keysPath = join(tmpConfigDir, 'litellm-keys.json');
    if (existsSync(keysPath)) rmSync(keysPath);
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
  });

  it('does NOT inject when keys file exists but lacks this agent', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'other-agent': 'sk-other' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
    assert.doesNotMatch(cmd, /sk-other/);
  });

  it('does NOT inject for non-claude engines (codex personas use OpenAI, not Anthropic)', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-foo' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent', engine: 'codex' }), 'codex', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
  });

  it('keeps base COLLAB_AGENT + COLLAB_PERSONA_FILE exports alongside the LiteLLM env (no shadowing)', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 'sk-conductor-test-agent-deadbeef' }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude --x', '/path/to/persona.md');
    assert.match(cmd, /COLLAB_AGENT='test-agent'/);
    assert.match(cmd, /COLLAB_PERSONA_FILE=/);
    assert.match(cmd, /ANTHROPIC_BASE_URL=/);
    assert.match(cmd, /ANTHROPIC_API_KEY=/);
  });

  it('treats malformed keys.json as missing (warns, does not throw)', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), '{ not valid json');
    // Should not throw; just no injection.
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
  });

  it('ignores non-string values in keys.json (defensive against bad provisioning)', () => {
    process.env['LITELLM_PROXY_ENABLED'] = 'true';
    writeFileSync(join(tmpConfigDir, 'litellm-keys.json'), JSON.stringify({ 'test-agent': 42 }));
    const cmd = withLaunchEnv(makeAgent({ name: 'test-agent' }), 'claude', '/p.md');
    assert.doesNotMatch(cmd, /ANTHROPIC_BASE_URL=/);
  });
});

// ── T1: indicator-action keystroke field + $N interpolation guards ─────────
//
// Cherry-picked from sammons/agentic-collab@41fec81. Pre-fix, every default
// indicator action dispatched `keys: undefined` to the proxy because the
// defaults wrote steps as { type: 'keystroke', keystroke: '...' } but the
// executor only read step.key. The $N interpolation path also threw on
// step.key.replace(...) when the field was undefined.
describe('executeIndicatorAction — keystroke field + $N interpolation (T1)', () => {
  let db: Database;
  let tmpDir: string;
  let proxyCommands: ProxyCommand[];
  let ctx: LifecycleContext;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'lifecycle-t1-test-'));
    db = new Database(join(tmpDir, 'test.db'));
  });

  after(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    proxyCommands = [];
    ctx = {
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
        proxyCommands.push(command);
        return { ok: true };
      },
      orchestratorHost: 'http://localhost:3000',
    } as unknown as LifecycleContext;
  });

  function createIndicatorAgent(name: string, indicators: unknown): void {
    db.createAgent({
      name,
      engine: 'claude',
      cwd: '/tmp',
      proxyId: 'p1',
      indicators: JSON.stringify(indicators),
    } as Parameters<typeof db.createAgent>[0]);
    const agent = db.getAgent(name)!;
    db.updateAgentState(name, 'active', agent.version, {
      tmuxSession: `agent-${name}`,
      proxyId: 'p1',
    });
  }

  it('executes an action whose steps use the legacy keystroke field', async () => {
    createIndicatorAgent('indicator-legacy-spelling', [{
      id: 'file-permission',
      regex: 'Do you want to .+\\?',
      badge: 'Needs Approval',
      style: 'warning',
      actions: {
        'Yes': [{ type: 'keystroke', keystroke: '1' }],
      },
    }]);

    proxyCommands = [];
    await executeIndicatorAction(ctx, 'indicator-legacy-spelling', 'file-permission', 'Yes');

    const keys = proxyCommands.filter(c => c.action === 'send_keys');
    assert.deepEqual(
      keys.map(c => (c as { keys: string }).keys),
      ['1'],
      'legacy keystroke-spelled step should dispatch its key',
    );
  });

  it('interpolates $N action keys when steps use the legacy keystroke field', async () => {
    createIndicatorAgent('indicator-legacy-interp', [{
      id: 'approval',
      regex: '(Yes)\\s*/\\s*(No)',
      badge: 'Needs Approval',
      style: 'warning',
      actions: {
        '$1': [{ type: 'keystroke', keystroke: '$1' }],
        '$2': [{ type: 'keystroke', keystroke: '$2' }],
      },
    }]);

    proxyCommands = [];
    const interpCtx: LifecycleContext = {
      ...ctx,
      proxyDispatch: async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
        proxyCommands.push(command);
        if (command.action === 'capture') {
          return { ok: true, data: 'Do it? Yes / No\n' };
        }
        return { ok: true };
      },
    };
    // Pre-fix this threw: TypeError step.key.replace is not a function
    await executeIndicatorAction(interpCtx, 'indicator-legacy-interp', 'approval', 'Yes');

    const keys = proxyCommands.filter(c => c.action === 'send_keys');
    assert.deepEqual(
      keys.map(c => (c as { keys: string }).keys),
      ['Yes'],
      '$1 should interpolate to the regex capture and dispatch it',
    );
  });

  it('skips a keystroke step with neither key nor keystroke without throwing', async () => {
    createIndicatorAgent('indicator-malformed-step', [{
      id: 'broken',
      regex: 'whatever',
      badge: 'Broken',
      style: 'warning',
      actions: {
        'Go': [
          { type: 'keystroke' },
          { type: 'shell', command: 'echo after' },
        ],
      },
    }]);

    proxyCommands = [];
    await executeIndicatorAction(ctx, 'indicator-malformed-step', 'broken', 'Go');

    const keys = proxyCommands.filter(c => c.action === 'send_keys' && (c as { keys?: unknown }).keys !== 'Enter');
    assert.equal(keys.length, 0, 'malformed keystroke step should not dispatch');
    const pastes = proxyCommands.filter(c => c.action === 'paste');
    assert.ok(
      pastes.some(c => 'text' in c && (c as { text: string }).text.includes('echo after')),
      'pipeline should continue past the malformed step',
    );
  });
});

describe('normalizePipelineSteps (T1)', () => {
  it('copies the legacy keystroke field into key and leaves canonical steps alone', () => {
    const normalized = normalizePipelineSteps([
      // legacy spelling smuggled past the type via JSON-shaped data
      JSON.parse('{"type":"keystroke","keystroke":"Enter"}'),
      { type: 'keystroke', key: 'Escape' },
      { type: 'shell', command: 'echo hi' },
    ]);
    assert.deepEqual(normalized, [
      { type: 'keystroke', keystroke: 'Enter', key: 'Enter' },
      { type: 'keystroke', key: 'Escape' },
      { type: 'shell', command: 'echo hi' },
    ]);
  });
});

describe('composeHandoffBody — session pointer', () => {
  const base = {
    name: 'pwa-2611', state: 'idle', engine: 'claude',
    cwd: '/Users/someone/dev/project-a',
  } as unknown as Parameters<typeof composeHandoffBody>[0];

  it('should record the session id and derived transcript path', () => {
    // A handoff is a summary by construction, so the successor sometimes needs
    // detail it did not carry. The session id is the only route back, and it was
    // previously only in the event log, which no agent reads.
    const agent = { ...base, currentSessionId: 'abc-123' } as typeof base;
    const body = composeHandoffBody(agent, 'pwa', 'pane text', [], new Date('2026-08-21T09:00:00Z'));
    assert.match(body, /\*\*Session id:\*\* `abc-123`/);
    assert.match(body, /~\/\.claude\/projects\/-Users-someone-dev-project-a\/abc-123\.jsonl/);
  });

  it('should tell the reader to grep the transcript rather than open it', () => {
    const agent = { ...base, currentSessionId: 'abc-123' } as typeof base;
    const body = composeHandoffBody(agent, 'pwa', '', [], new Date());
    assert.match(body, /Grep that transcript/);
  });

  it('should omit the pointer entirely when no session was ever captured', () => {
    // The regression guard: an agent destroyed before its session id was captured
    // must not emit a transcript path that resolves to nothing.
    const agent = { ...base, currentSessionId: null } as unknown as typeof base;
    const body = composeHandoffBody(agent, 'pwa', '', [], new Date());
    assert.doesNotMatch(body, /Session id/);
    assert.doesNotMatch(body, /\.jsonl/);
  });
});

describe('withLaunchEnv — Seat / Gateway route', () => {
  let tmpConfigDir: string;
  let prevConfigDir: string | undefined;

  const agent = (route: string | null) => ({
    name: 'gw-agent', engine: 'claude', route, launchEnv: null,
  }) as unknown as AgentRecord;

  before(() => {
    tmpConfigDir = mkdtempSync(join(tmpdir(), 'gateway-launch-test-'));
    prevConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = tmpConfigDir;
    writeFileSync(join(tmpConfigDir, 'gateway-settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gw.example' } }));
  });

  after(() => {
    rmSync(tmpConfigDir, { recursive: true, force: true });
    if (prevConfigDir !== undefined) process.env['AGENTIC_COLLAB_CONFIG_DIR'] = prevConfigDir;
    else delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
  });

  it('launches a gateway agent with its gateway settings file and a family model alias', () => {
    const cmd = withLaunchEnv(agent('gateway'), 'claude --model claude-opus-5-5 --settings /x.json', '/p.md');
    assert.match(cmd, new RegExp(`--settings '${join(tmpConfigDir, 'gateway-settings', 'gw-agent.json')}'`));
    assert.match(cmd, /--model opus/);
    assert.match(cmd, /COLLAB_AGENT=/);
  });

  it('leaves a seat agent launch command as written', () => {
    const cmd = withLaunchEnv(agent(null), 'claude --model claude-opus-5-5 --settings /x.json', '/p.md');
    assert.match(cmd, /--model claude-opus-5-5 --settings \/x\.json/);
  });
});

describe('route launch env and custom button routing', () => {
  let tmpConfigDir: string;
  let prevConfigDir: string | undefined;

  const agent = (over: Record<string, unknown> = {}) => ({
    name: 'or-agent', engine: 'claude', route: 'openrouter', routeModel: 'moonshotai/kimi-k2.7-code', launchEnv: null, ...over,
  }) as unknown as AgentRecord;
  const WINDOW_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

  before(() => {
    tmpConfigDir = mkdtempSync(join(tmpdir(), 'route-window-launch-test-'));
    prevConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = tmpConfigDir;
    writeFileSync(join(tmpConfigDir, 'openrouter-settings.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://openrouter.example' },
      models: ['plain/model', { id: 'moonshotai/kimi-k2.7-code', window: 262144 }],
    }));
  });

  after(() => {
    rmSync(tmpConfigDir, { recursive: true, force: true });
    if (prevConfigDir !== undefined) process.env['AGENTIC_COLLAB_CONFIG_DIR'] = prevConfigDir;
    else delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
  });

  it('withLaunchEnv exports the route model window as the compact window', () => {
    const cmd = withLaunchEnv(agent(), 'claude --model x', '/p.md');
    assert.match(cmd, new RegExp(`${WINDOW_KEY}=(')?262144`));
  });

  it('withLaunchEnv lets the persona launchEnv value win over the route window', () => {
    const cmd = withLaunchEnv(agent({ launchEnv: { [WINDOW_KEY]: '123456' } }), 'claude --model x', '/p.md');
    assert.match(cmd, new RegExp(`${WINDOW_KEY}=(')?123456`));
    assert.doesNotMatch(cmd, /262144/);
    assert.equal(cmd.split(`${WINDOW_KEY}=`).length - 1, 1);
  });

  it('withLaunchEnv exports no compact window for a model without one', () => {
    const cmd = withLaunchEnv(agent({ routeModel: 'plain/model' }), 'claude --model x', '/p.md');
    assert.doesNotMatch(cmd, new RegExp(WINDOW_KEY));
  });

  it('routeCustomButtonSteps re-routes only the claude shell step of a pipeline', () => {
    const claudeCmd = "claude --resume X --model 'claude-sonnet-5-5' --settings /a/b.json --effort medium";
    const result = {
      mode: 'pipeline' as const,
      steps: [
        { type: 'keystroke' as const, key: 'Escape' },
        { type: 'shell' as const, command: '/exit' },
        { type: 'wait' as const, ms: 100 },
        { type: 'shell' as const, command: claudeCmd },
      ],
    };
    const out = routeCustomButtonSteps(result, agent());
    assert.equal(out.mode, 'pipeline');
    if (out.mode !== 'pipeline') return;
    assert.deepEqual(out.steps.slice(0, 3), result.steps.slice(0, 3));
    const routed = (out.steps[3] as { command: string }).command;
    assert.notEqual(routed, claudeCmd);
    assert.ok(routed.includes(join(tmpConfigDir, 'openrouter-settings', 'or-agent.json')), routed);
    assert.ok(routed.includes("--model 'moonshotai/kimi-k2.7-code'"), routed);
    assert.match(routed, new RegExp(`export ${WINDOW_KEY}=`));
    assert.ok(!routed.includes('/a/b.json'), routed);
  });

  it('routeCustomButtonSteps omits the window export when the model has none', () => {
    const result = { mode: 'pipeline' as const, steps: [{ type: 'shell' as const, command: 'claude --resume X --settings /a/b.json' }] };
    const out = routeCustomButtonSteps(result, agent({ routeModel: 'plain/model' }));
    assert.ok(out.mode === 'pipeline');
    const routed = (out.steps[0] as { command: string }).command;
    assert.ok(routed.includes("--model 'plain/model'"), routed);
    assert.doesNotMatch(routed, new RegExp(WINDOW_KEY));
  });

  it('routeCustomButtonSteps returns the result unchanged for a seat agent', () => {
    const result = { mode: 'pipeline' as const, steps: [{ type: 'shell' as const, command: 'claude --resume X --settings /a/b.json' }] };
    const copy = structuredClone(result);
    assert.deepEqual(routeCustomButtonSteps(result, agent({ route: null })), copy);
    assert.deepEqual(routeCustomButtonSteps(result, agent({ route: 'seat' })), copy);
  });

  it('routeCustomButtonSteps leaves a non-claude engine alone', () => {
    const result = { mode: 'paste' as const, text: 'claude --resume X' };
    assert.deepEqual(routeCustomButtonSteps(result, agent({ engine: 'codex' })), result);
  });

  it('routeCustomButtonSteps routes paste mode with a claude command, not other text', () => {
    const out = routeCustomButtonSteps({ mode: 'paste', text: "claude --resume X --model 'm' --settings /a/b.json" }, agent());
    assert.ok(out.mode === 'paste');
    assert.ok(out.text.includes(join(tmpConfigDir, 'openrouter-settings', 'or-agent.json')), out.text);
    assert.match(out.text, new RegExp(`export ${WINDOW_KEY}=`));
    assert.deepEqual(routeCustomButtonSteps({ mode: 'paste', text: 'hello there' }, agent()), { mode: 'paste', text: 'hello there' });
  });
});

describe('composeHandoffBody — message length', () => {
  const agent = { name: 'pwa', state: 'idle', engine: 'claude', cwd: null, currentSessionId: null } as unknown as Parameters<typeof composeHandoffBody>[0];
  const msg = (message: string, queueId: number | null) => ({
    id: 1, agent: 'pwa', direction: 'to_agent', sourceAgent: 'tl', targetAgent: 'pwa', topic: 't',
    message, queueId, deliveryStatus: 'delivered', withdrawn: false, createdAt: '2026-12-11T10:00:00Z', fileIds: null,
  }) as unknown as Parameters<typeof composeHandoffBody>[3][number];

  it('quotes a short message in full', () => {
    const body = composeHandoffBody(agent, 'pwa', '', [msg('short note', 5)], new Date());
    assert.match(body, /> short note$/m);
    assert.doesNotMatch(body, /cut at/);
  });

  it('cuts a long message and says where the full text is', () => {
    const long = 'x'.repeat(HANDOFF_MESSAGE_MAX_CHARS + 500);
    const body = composeHandoffBody(agent, 'pwa', '', [msg(long, 72830)], new Date());
    assert.ok(!body.includes(long), 'the full body must not be quoted');
    assert.match(body, new RegExp(`cut at ${HANDOFF_MESSAGE_MAX_CHARS} of ${HANDOFF_MESSAGE_MAX_CHARS + 500} chars; full text: \`collab queue --id 72830\``));
  });

  it('points at the dashboard when the message has no queue id', () => {
    const body = composeHandoffBody(agent, 'pwa', '', [msg('y'.repeat(HANDOFF_MESSAGE_MAX_CHARS + 1), null)], new Date());
    assert.match(body, /full text: the dashboard\]/);
  });
});
