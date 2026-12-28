import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import { MessageDispatcher } from './message-dispatcher.ts';
import type { AgentState, ProxyCommand, ProxyResponse } from '../shared/types.ts';

describe('MessageDispatcher', () => {
  let db: Database;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dispatcher-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    db.registerProxy('p1', 'tok', 'localhost:3100');
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function setAgentState(name: string, state: AgentState): void {
    const agent = db.getAgent(name)!;
    db.updateAgentState(name, state, agent.version, {
      proxyId: 'p1',
      tmuxSession: `agent-${name}`,
    });
  }

  function makeDispatcher(
    proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>,
  ): MessageDispatcher {
    return new MessageDispatcher({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch,
      orchestratorHost: 'http://localhost:3000',
    });
  }

  it('delivers to active Codex agents without pane capture', async () => {
    db.createAgent({ name: 'codex-active', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
    setAgentState('codex-active', 'active');

    const queued = db.enqueueMessage({
      sourceAgent: null,
      targetAgent: 'codex-active',
      envelope: 'Please review the diff',
    });

    const commands: ProxyCommand[] = [];
    const dispatcher = makeDispatcher(async (_proxyId, command) => {
      commands.push(command);
      if (command.action === 'capture') {
        return { ok: false, error: 'delivery should not capture pane output' };
      }
      return { ok: true };
    });

    const delivered = await dispatcher.tryDeliver('codex-active');

    assert.equal(delivered, true);
    assert.ok(!commands.some(c => c.action === 'capture'));
    assert.equal(commands.filter(c => c.action === 'paste').length, 1);
    assert.equal(db.getPendingMessageById(queued.id)?.status, 'delivered');
  });

  it('drains queued delivery without waiting for an idle transition', async () => {
    db.createAgent({ name: 'codex-drain', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
    setAgentState('codex-drain', 'active');

    const first = db.enqueueMessage({
      sourceAgent: null,
      targetAgent: 'codex-drain',
      envelope: 'First message',
    });
    const second = db.enqueueMessage({
      sourceAgent: null,
      targetAgent: 'codex-drain',
      envelope: 'Second message',
    });

    const commands: ProxyCommand[] = [];
    const dispatcher = makeDispatcher(async (_proxyId, command) => {
      commands.push(command);
      if (command.action === 'capture') {
        return { ok: false, error: 'drain loop should not capture pane output' };
      }
      return { ok: true };
    });

    const dispatcherInternals = MessageDispatcher as unknown as { DRAIN_INTERVAL_MS: number };
    const originalDrainIntervalMs = dispatcherInternals.DRAIN_INTERVAL_MS;
    dispatcherInternals.DRAIN_INTERVAL_MS = 20;

    try {
      const delivered = await dispatcher.tryDeliver('codex-drain');
      assert.equal(delivered, true);
      assert.equal(db.getPendingMessageById(first.id)?.status, 'delivered');
      assert.equal(db.getPendingMessageById(second.id)?.status, 'pending');
      assert.ok(!commands.some(c => c.action === 'capture'));
      assert.equal(commands.filter(c => c.action === 'paste').length, 1);

      // Codex submit actions include a delayed second Enter after the paste.
      await new Promise(resolve => setTimeout(resolve, 1400));

      assert.equal(db.getPendingMessageById(second.id)?.status, 'delivered');
      assert.equal(commands.filter(c => c.action === 'paste').length, 2);
    } finally {
      dispatcher.stop();
      dispatcherInternals.DRAIN_INTERVAL_MS = originalDrainIntervalMs;
    }
  });

  it('a tryDeliver racing an in-flight delivery does not double-paste the same message (T4)', async () => {
    // Cherry-picked from sammons/agentic-collab@543683a. Live incident
    // 2026-06-12 (queue id 315 upstream): a message was pasted twice. The
    // second enqueue-triggered tryDeliver read the head row while the first
    // paste was still in flight — the row stays status='pending' until
    // markMessageDelivered — so both calls pasted the same envelope. The
    // queue showed one cleanly delivered row (markMessageDelivered is
    // idempotent), hiding the duplicate. The deliveriesInFlight guard makes
    // deliverNextMessage exclusive per agent.
    db.createAgent({ name: 'codex-race', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
    setAgentState('codex-race', 'active');

    const queued = db.enqueueMessage({
      sourceAgent: null,
      targetAgent: 'codex-race',
      envelope: 'duplicate-paste test envelope',
    });

    const pastes: string[] = [];
    const dispatcher = makeDispatcher(async (_proxyId, command) => {
      if (command.action === 'paste') {
        pastes.push(command.text);
        // Hold the paste in flight so the racing call overlaps it.
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return { ok: true };
    });

    try {
      const results = await Promise.all([
        dispatcher.tryDeliver('codex-race'),
        dispatcher.tryDeliver('codex-race'),
      ]);

      assert.equal(
        pastes.filter(text => text.includes('duplicate-paste test envelope')).length,
        1,
        `expected exactly one paste of the envelope; pastes=${JSON.stringify(pastes)}`,
      );
      // Exactly one call wins; the loser reports undelivered and defers to the drain loop.
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(db.getPendingMessageById(queued.id)?.status, 'delivered');
    } finally {
      dispatcher.stop();
    }
  });

  describe('messages that could not be delivered', () => {
    const ok = async (): Promise<ProxyResponse> => ({ ok: true });
    function agent(name: string, state: AgentState = 'active'): void {
      db.createAgent({ name, engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
      setAgentState(name, state);
    }
    const age = (id: number, retries = 0) => db.rawDb
      .prepare("UPDATE pending_messages SET created_at = '2020-01-01T00:00:00Z', retry_count = ? WHERE id = ?").run(retries, id);

    it('other agents\' traffic does not postpone a failed message', async () => {
      agent('a-fail');
      agent('a-busy');
      const msg = db.enqueueMessage({ sourceAgent: null, targetAgent: 'a-fail', envelope: 'x' });
      const dispatcher = makeDispatcher(async () => ({ ok: false, error: 'down' }));
      try {
        await dispatcher.tryDeliver('a-fail');
        db.rawDb.prepare("UPDATE pending_messages SET next_attempt_at = '2020-01-01T00:00:00Z' WHERE id = ?").run(msg.id);
        await dispatcher.tryDeliver('a-busy');
        const row = db.getPendingMessageById(msg.id)!;
        assert.equal(row.retryCount, 1);
        assert.equal(row.nextAttemptAt, '2020-01-01T00:00:00Z');
      } finally { dispatcher.stop(); }
    });

    it('the sweep delivers once the proxy is back, and uses no retry while it is away', async () => {
      agent('a-back');
      const msg = db.enqueueMessage({ sourceAgent: null, targetAgent: 'a-back', envelope: 'x' });
      const dispatcher = makeDispatcher(ok);
      try {
        db.removeProxy('p1');
        await dispatcher.sweep();
        assert.equal(db.getPendingMessageById(msg.id)!.status, 'pending');
        assert.equal(db.getPendingMessageById(msg.id)!.retryCount, 0);
        db.registerProxy('p1', 'tok', 'localhost:3100');
        await dispatcher.sweep();
        assert.equal(db.getPendingMessageById(msg.id)!.status, 'delivered');
      } finally { dispatcher.stop(); }
    });

    it('the sweep does not wake a suspended agent', async () => {
      agent('a-susp', 'suspended');
      db.enqueueMessage({ sourceAgent: null, targetAgent: 'a-susp', envelope: 'x' });
      let resumed = 0;
      const dispatcher = new MessageDispatcher({
        db, locks: new LockManager(db.rawDb), proxyDispatch: ok, orchestratorHost: 'http://localhost:3000',
        resumeAgentFn: async () => { resumed++; },
      });
      try { await dispatcher.sweep(); } finally { dispatcher.stop(); }
      assert.equal(resumed, 0);
    });

    it('a message past the age limit fails and the sending agent is told', async () => {
      agent('a-gone', 'failed');
      agent('a-sender');
      const msg = db.enqueueMessage({ sourceAgent: 'a-sender', targetAgent: 'a-gone', envelope: 'x' });
      age(msg.id);
      const dispatcher = makeDispatcher(ok);
      try { await dispatcher.sweep(); } finally { dispatcher.stop(); }
      assert.equal(db.getPendingMessageById(msg.id)!.status, 'failed');
      const notices = db.listPendingMessages('a-sender');
      assert.equal(notices.length, 1);
      assert.match(notices[0]!.envelope, /to a-gone was not delivered/);
    });

    it('a sender that is not an agent is answered on the dashboard, not queued forever', async () => {
      agent('a-gone', 'failed');
      const msg = db.enqueueMessage({ sourceAgent: 'telegram:chat', targetAgent: 'a-gone', envelope: 'x' });
      age(msg.id);
      const shown: string[] = [];
      const dispatcher = new MessageDispatcher({
        db, locks: new LockManager(db.rawDb), proxyDispatch: ok, orchestratorHost: 'http://localhost:3000',
        onDashboardMessage: (m) => { shown.push(m.message); },
      });
      try { await dispatcher.sweep(); } finally { dispatcher.stop(); }
      assert.equal(shown.length, 1);
      assert.equal(db.listPendingMessages('telegram:chat').length, 0);
    });

    it('startup closes messages stranded by the old bug without sending them or telling anyone', async () => {
      agent('a-old');
      agent('a-sender');
      const msg = db.enqueueMessage({ sourceAgent: 'a-sender', targetAgent: 'a-old', envelope: 'x' });
      db.markAttemptStarted(msg.id);
      age(msg.id, 450_000);
      const commands: ProxyCommand[] = [];
      const dispatcher = makeDispatcher(async (_p, c) => { commands.push(c); return { ok: true }; });
      try { await dispatcher.drainPending(); } finally { dispatcher.stop(); }
      assert.equal(db.getPendingMessageById(msg.id)!.status, 'failed');
      assert.equal(commands.length, 0);
      assert.equal(db.listPendingMessages('a-sender').length, 0);
    });

    it('a lock timeout counts as a failed attempt', async () => {
      agent('a-lock');
      const msg = db.enqueueMessage({ sourceAgent: null, targetAgent: 'a-lock', envelope: 'x' });
      const locks = new LockManager(db.rawDb);
      locks.withLock = async () => { throw new Error('Lock timeout'); };
      const dispatcher = new MessageDispatcher({ db, locks, proxyDispatch: ok, orchestratorHost: 'http://localhost:3000' });
      try { await dispatcher.tryDeliver('a-lock'); } finally { dispatcher.stop(); }
      const row = db.getPendingMessageById(msg.id)!;
      assert.equal(row.error, 'Lock timeout');
      assert.equal(row.retryCount, 1);
      assert.equal(row.lastAttemptAt, null);
    });
  });
});
