import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import { HealthMonitor } from './health-monitor.ts';
import { parseModelCalls, stepModelDrift, TranscriptTail, MODEL_DRIFT_QUIET_MS } from './model-drift.ts';
import { locateSessionTranscript } from './session-transcript.ts';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const OLD = 'deepseek/deepseek-v4.1-flash-1017';
const NEW = 'deepseek/deepseek-v4.1-flash-1214';

/** One transcript line, as Claude Code writes it for one content block of a response. */
function line(id: string, model: string, provider?: string, extra: Record<string, unknown> = {}): string {
  const message: Record<string, unknown> = { id, type: 'message', role: 'assistant', model, content: [] };
  if (provider) message['provider'] = provider;
  return JSON.stringify({ type: 'assistant', timestamp: `2026-12-17T10:00:${id.slice(-2)}Z`, message, ...extra }) + '\n';
}

describe('parseModelCalls', () => {
  it('reads model and provider, one entry per response', () => {
    const text = line('msg_01', OLD, 'Cohere') + line('msg_01', OLD, 'Cohere') + line('msg_02', OLD, 'Doubleword');
    const { calls, lastId } = parseModelCalls(text);
    assert.deepEqual(calls.map((c) => [c.model, c.provider]), [[OLD, 'Cohere'], [OLD, 'Doubleword']]);
    assert.equal(lastId, 'msg_02');
  });

  it('skips synthetic error entries, sidechain entries and non-assistant lines', () => {
    const text =
      line('msg_01', '<synthetic>') +
      line('msg_02', OLD, undefined, { isSidechain: true }) +
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'assistant' } }) + '\n' +
      'not json "assistant"\n' +
      line('msg_03', 'claude-opus-5-5');
    assert.deepEqual(parseModelCalls(text).calls.map((c) => c.model), ['claude-opus-5-5']);
  });

  it('does not count a response twice when its blocks span two reads', () => {
    const first = parseModelCalls(line('msg_01', OLD));
    assert.equal(parseModelCalls(line('msg_01', OLD), first.lastId).calls.length, 0);
  });
});

describe('stepModelDrift', () => {
  const call = (model: string) => ({ model, provider: null, ts: 't' });

  it('takes the first call as a silent baseline', () => {
    const r = stepModelDrift(undefined, [call(OLD), call(OLD)], 0);
    assert.equal(r.state?.model, OLD);
    assert.deepEqual(r.changes, []);
  });

  it('reports a model change, but not a provider change', () => {
    const base = { model: OLD, provider: 'Cohere', lastAlertAt: null };
    assert.deepEqual(stepModelDrift(base, [{ model: OLD, provider: 'Doubleword', ts: 't' }], 0).changes, []);
    const r = stepModelDrift(base, [call(NEW)], 1000);
    assert.deepEqual(r.changes, [{ from: OLD, to: NEW, provider: null, at: 't', alert: true }]);
    assert.equal(r.state?.lastAlertAt, 1000);
  });

  it('records but does not announce flip-flops inside the quiet period, then announces again after it', () => {
    const r1 = stepModelDrift({ model: OLD, provider: null, lastAlertAt: null }, [call(NEW), call(OLD)], 1000);
    assert.deepEqual(r1.changes.map((c) => c.alert), [true, false]);
    const r2 = stepModelDrift(r1.state, [call(NEW)], 1000 + MODEL_DRIFT_QUIET_MS);
    assert.deepEqual(r2.changes.map((c) => c.alert), [true]);
  });
});

