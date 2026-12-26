import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import { HealthMonitor } from './health-monitor.ts';
import { personaRecycleLead } from './persona.ts';

describe('personaRecycleLead', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'recycle-lead-persona-'));
    writeFileSync(join(dir, 'plain.md'), '---\nengine: claude\n---\nBody\n');
    writeFileSync(join(dir, 'ent-b.md'), '---\nengine: claude\nlead: tl-ent\n---\nBody\n');
    writeFileSync(join(dir, 'quiet.md'), '---\nengine: claude\nlead: none\n---\nBody\n');
    writeFileSync(join(dir, 'tl.md'), '---\nengine: claude\n---\nBody\n');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults to tl when the persona names no lead', () => {
    assert.equal(personaRecycleLead('plain', null, dir), 'tl');
  });

  it('uses the lead the persona names', () => {
    assert.equal(personaRecycleLead('ent-b', null, dir), 'tl-ent');
  });

  it('returns null for lead: none', () => {
    assert.equal(personaRecycleLead('quiet', null, dir), null);
  });

  it('never makes an agent its own lead', () => {
    assert.equal(personaRecycleLead('tl', null, dir), null);
  });

  it('defaults to tl when there is no persona file', () => {
    assert.equal(personaRecycleLead('missing', null, dir), 'tl');
  });
});

describe('HealthMonitor.notifyLeadOfRecycle', () => {
  let tmp: string;
  let db: Database;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'recycle-lead-db-'));
    db = new Database(join(tmp, 'test.db'));
    db.createAgent({ name: 'lead-a', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'worker-a', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'worker-b', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
  });
  after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function monitorWithLead(lead: string | null, queued: string[]): HealthMonitor {
    return new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async () => ({ ok: true }),
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      recycleLead: () => lead,
      onSystemMessageQueued: (n) => { queued.push(n); },
    });
  }
  const notices = (name: string) =>
    db.getDeliverableMessages(name).filter((m) => m.envelope.includes('is back after an automatic recycle'));

  it('queues one message to the lead naming the recycled agent', () => {
    const queued: string[] = [];
    monitorWithLead('lead-a', queued).notifyLeadOfRecycle(db.getAgent('worker-a')!);
    const sent = notices('lead-a');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.envelope, /worker-a is back .* went idle without sending anything/);
    assert.deepEqual(queued, ['lead-a']);
  });

  it('sends nothing when the lead is not a registered agent', () => {
    const queued: string[] = [];
    monitorWithLead('nobody', queued).notifyLeadOfRecycle(db.getAgent('worker-a')!);
    assert.equal(notices('nobody').length, 0);
    assert.deepEqual(queued, []);
  });

  it('sends nothing when there is no lead', () => {
    const queued: string[] = [];
    monitorWithLead(null, queued).notifyLeadOfRecycle(db.getAgent('worker-a')!);
    assert.deepEqual(queued, []);
  });
});

