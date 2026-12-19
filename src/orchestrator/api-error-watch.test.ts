import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import { HealthMonitor } from './health-monitor.ts';
import {
  findPaneApiErrors,
  stepApiErrorIncident,
  API_ERROR_STUCK_MS,
} from './api-error-watch.ts';

const FILTER_MSG = 'Request blocked by content filter: Content filter match spans multipart text parts and cannot be redacted';
const FILTER_FINAL = `∷ API Error: 403 ${FILTER_MSG}`;
const FILTER_RETRY = `✻ 403 ${FILTER_MSG} · retrying in 31s · attempt 7/10`;
const OVERLOADED_FINAL = '∷ API Error: 529 Overloaded';
const FOOTER = [
  '─'.repeat(40),
  '❯ ',
  '─'.repeat(40),
  '  ~/dev/Datadog  @preset/deepseek-pref-fp8  ctx: 7% used · 73k in context',
];

function pane(...lines: string[]): string {
  return [...lines, ...FOOTER].join('\n');
}

describe('findPaneApiErrors', () => {
  it('returns null for a healthy pane', () => {
    assert.equal(findPaneApiErrors(pane('❯ hi', '⏺ Hello.')), null);
  });

  it('counts consecutive finished turns that ended on the same error (pane captured from Claude Code)', () => {
    const seen = findPaneApiErrors(pane('❯ say hi', FILTER_FINAL, '❯ again', FILTER_FINAL, '❯ third', FILTER_FINAL));
    assert.deepEqual(seen, {
      signature: `403 ${FILTER_MSG}`,
      kind: 'content_filter',
      finalCount: 3,
      retrying: false,
    });
  });

  it('reports a request still being retried', () => {
    const seen = findPaneApiErrors(pane('❯ brief', FILTER_RETRY));
    assert.equal(seen?.retrying, true);
    assert.equal(seen?.finalCount, 0);
    assert.equal(seen?.kind, 'content_filter');
  });

  it('ignores errors the agent has since recovered from', () => {
    assert.equal(findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL, '❯ b', '⏺ Done, here is the answer.')), null);
  });

  it('restarts the count when the error changes', () => {
    const seen = findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL, '❯ b', OVERLOADED_FINAL, '❯ c', FILTER_FINAL));
    assert.equal(seen?.kind, 'content_filter');
    assert.equal(seen?.finalCount, 1);
  });
});

describe('stepApiErrorIncident', () => {
  const t0 = 1_000_000;

  it('recycles on the first finished content-filter refusal', () => {
    const seen = findPaneApiErrors(pane('❯ a', FILTER_FINAL));
    assert.equal(stepApiErrorIncident(undefined, seen, t0).action, 'alert_and_recycle');
  });

  it('waits for a content-filter retry to finish rather than acting mid-request', () => {
    const seen = findPaneApiErrors(pane('❯ a', FILTER_RETRY));
    const first = stepApiErrorIncident(undefined, seen, t0);
    assert.equal(first.action, 'none');
    assert.equal(stepApiErrorIncident(first.next, seen, t0 + API_ERROR_STUCK_MS * 2).action, 'none');
  });

  it('alerts on the third repeat of another error', () => {
    const two = findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL, '❯ b', OVERLOADED_FINAL));
    const three = findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL, '❯ b', OVERLOADED_FINAL, '❯ c', OVERLOADED_FINAL));
    const first = stepApiErrorIncident(undefined, two, t0);
    assert.equal(first.action, 'none');
    assert.equal(stepApiErrorIncident(first.next, three, t0 + 1000).action, 'alert');
  });

  it('alerts when one error is still on screen after the stuck window', () => {
    const seen = findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL));
    const first = stepApiErrorIncident(undefined, seen, t0);
    assert.equal(first.action, 'none');
    assert.equal(stepApiErrorIncident(first.next, seen, t0 + API_ERROR_STUCK_MS - 1).action, 'none');
    assert.equal(stepApiErrorIncident(first.next, seen, t0 + API_ERROR_STUCK_MS).action, 'alert');
  });

  it('acts once per incident and starts a new one after recovery', () => {
    const seen = findPaneApiErrors(pane('❯ a', FILTER_FINAL));
    const first = stepApiErrorIncident(undefined, seen, t0);
    assert.equal(first.action, 'alert_and_recycle');
    const again = stepApiErrorIncident(first.next, seen, t0 + 5000);
    assert.equal(again.action, 'none');
    const cleared = stepApiErrorIncident(again.next, null, t0 + 6000);
    assert.equal(cleared.next, undefined);
    assert.equal(stepApiErrorIncident(cleared.next, seen, t0 + 7000).action, 'alert_and_recycle');
  });
});

describe('HealthMonitor.checkApiErrors', () => {
  let tmp: string;
  let db: Database;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'api-error-db-'));
    db = new Database(join(tmp, 'test.db'));
    db.createAgent({ name: 'lead-x', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    for (const n of ['filtered', 'overloaded', 'refused-twice']) {
      db.createAgent({ name: n, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    }
  });
  after(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function monitor(recycled: string[]): HealthMonitor {
    const m = new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: async () => ({ ok: true }),
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      recycleLead: () => 'lead-x',
    });
    // Stand in for the real recycle, which needs a live proxy.
    (m as unknown as { runAutoRecycle: (n: string) => Promise<void> }).runAutoRecycle = async (n) => { recycled.push(n); };
    return m;
  }
  const leadAlerts = (agent: string) =>
    db.getDeliverableMessages('lead-x').filter((m) => m.envelope.includes(`${agent} is stuck on an API error`));

  it('tells the lead once and recycles an agent refused by a content filter', () => {
    const recycled: string[] = [];
    const m = monitor(recycled);
    const agent = db.getAgent('filtered')!;
    const seen = findPaneApiErrors(pane('❯ brief', FILTER_FINAL));
    m.checkApiErrors(agent, seen, 1_000_000);
    m.checkApiErrors(agent, seen, 1_000_500);
    assert.deepEqual(recycled, ['filtered']);
    const sent = leadAlerts('filtered');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.envelope, /content filter.*Recycling it now/);
    const ev = db.getEvents('filtered').find((e) => e.event === 'api_error_stuck');
    assert.ok(ev);
  });

  it('alerts without recycling for a repeated error that is not a content filter', () => {
    const recycled: string[] = [];
    const m = monitor(recycled);
    const agent = db.getAgent('overloaded')!;
    m.checkApiErrors(agent, findPaneApiErrors(pane('❯ a', OVERLOADED_FINAL, '❯ b', OVERLOADED_FINAL, '❯ c', OVERLOADED_FINAL)), 1_000_000);
    assert.deepEqual(recycled, []);
    const sent = leadAlerts('overloaded');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.envelope, /529 Overloaded.*needs a recycle or a look/);
  });

  it('does not recycle again inside the cooldown when the refusal comes back', () => {
    const recycled: string[] = [];
    const m = monitor(recycled);
    const agent = db.getAgent('refused-twice')!;
    const seen = findPaneApiErrors(pane('❯ brief', FILTER_FINAL));
    m.checkApiErrors(agent, seen, 1_000_000);
    m.checkApiErrors(agent, null, 1_060_000);
    m.checkApiErrors(agent, seen, 1_120_000);
    assert.deepEqual(recycled, ['refused-twice']);
    const sent = leadAlerts('refused-twice');
    assert.equal(sent.length, 2);
    assert.match(sent[1]!.envelope, /NOT recycled again/);
  });
});