describe('TranscriptTail and locateSessionTranscript', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'model-drift-tail-'));
    mkdirSync(join(dir, '-Users-x-proj'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('finds a transcript by session id and returns null for unknown or non-UUID ids', () => {
    const fp = join(dir, '-Users-x-proj', `${SID_A}.jsonl`);
    writeFileSync(fp, '');
    assert.equal(locateSessionTranscript(SID_A, dir), fp);
    assert.equal(locateSessionTranscript(SID_B, dir), null);
    assert.equal(locateSessionTranscript('../etc/passwd', dir), null);
    assert.equal(locateSessionTranscript(SID_A, undefined), null);
  });

  it('returns only calls appended since the last read, and holds back a half-written line', () => {
    const fp = join(dir, '-Users-x-proj', `${SID_A}.jsonl`);
    writeFileSync(fp, line('msg_01', OLD));
    const tail = new TranscriptTail(dir);
    assert.deepEqual(tail.read('a', SID_A)?.map((c) => c.model), [OLD]);
    assert.deepEqual(tail.read('a', SID_A), []);
    const next = line('msg_02', NEW);
    appendFileSync(fp, next.slice(0, 20));
    assert.deepEqual(tail.read('a', SID_A), []);
    appendFileSync(fp, next.slice(20));
    assert.deepEqual(tail.read('a', SID_A)?.map((c) => c.model), [NEW]);
  });

  it('starts over on a new session file and returns null when the file is missing', () => {
    const tail = new TranscriptTail(dir);
    assert.equal(tail.read('b', SID_B), null);
    writeFileSync(join(dir, '-Users-x-proj', `${SID_B}.jsonl`), line('msg_09', NEW));
    assert.deepEqual(tail.read('b', SID_B)?.map((c) => c.model), [NEW]);
  });
});

describe('HealthMonitor.checkModelDrift', () => {
  let tmp: string;
  let projects: string;
  let db: Database;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'model-drift-db-'));
    projects = join(tmp, 'projects');
    mkdirSync(join(projects, '-Users-x-lead'), { recursive: true });
    db = new Database(join(tmp, 'test.db'));
    db.createAgent({ name: 'lead-x', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'routed', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'codexy', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
  });
  after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const monitor = () =>
    new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async () => ({ ok: true }),
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      recycleLead: () => 'lead-x',
      projectsDir: projects,
    });
  const leadAlerts = () => db.getDeliverableMessages('lead-x').filter((m) => m.envelope.includes("routed's model changed"));
  const transcript = (sid: string) => join(projects, '-Users-x-lead', `${sid}.jsonl`);

  it('records a baseline silently, then tells the lead once when the model changes', () => {
    writeFileSync(transcript(SID_A), line('msg_01', OLD, 'Cohere'));
    const m = monitor();
    const agent = { ...db.getAgent('routed')!, currentSessionId: SID_A };
    m.checkModelDrift(agent, 1_000_000);
    assert.equal(leadAlerts().length, 0);
    assert.ok(db.getLastEvent('routed', ['model_baseline']));

    appendFileSync(transcript(SID_A), line('msg_02', NEW, 'Particle AI') + line('msg_03', NEW, 'Cohere'));
    m.checkModelDrift(agent, 1_000_500);
    m.checkModelDrift(agent, 1_001_000);
    const sent = leadAlerts();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.envelope, new RegExp(`from ${OLD} to ${NEW} .*served by Particle AI`));
    const ev = db.getLastEvent('routed', ['model_changed']);
    assert.deepEqual(JSON.parse(ev!.meta!), { from: OLD, to: NEW, provider: 'Particle AI', at: '2026-12-17T10:00:02Z', alerted: true });
  });

  it('remembers the last model across an orchestrator restart and a new session', () => {
    const before = leadAlerts().length;
    writeFileSync(transcript(SID_B), line('msg_10', OLD, 'Cohere'));
    const fresh = monitor();
    fresh.checkModelDrift({ ...db.getAgent('routed')!, currentSessionId: SID_B }, 2_000_000);
    assert.equal(leadAlerts().length, before + 1);
    assert.match(leadAlerts().at(-1)!.envelope, new RegExp(`from ${NEW} to ${OLD}`));
  });

  it('leaves non-Claude engines and agents without a session alone', () => {
    const m = monitor();
    m.checkModelDrift({ ...db.getAgent('codexy')!, currentSessionId: SID_A }, 3_000_000);
    m.checkModelDrift({ ...db.getAgent('routed')!, currentSessionId: null }, 3_000_000);
    assert.equal(db.getLastEvent('codexy', ['model_baseline', 'model_changed']), null);
  });
});