describe('HealthMonitor.settleRecycleNotice', () => {
  let tmp: string;
  let db: Database;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'recycle-settle-db-'));
    db = new Database(join(tmp, 'test.db'));
    for (const name of ['lead-s', 'quiet-one', 'chatty-one', 'sys-only', 'pre-talker', 'idle-wired', 'never-recycled', 'stuck-one', 'stuck-before']) {
      db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    }
  });
  after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  function monitor(queued: string[]): HealthMonitor {
    return new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async () => ({ ok: true }),
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      recycleLead: () => 'lead-s',
      onSystemMessageQueued: (n) => { queued.push(n); },
    });
  }
  // The pending entry is private; seed it the way runAutoRecycle does.
  const markRecycled = (m: HealthMonitor, name: string) =>
    (m as unknown as { pendingRecycleNotice: Map<string, string> }).pendingRecycleNotice.set(name, nowIso());
  const noticesFor = (agent: string) =>
    db.getDeliverableMessages('lead-s').filter((m) => m.envelope.includes(`${agent} is back after an automatic recycle`));
  const events = (agent: string, event: string) =>
    db.getEvents(agent, 50).filter((e) => e.event === event);

  it('tells the lead when the recycled agent went idle without sending anything', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    markRecycled(m, 'quiet-one');
    m.settleRecycleNotice('quiet-one');
    assert.equal(noticesFor('quiet-one').length, 1);
    assert.deepEqual(queued, ['lead-s']);
  });

  it('stays silent and logs a skip when the agent sent a message after coming back', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    markRecycled(m, 'chatty-one');
    db.addDashboardMessage('chatty-one', 'from_agent', 'Back. Nothing owed.', { topic: 'general', sourceAgent: 'chatty-one' });
    m.settleRecycleNotice('chatty-one');
    assert.equal(noticesFor('chatty-one').length, 0);
    assert.deepEqual(queued, []);
    assert.equal(events('chatty-one', 'recycle_lead_notice_skipped').length, 1);
  });

  it('does not count system rows filed under the agent as the agent speaking', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    markRecycled(m, 'sys-only');
    db.addDashboardMessage('sys-only', 'from_agent', '[system] ✓ prompt cleared', { topic: 'indicator', sourceAgent: 'system' });
    db.addDashboardMessage('sys-only', 'from_agent', 'Delivery failed', { topic: 'system' });
    m.settleRecycleNotice('sys-only');
    assert.equal(noticesFor('sys-only').length, 1);
  });

  it('stays silent when the agent got stuck on an API error after coming back', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    markRecycled(m, 'stuck-one');
    db.logEvent('stuck-one', 'api_error_stuck', undefined, { kind: 'content_filter' });
    m.settleRecycleNotice('stuck-one');
    assert.equal(noticesFor('stuck-one').length, 0);
    assert.deepEqual(queued, []);
    assert.match(events('stuck-one', 'recycle_lead_notice_skipped')[0]!.meta!, /api_error_stuck/);
  });

  it('still tells the lead when the API error was before the recycle', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    db.logEvent('stuck-before', 'api_error_stuck', undefined, { kind: 'content_filter' });
    db.rawDb.prepare("UPDATE events SET created_at = ? WHERE agent_name = 'stuck-before'").run('2020-01-01T00:00:00Z');
    markRecycled(m, 'stuck-before');
    m.settleRecycleNotice('stuck-before');
    assert.equal(noticesFor('stuck-before').length, 1);
  });

  it('ignores messages the agent sent before the recycle', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    const old = db.addDashboardMessage('pre-talker', 'from_agent', 'Wrapping up for restart.', { sourceAgent: 'pre-talker' });
    db.rawDb.prepare('UPDATE dashboard_messages SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00Z', old.id);
    markRecycled(m, 'pre-talker');
    m.settleRecycleNotice('pre-talker');
    assert.equal(noticesFor('pre-talker').length, 1);
  });

  it('decides once per recycle: a second idle sends nothing more', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    markRecycled(m, 'quiet-one');
    m.settleRecycleNotice('quiet-one');
    m.settleRecycleNotice('quiet-one');
    assert.deepEqual(queued, ['lead-s']);
  });

  it('makes the decision when the agent goes from active to idle', () => {
    const queued: string[] = [];
    const m = monitor(queued);
    const agent = db.getAgent('idle-wired')!;
    db.updateAgentState('idle-wired', 'active', agent.version);
    markRecycled(m, 'idle-wired');
    (m as unknown as { handleIdleTransitions(a: unknown, idle: boolean): void })
      .handleIdleTransitions(db.getAgent('idle-wired')!, true);
    assert.equal(db.getAgent('idle-wired')!.state, 'idle');
    assert.equal(noticesFor('idle-wired').length, 1);
  });

  it('does nothing for an agent that was not recycled', () => {
    const queued: string[] = [];
    monitor(queued).settleRecycleNotice('never-recycled');
    assert.equal(noticesFor('never-recycled').length, 0);
    assert.deepEqual(queued, []);
  });
});
