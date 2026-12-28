import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { LockManager } from '../shared/lock.ts';
import type { ProxyCommand, ProxyResponse } from '../shared/types.ts';
import { HealthMonitor, autoRecoverBackoffMs, parseRecycleThresholdOverrides } from './health-monitor.ts';
import { MessageDispatcher } from './message-dispatcher.ts';

describe('HealthMonitor', () => {
  let db: Database;
  let tmpDir: string;
  let proxyCommands: ProxyCommand[];
  let captureOutput: string;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'health-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    db.registerProxy('p1', 'tok', 'localhost:3100');
  });

  after(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    proxyCommands = [];
    captureOutput = '> \n';
  });

  function makeMonitor(overrides?: Partial<ConstructorParameters<typeof HealthMonitor>[0]>): HealthMonitor {
    const dispatch = overrides?.proxyDispatch ?? (async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      proxyCommands.push(command);
      if (command.action === 'capture') {
        return { ok: true, data: captureOutput };
      }
      if (command.action === 'has_session') {
        return { ok: true, data: true };
      }
      return { ok: true };
    });

    const locks = new LockManager(db.rawDb);

    return new HealthMonitor({
      db,
      locks,
      proxyDispatch: dispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      ...overrides,
    });
  }

  /** Ensure an agent is in active state for testing. */
  function ensureActive(name: string): void {
    const a = db.getAgent(name);
    if (a && a.state !== 'active') {
      db.updateAgentState(name, 'active', a.version, {
        proxyId: 'p1',
        tmuxSession: `agent-${name}`,
      });
    }
  }

  it('starts and stops without error', () => {
    const monitor = makeMonitor();
    monitor.start();
    monitor.start(); // idempotent
    monitor.stop();
    monitor.stop(); // idempotent
  });

  it('should treat never-observed activity as no grace rather than a 1970 timestamp', () => {
    // `lastActivityDetected` is in-memory and empty after a restart. Defaulting
    // it to 0 made the sentinel arithmetic as an epoch date and logged
    // "grace elapsed=1787067671828ms" (~56,000 years) on the first pass after
    // every boot. The transition itself is correct — there is no observed
    // activity to hold the agent active — but the number was nonsense.
    db.createAgent({ name: 'grace-fresh', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a0 = db.getAgent('grace-fresh')!;
    db.updateAgentState('grace-fresh', 'active', a0.version, { tmuxSession: 'agent-grace-fresh', proxyId: 'p1' });

    const monitor = makeMonitor();
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      const a = db.getAgent('grace-fresh')!;
      (monitor as unknown as { handleIdleTransitions(agent: typeof a, isIdle: boolean): void })
        .handleIdleTransitions(a, true);
    } finally {
      console.log = realLog;
    }

    assert.equal(db.getAgent('grace-fresh')!.state, 'idle', 'should still transition with no observed activity');
    const line = lines.find(l => l.includes('grace-fresh')) ?? '';
    assert.match(line, /no activity observed since restart/, 'should say why, not print a sentinel age');
    assert.doesNotMatch(line, /\d{12,}/, 'must not log an epoch-derived elapsed');
  });

  it('should still hold an agent active while inside the grace period', () => {
    // The regression guard for the fix above: when activity WAS observed
    // recently, grace must still suppress the transition.
    db.createAgent({ name: 'grace-held', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a0 = db.getAgent('grace-held')!;
    db.updateAgentState('grace-held', 'active', a0.version, { tmuxSession: 'agent-grace-held', proxyId: 'p1' });

    const monitor = makeMonitor();
    (monitor as unknown as { lastActivityDetected: Map<string, number> })
      .lastActivityDetected.set('grace-held', Date.now());

    const a = db.getAgent('grace-held')!;
    (monitor as unknown as { handleIdleTransitions(agent: typeof a, isIdle: boolean): void })
      .handleIdleTransitions(a, true);

    assert.equal(db.getAgent('grace-held')!.state, 'active', 'recent activity must keep it active');
  });

  it('auto-recycle (Z) triggers on idle + ctx >= 92%, defers when active', () => {
    db.createAgent({ name: 'z-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    let a = db.getAgent('z-test')!;
    db.updateAgentState('z-test', 'idle', a.version, { tmuxSession: 'agent-z-test', proxyId: 'p1' });

    let recycleCalls = 0;
    const monitor = makeMonitor({
      proxyDispatch: async (_p, _c): Promise<ProxyResponse> => {
        // No real proxy interactions; recycle dispatcher records via the lifecycle event log.
        return { ok: true };
      },
    });
    // Stub the recycle path so we can count calls without actually firing lifecycle.
    (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async (_name) => {
      recycleCalls++;
    };

    a = db.getAgent('z-test')!;
    monitor.maybeTriggerAutoRecycle(a, 91);  // below threshold — no fire
    assert.equal(recycleCalls, 0, '91% should NOT trigger');

    monitor.maybeTriggerAutoRecycle(a, 92);  // at threshold — fires
    assert.equal(recycleCalls, 1, '92% on idle should trigger');

    // Cool-down: subsequent call within window does not re-fire
    monitor.maybeTriggerAutoRecycle(a, 95);
    assert.equal(recycleCalls, 1, 'within cool-down should NOT re-trigger');
  });

  it('auto-recycle uses a per-agent override instead of the global threshold', () => {
    db.createAgent({ name: 'z-early', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'z-normal', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    for (const name of ['z-early', 'z-normal']) {
      const rec = db.getAgent(name)!;
      db.updateAgentState(name, 'idle', rec.version, { tmuxSession: `agent-${name}`, proxyId: 'p1' });
    }

    const recycled: string[] = [];
    const monitor = makeMonitor({});
    (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async (name) => { recycled.push(name); };
    (monitor as unknown as { recycleThresholdOverrides: Map<string, number> }).recycleThresholdOverrides =
      new Map([['z-early', 25]]);

    monitor.maybeTriggerAutoRecycle(db.getAgent('z-early')!, 24);
    assert.deepEqual(recycled, [], 'below the override should NOT trigger');
    monitor.maybeTriggerAutoRecycle(db.getAgent('z-early')!, 25);
    assert.deepEqual(recycled, ['z-early'], 'at the override should trigger');
    monitor.maybeTriggerAutoRecycle(db.getAgent('z-normal')!, 25);
    assert.deepEqual(recycled, ['z-early'], 'an agent without an override keeps the global threshold');
  });

  it('auto-recycle logs why an over-limit agent was skipped, once per reason', () => {
    db.createAgent({ name: 'z-skip', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const rec = db.getAgent('z-skip')!;
    db.updateAgentState('z-skip', 'active', rec.version, { tmuxSession: 'agent-z-skip', proxyId: 'p1' });

    const monitor = makeMonitor({});
    (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async () => {};
    (monitor as unknown as { recycleNudgeEnabled: boolean }).recycleNudgeEnabled = false;
    (monitor as unknown as { lastActivityDetected: Map<string, number> })
      .lastActivityDetected.set('z-skip', Date.now() - 5 * 60_000);

    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      const active = db.getAgent('z-skip')!;
      monitor.maybeTriggerAutoRecycle(active, 95);
      monitor.maybeTriggerAutoRecycle(active, 96);
      const skips = () => lines.filter(l => l.includes('z-skip: over restart point but not recycled'));
      assert.equal(skips().length, 1, 'repeat polls with the same reason log once');
      assert.match(skips()[0]!, /\(state=active\).*ctx=95% ≥ 92%.*last screen change 5min ago/);

      monitor.maybeTriggerAutoRecycle({ ...active, state: 'idle' }, 95); // fires, starts cooldown
      monitor.maybeTriggerAutoRecycle({ ...active, state: 'idle' }, 95);
      assert.equal(skips().length, 2, 'a new reason logs again');
      assert.match(skips()[1]!, /\(cooldown\).*30min of cooldown left/);

      monitor.maybeTriggerAutoRecycle(active, 10); // drops below: reason resets
      monitor.maybeTriggerAutoRecycle(active, 95);
      assert.equal(skips().length, 3, 'crossing the limit again logs again');
    } finally {
      console.log = realLog;
    }
  });

  it('describeRecycleConfig reports the threshold and overrides in force', () => {
    const monitor = makeMonitor({});
    assert.match(monitor.describeRecycleConfig(), /overrides: none$/);
    (monitor as unknown as { recycleThresholdOverrides: Map<string, number> }).recycleThresholdOverrides =
      new Map([['tl', 25], ['sfcc', 30]]);
    const line = monitor.describeRecycleConfig();
    assert.match(line, new RegExp(`^auto-recycle at ${HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT}% when idle`));
    assert.match(line, /overrides: tl=25%, sfcc=30%$/);
  });

  it('parseRecycleThresholdOverrides keeps valid entries and skips bad ones', () => {
    assert.deepEqual([...parseRecycleThresholdOverrides(undefined)], []);
    assert.deepEqual([...parseRecycleThresholdOverrides('')], []);
    assert.deepEqual(
      [...parseRecycleThresholdOverrides(' tl:25, sfcc-2:30 ,,')],
      [['tl', 25], ['sfcc-2', 30]],
    );
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (msg: string) => { warned.push(msg); };
    try {
      const parsed = parseRecycleThresholdOverrides('a:0,b:101,c:x,:20,d:2.5,e,f:40');
      assert.deepEqual([...parsed], [['f', 40]]);
      assert.equal(warned.length, 6, 'each bad entry warns once');
    } finally {
      console.warn = warn;
    }
  });

  it('auto-recycle (Z) defers when agent is active (not idle)', () => {
    db.createAgent({ name: 'z-active', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    let a = db.getAgent('z-active')!;
    db.updateAgentState('z-active', 'active', a.version, { tmuxSession: 'agent-z-active', proxyId: 'p1' });

    let recycleCalls = 0;
    const monitor = makeMonitor({});
    (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async () => { recycleCalls++; };

    a = db.getAgent('z-active')!;
    monitor.maybeTriggerAutoRecycle(a, 95);  // 95% but state=active
    assert.equal(recycleCalls, 0, 'active state should NOT trigger recycle');
  });

  describe('start-plus-budget recycle rule', () => {
    type Internals = {
      runAutoRecycle(name: string): Promise<void>;
      recycleBudgetTokens: number;
      recycleCeilingTokens: number;
      recycleThresholdOverrides: Map<string, number>;
      recordContextPercent(agent: unknown, pane: string): void;
    };
    const WINDOW = 1_000_000;
    const tok = (pct: number): number => (pct / 100) * WINDOW;

    function agentWithBaseline(name: string, baseline: number | null, state: 'active' | 'idle' = 'idle') {
      db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(name)!;
      db.updateAgentState(name, state, a.version, { tmuxSession: `agent-${name}`, proxyId: 'p1', baselineTokens: baseline });
      return db.getAgent(name)!;
    }

    function setup(budget: number, ceiling = 0) {
      const monitor = makeMonitor({});
      const internals = monitor as unknown as Internals;
      const recycled: string[] = [];
      internals.runAutoRecycle = async (n) => { recycled.push(n); };
      internals.recycleBudgetTokens = budget;
      internals.recycleCeilingTokens = ceiling;
      return { monitor, internals, recycled };
    }

    it('budget off: behaves exactly as the percent rule, ceiling ignored', () => {
      const a = agentWithBaseline('tok-off', 50_000);
      const { monitor, recycled } = setup(0, 120_000);
      monitor.maybeTriggerAutoRecycle(a, 12, tok(12));  // 120k tokens: would trip the ceiling if it applied
      assert.deepEqual(recycled, [], 'the ceiling must not apply without a budget');
      monitor.maybeTriggerAutoRecycle(a, HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT, tok(HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT));
      assert.deepEqual(recycled, ['tok-off']);
    });

    it('fires at baseline + budget and not below it', () => {
      const a = agentWithBaseline('tok-fire', 60_000);
      const { monitor, recycled } = setup(110_000);
      monitor.maybeTriggerAutoRecycle(a, 16, tok(16));  // 160k < 170k
      assert.deepEqual(recycled, [], 'below baseline + budget');
      monitor.maybeTriggerAutoRecycle(a, 17, tok(17));  // 170k
      assert.deepEqual(recycled, ['tok-fire']);
    });

    it('does not fire when active, and nudges against the same effective threshold', () => {
      const a = agentWithBaseline('tok-nudge', 60_000, 'active');
      const { monitor, recycled } = setup(110_000);
      monitor.maybeTriggerAutoRecycle(a, 16, tok(16));
      assert.equal(db.getDeliverableMessages('tok-nudge').filter((m) => m.envelope.includes('recycle point')).length, 0);
      monitor.maybeTriggerAutoRecycle(a, 17, tok(17));
      const nudges = db.getDeliverableMessages('tok-nudge').filter((m) => m.envelope.includes('recycle point'));
      assert.equal(nudges.length, 1);
      assert.match(nudges[0]!.envelope, /past the 17% recycle point/);
      assert.deepEqual(recycled, []);
    });

    it('the ceiling caps a large baseline', () => {
      const a = agentWithBaseline('tok-cap', 200_000);
      const { monitor, recycled } = setup(110_000, 250_000);
      monitor.maybeTriggerAutoRecycle(a, 24, tok(24));  // 240k < cap 250k
      assert.deepEqual(recycled, []);
      monitor.maybeTriggerAutoRecycle(a, 25, tok(25));  // 250k = cap, well under 200k+110k
      assert.deepEqual(recycled, ['tok-cap']);
    });

    it('a null baseline falls back to the percent rule', () => {
      const a = agentWithBaseline('tok-null', null);
      const { monitor, recycled } = setup(110_000, 250_000);
      monitor.maybeTriggerAutoRecycle(a, 30, tok(30));  // 300k is over the cap, but there is no baseline
      assert.deepEqual(recycled, []);
      monitor.maybeTriggerAutoRecycle(a, HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT, tok(HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT));
      assert.deepEqual(recycled, ['tok-null']);
    });

    it('an unknown window falls back to the percent rule', () => {
      const a = agentWithBaseline('tok-nowin', 60_000);
      const { monitor, recycled } = setup(110_000);
      monitor.maybeTriggerAutoRecycle(a, 50, null);
      assert.deepEqual(recycled, []);
    });

    it('an agent with a per-agent override ignores the token rule', () => {
      const a = agentWithBaseline('tok-override', 60_000);
      const { monitor, internals, recycled } = setup(110_000);
      internals.recycleThresholdOverrides = new Map([['tok-override', 25]]);
      monitor.maybeTriggerAutoRecycle(a, 17, tok(17));  // token rule would fire at 17%
      assert.deepEqual(recycled, [], 'override percent rule is in charge');
      monitor.maybeTriggerAutoRecycle(a, 25, tok(25));
      assert.deepEqual(recycled, ['tok-override']);
    });

    describe('ctx_parse_miss diagnostic', () => {
      function missEvents(name: string): Array<{ candidateLines: string[] }> {
        return db.getEvents(name, 20)
          .filter(e => e.event === 'ctx_parse_miss')
          .map(e => { const m = (e as { meta?: unknown }).meta; return (typeof m === 'string' ? JSON.parse(m) : m) as { candidateLines: string[] }; });
      }

      it('logs the unparsed occupancy line once, and not again while the miss persists', () => {
        const a = agentWithBaseline('miss-novel', null, 'active');
        const { internals } = setup(110_000);
        const pane = 'Opus 5.5\n   Context window 88% full\n> ';
        internals.recordContextPercent(a, pane);
        internals.recordContextPercent(a, pane);
        const events = missEvents('miss-novel');
        assert.equal(events.length, 1, 'deduped per episode');
        assert.deepEqual(events[0]!.candidateLines, ['Context window 88% full']);
        assert.equal(db.getAgent('miss-novel')!.lastContextPct, null, 'parsing is unchanged');
      });

      it('re-arms after a successful parse', () => {
        const a = agentWithBaseline('miss-rearm', null, 'active');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, 'Context window 88% full\n> ');
        internals.recordContextPercent(a, 'Opus 5.5  ctx: 25% used · 102k in context\n> ');
        internals.recordContextPercent(a, 'Context window 91% full\n> ');
        assert.equal(missEvents('miss-rearm').length, 2);
      });

      it('does not log when the printed ctx line parses', () => {
        const a = agentWithBaseline('miss-ok', null, 'active');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, 'Opus 5.5  ctx: 25% used · 102k in context\n> ');
        assert.equal(missEvents('miss-ok').length, 0);
      });

      it('does not log when no occupancy line is shown', () => {
        const a = agentWithBaseline('miss-none', null, 'active');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, '✶ Enchanting… (down 44.1k tokens)\n> ');
        assert.equal(missEvents('miss-none').length, 0);
      });

      it('counts our exact current status line as an occupancy candidate', () => {
        const candidates = (HealthMonitor as unknown as { occupancyCandidateLines(p: string): string[] })
          .occupancyCandidateLines('Opus 5.5  ctx: 25% used · 102k in context\n> ');
        assert.deepEqual(candidates, ['Opus 5.5  ctx: 25% used · 102k in context']);
      });

      it('logs a near-miss of our own format that no parser reads', () => {
        const a = agentWithBaseline('miss-near', null, 'active');
        const { internals } = setup(110_000);
        const line = 'ctx 25% · 102k in context';
        internals.recordContextPercent(a, `${line}\n> `);
        assert.equal(db.getAgent('miss-near')!.lastContextPct, null, 'parsers must not read the near-miss');
        const events = missEvents('miss-near');
        assert.equal(events.length, 1);
        assert.deepEqual(events[0]!.candidateLines, [line]);
      });

      it('does not log for prose that embeds a % near occupancy words', () => {
        const a = agentWithBaseline('miss-prose', null, 'active');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, [
          '  My own context is at 99% - compacting now per the 70% threshold.',
          '  5:02 AM, "1% until auto-compact" confirms near-compaction. The',
          '  4. agent -- 346596kB RSS (2.1%mem). Pane: idle, just auto-compacted;',
          '> ',
        ].join('\n'));
        assert.equal(missEvents('miss-prose').length, 0);
      });
    });

    describe('baseline capture', () => {
      const pane = (pct: number) => `Opus 5\nctx: ${pct}% used\n> `;

      function active(name: string) {
        return agentWithBaseline(name, null, 'active');
      }

      it('records the first non-zero reading only and does not overwrite it', () => {
        const a = active('cap-first');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, pane(0));
        assert.equal(db.getAgent('cap-first')!.baselineTokens, null, 'a zero reading is not a baseline');
        internals.recordContextPercent(a, pane(6));
        assert.equal(db.getAgent('cap-first')!.baselineTokens, 60_000);
        internals.recordContextPercent(a, pane(9));
        assert.equal(db.getAgent('cap-first')!.baselineTokens, 60_000, 'a later reading must not raise the baseline');
        assert.equal(db.getAgent('cap-first')!.lastContextPct, 9);
      });

      it('does not capture without a known window', () => {
        const a = active('cap-nowin');
        const { internals } = setup(110_000);
        internals.recordContextPercent(a, 'ctx: 6% used\n> ');
        assert.equal(db.getAgent('cap-nowin')!.baselineTokens, null);
      });

      it('a fresh HealthMonitor uses the stored baseline instead of re-capturing', () => {
        const a = active('cap-restart');
        const first = setup(110_000);
        first.internals.recordContextPercent(a, pane(6));
        assert.equal(db.getAgent('cap-restart')!.baselineTokens, 60_000);

        // Orchestrator restart mid-session: new monitor, agent now at 9%.
        const second = setup(110_000);
        second.internals.recordContextPercent(db.getAgent('cap-restart')!, pane(9));
        assert.equal(db.getAgent('cap-restart')!.baselineTokens, 60_000);

        // 17% = 60k + 110k fires; had it re-captured at 9% (90k) it would need 20%.
        const idle = db.getAgent('cap-restart')!;
        db.updateAgentState('cap-restart', 'idle', idle.version, {});
        second.internals.recordContextPercent(db.getAgent('cap-restart')!, pane(17));
        assert.deepEqual(second.recycled, ['cap-restart']);
      });

      it('takes the baseline from the printed token count, not percent x model window', () => {
        const a = active('cap-printed');
        const { internals } = setup(110_000);
        // Real Opus 5.5 status line: 25% of the 400k auto-compact window.
        internals.recordContextPercent(a, 'Opus 5.5  ctx: 25% used · 102k in context\n> ');
        assert.equal(db.getAgent('cap-printed')!.baselineTokens, 102_000, 'percent x 1M would give 250k');
      });

      it('recycles on printed tokens: start + budget, regardless of the percent scale', () => {
        const a = active('cap-printed-fire');
        const { internals, recycled } = setup(110_000);
        internals.recordContextPercent(a, 'Opus 5.5  ctx: 25% used · 100k in context\n> ');
        const idle = db.getAgent('cap-printed-fire')!;
        db.updateAgentState('cap-printed-fire', 'idle', idle.version, {});
        internals.recordContextPercent(db.getAgent('cap-printed-fire')!, 'Opus 5.5  ctx: 52% used · 209k in context\n> ');
        assert.deepEqual(recycled, [], '209k is under 100k + 110k; percent x 1M (520k) would have fired');
        internals.recordContextPercent(db.getAgent('cap-printed-fire')!, 'Opus 5.5  ctx: 53% used · 211k in context\n> ');
        assert.deepEqual(recycled, ['cap-printed-fire']);
      });
    });

    it('describeRecycleConfig shows budget and ceiling only when enabled', () => {
      const { monitor, internals } = setup(0);
      assert.doesNotMatch(monitor.describeRecycleConfig(), /start\+/);
      internals.recycleBudgetTokens = 110_000;
      internals.recycleCeilingTokens = 250_000;
      assert.match(monitor.describeRecycleConfig(), new RegExp(`^auto-recycle at start\\+110k \\(cap 250k\\) when idle, else ${HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT}% when idle`));
      internals.recycleCeilingTokens = 0;
      assert.match(monitor.describeRecycleConfig(), /^auto-recycle at start\+110k when idle, else /);
    });
  });

  describe('recycle wrap-up nudge', () => {
    function agentIn(name: string, state: 'active' | 'idle') {
      db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(name)!;
      db.updateAgentState(name, state, a.version, { tmuxSession: `agent-${name}`, proxyId: 'p1' });
      return db.getAgent(name)!;
    }

    function setup() {
      const queued: string[] = [];
      const monitor = makeMonitor({ onSystemMessageQueued: (n) => { queued.push(n); } });
      const recycled: string[] = [];
      (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async (n) => { recycled.push(n); };
      const nudges = (name: string) => db.getDeliverableMessages(name).filter((m) => m.envelope.includes('recycle point'));
      return { monitor, queued, recycled, nudges };
    }

    it('should queue one wrap-up message when a busy agent is over its threshold', () => {
      const a = agentIn('nudge-busy', 'active');
      const { monitor, queued, recycled, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-busy').length, 1);
      assert.deepEqual(queued, ['nudge-busy']);
      assert.deepEqual(recycled, [], 'a busy agent is not recycled');
    });

    it('should not nudge twice in the same threshold crossing', () => {
      const a = agentIn('nudge-once', 'active');
      const { monitor, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 95);
      monitor.maybeTriggerAutoRecycle(a, 96);
      assert.equal(nudges('nudge-once').length, 1);
    });

    it('should not nudge an idle agent, which recycles instead', () => {
      const a = agentIn('nudge-idle', 'idle');
      const { monitor, recycled, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-idle').length, 0);
      assert.deepEqual(recycled, ['nudge-idle']);
    });

    it('should not nudge below the threshold', () => {
      const a = agentIn('nudge-below', 'active');
      const { monitor, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 91);
      assert.equal(nudges('nudge-below').length, 0);
    });

    it('should not nudge when AUTO_RECYCLE_NUDGE is off', () => {
      const a = agentIn('nudge-off', 'active');
      const { monitor, nudges } = setup();
      (monitor as unknown as { recycleNudgeEnabled: boolean }).recycleNudgeEnabled = false;
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-off').length, 0);
      assert.match(monitor.describeRecycleConfig(), /wrap-up nudge off/);
    });

    it('should not nudge an agent still inside the recycle cool-down', () => {
      const a = agentIn('nudge-cool', 'active');
      const { monitor, nudges } = setup();
      (monitor as unknown as { lastAutoRecycleAt: Map<string, number> }).lastAutoRecycleAt.set('nudge-cool', Date.now());
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-cool').length, 0);
    });

    it('should nudge again after the agent recycles and crosses the line again', () => {
      const a = agentIn('nudge-rearm', 'active');
      const { monitor, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 95);
      monitor.maybeTriggerAutoRecycle({ ...a, state: 'idle' }, 95);  // recycle fires, clears the marker
      (monitor as unknown as { lastAutoRecycleAt: Map<string, number> }).lastAutoRecycleAt.clear();
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-rearm').length, 2);
    });

    it('should nudge again after context drops below the threshold', () => {
      const a = agentIn('nudge-drop', 'active');
      const { monitor, nudges } = setup();
      monitor.maybeTriggerAutoRecycle(a, 95);
      monitor.maybeTriggerAutoRecycle(a, 10);
      monitor.maybeTriggerAutoRecycle(a, 95);
      assert.equal(nudges('nudge-drop').length, 2);
    });
  });

  describe('idle reset', () => {
    const MIN = 60_000;
    const WINDOW = 1_000_000;
    const tok = (pct: number): number => (pct / 100) * WINDOW;

    function idleAgent(name: string) {
      db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(name)!;
      db.updateAgentState(name, 'idle', a.version, { tmuxSession: `agent-${name}`, proxyId: 'p1' });
      return db.getAgent(name)!;
    }

    function monitorCountingRecycles() {
      const monitor = makeMonitor({});
      const calls: string[] = [];
      (monitor as unknown as { runAutoRecycle(name: string): Promise<void> }).runAutoRecycle = async (name) => { calls.push(name); };
      return { monitor, calls };
    }

    it('should recycle an agent idle for an hour with 150k+ tokens, and not before the hour', () => {
      const a = idleAgent('ir-hour');
      const { monitor, calls } = monitorCountingRecycles();
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 0);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 59 * MIN);
      assert.equal(calls.length, 0, '59 minutes idle is too soon');
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 60 * MIN);
      assert.deepEqual(calls, ['ir-hour']);
    });

    it('should leave a small conversation alone however long it idles', () => {
      const a = idleAgent('ir-small');
      const { monitor, calls } = monitorCountingRecycles();
      monitor.maybeTriggerIdleReset(a, 14, tok(14), 0);
      monitor.maybeTriggerIdleReset(a, 14, tok(14), 600 * MIN);
      assert.equal(calls.length, 0, '140k tokens is under the 150k floor');
    });

    it('should do nothing when the context window is unknown', () => {
      const a = idleAgent('ir-unknown');
      const { monitor, calls } = monitorCountingRecycles();
      monitor.maybeTriggerIdleReset(a, 90, null, 0);
      monitor.maybeTriggerIdleReset(a, 90, null, 600 * MIN);
      assert.equal(calls.length, 0, 'a guessed window could recycle a healthy agent');
    });

    it('should never recycle an active agent, and restart the idle clock after activity', () => {
      const a = idleAgent('ir-active');
      const { monitor, calls } = monitorCountingRecycles();
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 0);
      monitor.noteActive('ir-active', 50 * MIN);
      monitor.maybeTriggerIdleReset({ ...a, state: 'active' }, 30, tok(30), 70 * MIN);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 80 * MIN);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 139 * MIN);
      assert.equal(calls.length, 0, 'the idle clock restarted at 80 minutes');
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 140 * MIN);
      assert.equal(calls.length, 1);
    });

    it('should not reset again until the agent has done real work after the last reset', () => {
      const a = idleAgent('ir-loop');
      const { monitor, calls } = monitorCountingRecycles();
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 0);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 60 * MIN);
      assert.equal(calls.length, 1);
      // The fresh session's own start-up turn is not real work.
      monitor.noteActive('ir-loop', 62 * MIN);
      monitor.maybeTriggerIdleReset(a, 16, tok(16), 63 * MIN);
      monitor.maybeTriggerIdleReset(a, 16, tok(16), 300 * MIN);
      assert.equal(calls.length, 1, 'start-up alone must not re-arm it');
      // Work that arrives later does re-arm it.
      monitor.noteActive('ir-loop', 400 * MIN);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 410 * MIN);
      monitor.maybeTriggerIdleReset(a, 30, tok(30), 470 * MIN);
      assert.equal(calls.length, 2);
    });
  });

  it('polls active agents and captures pane output', async () => {
    db.createAgent({ name: 'health-a1', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-a1')!;
    db.updateAgentState('health-a1', 'active', a.version, {
      tmuxSession: 'agent-health-a1',
      proxyId: 'p1',
    });

    const monitor = makeMonitor();
    await monitor.pollAll();

    assert.ok(proxyCommands.some(c => c.action === 'capture'));
  });

  it('skips void/suspended agents', async () => {
    db.createAgent({ name: 'health-void', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });

    const monitor = makeMonitor();
    proxyCommands = [];
    await monitor.pollAll();

    // Only health-a1 (active) should be polled, not health-void (void)
    const captureForVoid = proxyCommands.filter(
      c => c.action === 'capture' && 'sessionName' in c && c.sessionName.includes('health-void'),
    );
    assert.equal(captureForVoid.length, 0);
  });

  it('detects idle via screen-diff (unchanged output across polls)', async () => {
    ensureActive('health-a1');
    captureOutput = 'some output\n> '; // static output

    // Same monitor instance for both polls — screen-diff state is per-instance
    const monitor = makeMonitor();

    // First poll — establishes baseline, no transition yet
    await monitor.pollAll();
    assert.equal(db.getAgent('health-a1')?.state, 'active', 'still active after first poll (baseline)');

    // Second poll — same output → not yet at IDLE_THRESHOLD
    await monitor.pollAll();
    assert.equal(db.getAgent('health-a1')?.state, 'active', 'still active after 2 polls (threshold=2)');

    // Third poll — same output → IDLE_THRESHOLD reached → idle
    await monitor.pollAll();
    assert.equal(db.getAgent('health-a1')?.state, 'idle', 'idle after 3 consecutive unchanged polls');
  });

  it('detects active transition when screen changes', async () => {
    // Agent should be idle from previous test
    const a = db.getAgent('health-a1')!;
    assert.equal(a.state, 'idle', 'precondition: agent should be idle');

    // Start with same output to establish baseline, then change it
    captureOutput = 'some output\n> '; // same as last test
    const monitor = makeMonitor();
    await monitor.pollAll(); // baseline with current output

    // Now change the output — this should trigger active transition
    captureOutput = 'new output\n⠋ Processing...';
    await monitor.pollAll();

    const agent = db.getAgent('health-a1');
    assert.equal(agent?.state, 'active');
  });

  it('marks agent failed when capture fails', async () => {
    db.createAgent({ name: 'health-fail', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-fail')!;
    db.updateAgentState('health-fail', 'active', a.version, {
      tmuxSession: 'agent-health-fail',
      proxyId: 'p1',
    });

    const failDispatch = async () => ({ ok: false as const, error: 'Session not found' });
    const failLocks = new LockManager(db.rawDb);
    const failMonitor = new HealthMonitor({
      db,
      locks: failLocks,
      proxyDispatch: failDispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
    });

    // Requires 3 consecutive failures before marking as failed
    await failMonitor.pollAll();
    assert.equal(db.getAgent('health-fail')?.state, 'active', 'still active after 1 failure');
    await failMonitor.pollAll();
    assert.equal(db.getAgent('health-fail')?.state, 'active', 'still active after 2 failures');
    await failMonitor.pollAll();

    const agent = db.getAgent('health-fail');
    assert.equal(agent?.state, 'failed');
    assert.ok(agent?.failureReason?.includes('Health check failed'));
  });

  it('leaves agent state alone when the proxy is unreachable', async () => {
    db.createAgent({ name: 'health-unreach', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-unreach')!;
    db.updateAgentState('health-unreach', 'active', a.version, {
      tmuxSession: 'agent-health-unreach',
      proxyId: 'p1',
    });

    const updates: string[] = [];
    const unreachableDispatch = async () => ({
      ok: false as const,
      unreachable: true,
      error: 'Proxy unreachable after 3 attempts: fetch failed',
    });
    const monitor = new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: unreachableDispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      onAgentUpdate: (name) => updates.push(name),
    });

    // Twice the failure threshold, so a counted failure would have tripped it
    for (let i = 0; i < 6; i++) await monitor.pollAll();

    const agent = db.getAgent('health-unreach');
    assert.equal(agent?.state, 'active');
    assert.equal(agent?.failureReason ?? null, null);
    assert.ok(!updates.includes('health-unreach'), 'should not report a state change');
  });

  it('does not let unreachable polls count toward a real capture failure', async () => {
    db.createAgent({ name: 'health-mixed', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-mixed')!;
    db.updateAgentState('health-mixed', 'active', a.version, {
      tmuxSession: 'agent-health-mixed',
      proxyId: 'p1',
    });

    let reachable = false;
    const mixedDispatch = async () => reachable
      ? { ok: false as const, error: 'Session not found' }
      : { ok: false as const, unreachable: true, error: 'Proxy unreachable after 3 attempts: fetch failed' };
    const monitor = new HealthMonitor({
      db,
      locks: new LockManager(db.rawDb),
      proxyDispatch: mixedDispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
    });

    await monitor.pollAll();
    await monitor.pollAll();
    reachable = true;
    await monitor.pollAll();
    await monitor.pollAll();
    assert.equal(db.getAgent('health-mixed')?.state, 'active', '2 real failures are below the threshold');
    await monitor.pollAll();
    assert.equal(db.getAgent('health-mixed')?.state, 'failed', 'the 3rd real failure trips it');
  });

  it('fires onAgentUpdate callback on state transitions', async () => {
    const updates: string[] = [];
    ensureActive('health-a1');
    captureOutput = 'stable output\nprompt> '; // will be same across polls

    const monitor = makeMonitor({
      onAgentUpdate: (name) => updates.push(name),
    });

    // Need 3 polls with same output for idle transition (baseline + IDLE_THRESHOLD=2)
    await monitor.pollAll();
    await monitor.pollAll();
    await monitor.pollAll();

    assert.ok(updates.includes('health-a1'));
  });

  it('fires onAgentUpdate on capture failure', async () => {
    db.createAgent({ name: 'health-cb-fail', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-cb-fail')!;
    db.updateAgentState('health-cb-fail', 'active', a.version, {
      tmuxSession: 'agent-health-cb-fail',
      proxyId: 'p1',
    });

    const updates: string[] = [];
    const cbFailDispatch = async () => ({ ok: false as const, error: 'Session not found' });
    const cbFailLocks = new LockManager(db.rawDb);
    const failMonitor = new HealthMonitor({
      db,
      locks: cbFailLocks,
      proxyDispatch: cbFailDispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      onAgentUpdate: (name) => updates.push(name),
    });

    // Requires 3 consecutive failures before marking as failed
    await failMonitor.pollAll();
    assert.ok(!updates.includes('health-cb-fail'), 'should not fail after 1 attempt');
    await failMonitor.pollAll();
    assert.ok(!updates.includes('health-cb-fail'), 'should not fail after 2 attempts');
    await failMonitor.pollAll();
    assert.ok(updates.includes('health-cb-fail'), 'should fail after 3 attempts');
  });

  it('records context % without triggering compact or reload', async () => {
    db.createAgent({ name: 'health-compact', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-compact')!;
    db.updateAgentState('health-compact', 'active', a.version, {
      tmuxSession: 'agent-health-compact',
      proxyId: 'p1',
    });

    captureOutput = 'some output\n95% context remaining\n> ';

    const monitor = makeMonitor();
    proxyCommands = [];
    await monitor.pollAll();

    // Context % should be recorded in DB
    const updated = db.getAgent('health-compact')!;
    assert.equal(updated.lastContextPct, 95);

    // No compact or reload actions — only capture commands
    const nonCapture = proxyCommands.filter(c => c.action !== 'capture' && c.action !== 'pane_activity');
    assert.equal(nonCapture.length, 0, 'should not send any compact/reload commands');
  });

  it('fires onMessageDelivered callback after successful delivery', async () => {
    db.createAgent({ name: 'health-cb-deliver', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-cb-deliver')!;
    db.updateAgentState('health-cb-deliver', 'active', a.version, {
      tmuxSession: 'agent-health-cb-deliver',
      proxyId: 'p1',
    });

    db.enqueueMessage({
      sourceAgent: 'sender',
      targetAgent: 'health-cb-deliver',
      envelope: '[from: sender]: callback test',
    });

    captureOutput = 'some output\n> ';

    const deliveredAgents: string[] = [];
    const locks = new LockManager(db.rawDb);
    const dispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      proxyCommands.push(command);
      if (command.action === 'capture') return { ok: true, data: captureOutput };
      if (command.action === 'has_session') return { ok: true, data: true };
      return { ok: true };
    };
    const dispatcher = new MessageDispatcher({
      db,
      locks,
      proxyDispatch: dispatch,
      orchestratorHost: 'http://localhost:3000',
      onMessageDelivered: (name) => deliveredAgents.push(name),
    });

    await dispatcher.tryDeliver('health-cb-deliver');
    assert.ok(deliveredAgents.includes('health-cb-deliver'));
  });

  it('does not deliver messages during poll (delivery is dispatcher-only)', async () => {
    db.createAgent({ name: 'health-deliver', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-deliver')!;
    db.updateAgentState('health-deliver', 'active', a.version, {
      tmuxSession: 'agent-health-deliver',
      proxyId: 'p1',
    });

    // Enqueue a message
    db.enqueueMessage({
      sourceAgent: 'other-agent',
      targetAgent: 'health-deliver',
      envelope: '[from: other-agent]: hello',
    });

    captureOutput = 'stable output for delivery\n> ';

    const monitor = makeMonitor();
    proxyCommands = [];

    // Two polls: baseline + idle detection
    await monitor.pollAll();
    await monitor.pollAll();

    // Health monitor should NOT have pasted anything — only capture + pane_activity commands
    const nonCapture = proxyCommands.filter(c => c.action !== 'capture' && c.action !== 'pane_activity' && c.action !== 'pane_activity');
    assert.equal(nonCapture.length, 0, 'health monitor should not deliver messages');
  });

  it('retries failed delivery with backoff (via dispatcher)', async () => {
    db.createAgent({ name: 'health-retry', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-retry')!;
    db.updateAgentState('health-retry', 'active', a.version, {
      tmuxSession: 'agent-health-retry',
      proxyId: 'p1',
    });

    const queued = db.enqueueMessage({
      sourceAgent: 'sender',
      targetAgent: 'health-retry',
      envelope: '[from: sender]: will fail',
    });

    captureOutput = 'retry test output\n> ';

    const retryDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') return { ok: true, data: captureOutput };
      if (command.action === 'has_session') return { ok: true, data: true };
      if (command.action === 'paste') return { ok: false, error: 'tmux paste failed' };
      return { ok: true };
    };
    const retryLocks = new LockManager(db.rawDb);
    const retryDispatcher = new MessageDispatcher({
      db, locks: retryLocks, proxyDispatch: retryDispatch, orchestratorHost: 'http://localhost:3000',
    });

    // Delivery via dispatcher (not health monitor)
    await retryDispatcher.tryDeliver('health-retry');

    const updated = db.getPendingMessageById(queued.id)!;
    assert.equal(updated.retryCount, 1);
    assert.equal(updated.status, 'pending');
    assert.ok(updated.nextAttemptAt !== null);

    retryDispatcher.stop();
  });

  it('scheduleQuickPoll triggers a one-shot poll after ~1s', async () => {
    ensureActive('health-a1');
    captureOutput = 'quick-poll-test output\n> ';

    const updates: string[] = [];
    const monitor = makeMonitor({
      onAgentUpdate: (name) => updates.push(name),
    });

    // Establish baseline + build up unchangedCount with polls
    await monitor.pollAll(); // baseline
    await monitor.pollAll(); // unchangedCount = 1

    // Reset agent to active for the quick poll transition test
    ensureActive('health-a1');

    monitor.scheduleQuickPoll('health-a1');
    // Duplicate should be deduplicated
    monitor.scheduleQuickPoll('health-a1');

    // Wait for the 1s timer to fire
    await new Promise<void>((resolve) => setTimeout(resolve, 1200));

    // Quick poll sees same output → unchangedCount reaches IDLE_THRESHOLD → idle
    const agent = db.getAgent('health-a1');
    assert.equal(agent?.state, 'idle');

    monitor.stop();
  });

  it('stop() clears pending quick poll timers', () => {
    const monitor = makeMonitor();
    monitor.scheduleQuickPoll('health-a1');
    monitor.stop(); // should not throw, timers cleared
  });

  it('auto-replies to sender on permanent failure (via dispatcher)', async () => {
    db.createAgent({ name: 'health-autoreply', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-autoreply')!;
    db.updateAgentState('health-autoreply', 'active', a.version, {
      tmuxSession: 'agent-health-autoreply',
      proxyId: 'p1',
    });

    db.createAgent({ name: 'notify-me', engine: 'claude', cwd: '/tmp' });

    // Enqueue and pre-fail 4 times so next failure is permanent
    const queued = db.enqueueMessage({
      sourceAgent: 'notify-me',
      targetAgent: 'health-autoreply',
      envelope: '[from: notify-me]: permanent fail',
    });
    for (let i = 0; i < 4; i++) {
      db.markAttemptStarted(queued.id);
      db.markAttemptFailed(queued.id, `fail ${i + 1}`);
    }
    // Clear next_attempt_at so it's deliverable
    db.rawDb.prepare(`UPDATE pending_messages SET next_attempt_at = NULL WHERE id = ?`).run(queued.id);

    captureOutput = 'autoreply-test output\n> ';

    const autoReplyDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') return { ok: true, data: captureOutput };
      if (command.action === 'has_session') return { ok: true, data: true };
      if (command.action === 'paste') return { ok: false, error: 'final failure' };
      return { ok: true };
    };
    const autoReplyLocks = new LockManager(db.rawDb);
    const autoReplyDispatcher = new MessageDispatcher({
      db, locks: autoReplyLocks, proxyDispatch: autoReplyDispatch, orchestratorHost: 'http://localhost:3000',
    });

    // Delivery via dispatcher directly (not health monitor)
    await autoReplyDispatcher.tryDeliver('health-autoreply');

    // Original message should be permanently failed
    const updated = db.getPendingMessageById(queued.id)!;
    assert.equal(updated.status, 'failed');

    // Auto-reply should be enqueued to the sender
    const senderMessages = db.getDeliverableMessages('notify-me');
    assert.ok(senderMessages.length >= 1);
    assert.ok(senderMessages.some(m => m.envelope.includes('[system]')));

    autoReplyDispatcher.stop();
  });

  it('drains queued messages after first delivery', async () => {
    db.createAgent({ name: 'health-drain', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-drain')!;
    db.updateAgentState('health-drain', 'active', a.version, {
      tmuxSession: 'agent-health-drain',
      proxyId: 'p1',
    });

    // Enqueue two messages
    const msg1 = db.enqueueMessage({ sourceAgent: 'sender', targetAgent: 'health-drain', envelope: '[from: sender]: msg1' });
    const msg2 = db.enqueueMessage({ sourceAgent: 'sender', targetAgent: 'health-drain', envelope: '[from: sender]: msg2' });

    // The dispatcher no longer waits for idle, so the drain loop can deliver immediately.
    let deliveryCount = 0;
    const drainDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') {
        // After first delivery, simulate agent going active then idle again
        return { ok: true, data: 'some output\n> ' }; // always idle for test
      }
      if (command.action === 'has_session') return { ok: true, data: true };
      if (command.action === 'paste') {
        deliveryCount++;
        return { ok: true };
      }
      return { ok: true };
    };

    const drainLocks = new LockManager(db.rawDb);
    const drainDispatcher = new MessageDispatcher({
      db, locks: drainLocks, proxyDispatch: drainDispatch, orchestratorHost: 'http://localhost:3000',
    });

    // First delivery
    const delivered = await drainDispatcher.tryDeliver('health-drain');
    assert.ok(delivered, 'first message should be delivered');
    assert.equal(deliveryCount, 1);

    // Drain timer is scheduled — wait for it to fire (6s), plus the check that the text left the input box
    await new Promise(resolve => setTimeout(resolve, 7500));

    // Second message should have been delivered by drain
    assert.equal(deliveryCount, 2);

    const updated1 = db.getPendingMessageById(msg1.id)!;
    const updated2 = db.getPendingMessageById(msg2.id)!;
    assert.equal(updated1.status, 'delivered');
    assert.equal(updated2.status, 'delivered');

    drainDispatcher.stop();
  });

  it('detects idle on first poll after self-heal (screen-diff baseline)', async () => {
    // Screen-diff needs 2 polls with same output to detect idle.
    db.createAgent({ name: 'health-selfheal', engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-selfheal')!;
    db.updateAgentState('health-selfheal', 'active', a.version, {
      tmuxSession: 'agent-health-selfheal',
      proxyId: 'p1',
    });

    captureOutput = 'some output\n› ';

    const healDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') return { ok: true, data: captureOutput };
      return { ok: true };
    };

    const healLocks = new LockManager(db.rawDb);
    const healMonitor = new HealthMonitor({
      db, locks: healLocks, proxyDispatch: healDispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
    });

    // First poll establishes baseline
    await healMonitor.pollAll();
    assert.equal(db.getAgent('health-selfheal')?.state, 'active', 'still active after baseline poll');

    // Second poll — same output → not yet idle
    await healMonitor.pollAll();
    assert.equal(db.getAgent('health-selfheal')?.state, 'active', 'still active (threshold=2)');

    // Third poll — same output → idle
    await healMonitor.pollAll();
    assert.equal(db.getAgent('health-selfheal')?.state, 'idle', 'idle after 3 consecutive unchanged polls');

    healMonitor.stop();
  });

  it('stop() clears drain timers', async () => {
    db.createAgent({ name: 'health-drain-stop', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent('health-drain-stop')!;
    db.updateAgentState('health-drain-stop', 'active', a.version, {
      tmuxSession: 'agent-health-drain-stop',
      proxyId: 'p1',
    });

    db.enqueueMessage({ sourceAgent: 'sender', targetAgent: 'health-drain-stop', envelope: '[from: sender]: msg1' });
    db.enqueueMessage({ sourceAgent: 'sender', targetAgent: 'health-drain-stop', envelope: '[from: sender]: msg2' });

    let deliveryCount = 0;
    const stopDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') return { ok: true, data: 'some output\n> ' };
      if (command.action === 'has_session') return { ok: true, data: true };
      if (command.action === 'paste') { deliveryCount++; return { ok: true }; }
      return { ok: true };
    };

    const stopLocks = new LockManager(db.rawDb);
    const stopDispatcher = new MessageDispatcher({
      db, locks: stopLocks, proxyDispatch: stopDispatch, orchestratorHost: 'http://localhost:3000',
    });

    await stopDispatcher.tryDeliver('health-drain-stop');
    assert.equal(deliveryCount, 1);

    // Stop before drain fires
    stopDispatcher.stop();

    await new Promise(resolve => setTimeout(resolve, 6500));
    // Should still be 1 — drain was cancelled
    assert.equal(deliveryCount, 1);
  });

  it('detects CLI exit to bare shell prompt and marks agent failed', async () => {
    const agentName = 'health-cli-exit';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    // Pane output shows "No conversation found" and a bash prompt
    captureOutput = [
      'No conversation found with session ID: 353062a5-fe5b-4305-bb7c-ab9d09ce492b',
      'sammons@crankshaft:~/Desktop/claude_home$ ',
    ].join('\n');

    const monitor = makeMonitor();

    // First poll: increments counter but doesn't fail yet (need 2 consecutive)
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'active');

    // Second poll: confirms CLI exit, marks as failed
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    const final = db.getAgent(agentName)!;
    assert.equal(final.state, 'failed');
    assert.ok(final.failureReason?.includes('session not found'));
  });

  it('detects zsh prompt (macOS default)', async () => {
    const agentName = 'health-cli-exit-zsh';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    captureOutput = 'user@macbook ~ % \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'failed');
  });

  it('detects root prompt', async () => {
    const agentName = 'health-cli-exit-root';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    captureOutput = 'root@server:~# \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'failed');
  });

  it('detects exit message even without shell prompt match', async () => {
    const agentName = 'health-cli-exit-msg';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    // Exotic prompt format but clear exit message
    captureOutput = 'No conversation found with session ID: abc-123\n→ \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'failed');
  });

  it('does not false-positive on normal Claude prompt', async () => {
    const agentName = 'health-no-false-pos';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    // Normal Claude output with ❯ prompt
    captureOutput = '❯ \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.notEqual(db.getAgent(agentName)!.state, 'failed'); // must not false-positive on CLI prompt
  });

  it('does not false-positive on Codex prompt', async () => {
    const agentName = 'health-no-false-codex';
    db.createAgent({ name: agentName, engine: 'codex', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    // Codex prompt
    captureOutput = '› \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.notEqual(db.getAgent(agentName)!.state, 'failed');
  });

  it('detects zsh continuation prompt (heredoc/unmatched-quote wedge)', async () => {
    // Regression test for the resume-deadlock bug
    // (scratch/brain/lifecycle-resume-bug.md). When a persona's onboarding paste
    // contains an unmatched quote, zsh enters a continuation prompt
    // ("cmdand quote>") which previously matched no shellPromptPattern and so
    // detectCliExit never fired. The agent stayed `idle` while being dead.
    const agentName = 'health-zsh-continuation';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

    captureOutput = 'cmdand quote> \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'active'); // 1st poll: counter only
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'failed');
  });

  it('detects other zsh continuation prompts (dquote / heredoc / cmdsubst / quote)', async () => {
    // Each zsh continuation prompt shape should trigger detectCliExit.
    const variants = ['dquote> \n', 'heredoc> \n', 'cmdsubst> \n', 'quote> \n'];
    for (const [i, output] of variants.entries()) {
      const agentName = `health-zsh-continuation-${i}`;
      db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(agentName)!;
      db.updateAgentState(agentName, 'active', a.version, { tmuxSession: `agent-${agentName}` });

      captureOutput = output;
      const monitor = makeMonitor();
      await monitor.pollAgent(db.getAgent(agentName)!);
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);
      assert.equal(db.getAgent(agentName)!.state, 'failed', `variant "${output.trim()}" should trigger detectCliExit`);
    }
  });

  it('clears currentSessionId and captured_vars.SESSION_ID on confirmed resume failure', async () => {
    // Regression test for the resume-deadlock bug
    // (scratch/brain/lifecycle-resume-bug.md). Without this, autoRecover loops
    // forever re-using the same dead UUID: the resume hook is picked over the
    // start hook because the agent still has a (dead) session id on the row.
    const agentName = 'health-resume-failure-clears-session';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, {
      tmuxSession: `agent-${agentName}`,
      currentSessionId: '67749c98-1c7b-4bdb-8f0e-5a1c5ed7e9be',
    });
    db.updateAgentCapturedVar(agentName, 'SESSION_ID', '67749c98-1c7b-4bdb-8f0e-5a1c5ed7e9be');

    captureOutput = [
      'No conversation found with session ID: 67749c98-1c7b-4bdb-8f0e-5a1c5ed7e9be',
      'user@host:~$ ',
    ].join('\n');

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);

    const final = db.getAgent(agentName)!;
    assert.equal(final.state, 'failed');
    assert.equal(final.failureReason, 'CLI session not found — resume failed');
    assert.equal(final.currentSessionId, null,
      'currentSessionId must be cleared on resume failure');
    assert.equal(final.capturedVars?.['SESSION_ID'], undefined,
      'captured_vars.SESSION_ID must be deleted on resume failure');
  });

  it('keeps currentSessionId intact when CLI exit is NOT a resume failure', async () => {
    // The clear-on-resume-failure branch must be tight: a generic shell-prompt
    // exit (no "No conversation found" line) should NOT wipe the session id,
    // because the id may still be useful for a subsequent recovery.
    const agentName = 'health-generic-exit-preserves-session';
    const liveId = 'cccccccc-dddd-eeee-ffff-000000000000';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, {
      tmuxSession: `agent-${agentName}`,
      currentSessionId: liveId,
    });
    db.updateAgentCapturedVar(agentName, 'SESSION_ID', liveId);

    // Generic shell prompt — no failure message, just a bare bash prompt.
    captureOutput = 'user@host:~$ \n';

    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);

    const final = db.getAgent(agentName)!;
    assert.equal(final.state, 'failed');
    assert.equal(final.currentSessionId, liveId);
    assert.equal(final.capturedVars?.['SESSION_ID'], liveId);
  });

  it('should keep the session id on resume failure when its transcript is on disk', async () => {
    // Two resume failures look identical in the pane and need opposite handling:
    // an id that named no transcript (clear it) versus one whose transcript IS
    // on disk and failed for some other reason. Clearing the second discards
    // recoverable context — the 2026-08-11 fleet-wide loss.
    const agentName = 'health-resume-failure-transcript-on-disk';
    const liveId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const projectsDir = mkdtempSync(join(tmpdir(), 'health-projects-'));
    mkdirSync(join(projectsDir, '-proj'));
    writeFileSync(join(projectsDir, '-proj', `${liveId}.jsonl`), '{}\n');
    const prevProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
    process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

    try {
      db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(agentName)!;
      db.updateAgentState(agentName, 'active', a.version, {
        tmuxSession: `agent-${agentName}`,
        currentSessionId: liveId,
      });
      db.updateAgentCapturedVar(agentName, 'SESSION_ID', liveId);

      captureOutput = [
        `No conversation found with session ID: ${liveId}`,
        'user@host:~$ ',
      ].join('\n');

      const monitor = makeMonitor();
      await monitor.pollAgent(db.getAgent(agentName)!);
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);

      const final = db.getAgent(agentName)!;
      assert.equal(final.state, 'failed');
      assert.equal(final.failureReason, 'CLI session not found — resume failed');
      assert.equal(final.currentSessionId, liveId,
        'a session id whose transcript is on disk must survive the failure');
      assert.equal(final.capturedVars?.['SESSION_ID'], liveId);
      assert.equal(db.getEvents(agentName).some(e => e.event === 'context_lost'), false,
        'nothing was lost, so no context_lost event should be logged');
    } finally {
      if (prevProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
      else process.env['CLAUDE_PROJECTS_DIR'] = prevProjectsDir;
      rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  it('should clear a spared session id when resume fails on it a second time', async () => {
    // Sparing is granted once. Sparing forever would re-open the PR #11
    // deadlock: an id that is on disk but genuinely unusable would be retried
    // by autoRecover indefinitely.
    const agentName = 'health-resume-failure-spared-once';
    const liveId = 'cccccccc-1111-2222-3333-444444444444';
    const projectsDir = mkdtempSync(join(tmpdir(), 'health-projects-spare-'));
    mkdirSync(join(projectsDir, '-proj'));
    writeFileSync(join(projectsDir, '-proj', `${liveId}.jsonl`), '{}\n');
    const prevProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
    process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

    try {
      db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(agentName)!;
      db.updateAgentState(agentName, 'active', a.version, {
        tmuxSession: `agent-${agentName}`,
        currentSessionId: liveId,
      });

      captureOutput = [
        `No conversation found with session ID: ${liveId}`,
        'user@host:~$ ',
      ].join('\n');

      // The monitor holds the spared-id map, so both rounds use one instance.
      const monitor = makeMonitor();
      await monitor.pollAgent(db.getAgent(agentName)!);
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);
      assert.equal(db.getAgent(agentName)!.currentSessionId, liveId, 'first failure spares the id');

      // Second round on the same id.
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);

      assert.equal(db.getAgent(agentName)!.currentSessionId, null,
        'second failure on a spared id must clear it');
      const lost = db.getEvents(agentName).find(e => e.event === 'context_lost');
      assert.ok(lost, 'the eventual discard must still be announced');
      assert.equal(JSON.parse(lost.meta!)['why'], 'transcript on disk but resume failed twice');
    } finally {
      if (prevProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
      else process.env['CLAUDE_PROJECTS_DIR'] = prevProjectsDir;
      rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  it('should log context_lost when a resume failure discards a session id with no transcript', async () => {
    // The silent half of the incident: autoRecover fresh-spawns after this
    // clear, so without an explicit event the discarded context is invisible.
    const agentName = 'health-resume-failure-context-lost-event';
    const deadId = 'bbbbbbbb-1111-2222-3333-444444444444';
    const projectsDir = mkdtempSync(join(tmpdir(), 'health-projects-empty-'));
    const prevProjectsDir = process.env['CLAUDE_PROJECTS_DIR'];
    process.env['CLAUDE_PROJECTS_DIR'] = projectsDir;

    try {
      db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
      const a = db.getAgent(agentName)!;
      db.updateAgentState(agentName, 'active', a.version, {
        tmuxSession: `agent-${agentName}`,
        currentSessionId: deadId,
      });

      captureOutput = [
        `No conversation found with session ID: ${deadId}`,
        'user@host:~$ ',
      ].join('\n');

      const monitor = makeMonitor();
      await monitor.pollAgent(db.getAgent(agentName)!);
      ensureActive(agentName);
      await monitor.pollAgent(db.getAgent(agentName)!);

      const final = db.getAgent(agentName)!;
      assert.equal(final.currentSessionId, null, 'a truly dead id must still be cleared');
      const lost = db.getEvents(agentName).find(e => e.event === 'context_lost');
      assert.ok(lost, 'context_lost event must be logged when a session id is discarded');
      assert.equal(JSON.parse(lost.meta!)['discardedSessionId'], deadId);
    } finally {
      if (prevProjectsDir === undefined) delete process.env['CLAUDE_PROJECTS_DIR'];
      else process.env['CLAUDE_PROJECTS_DIR'] = prevProjectsDir;
      rmSync(projectsDir, { recursive: true, force: true });
    }
  });

  // ── CLI Recovery Detection ──

  it('heals failed agent when CLI is detected alive in tmux', async () => {
    const agentName = 'health-heal-basic';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'failed', a.version, {
      tmuxSession: `agent-${agentName}`,
      failedAt: new Date().toISOString(),
      failureReason: 'CLI exited to shell prompt',
    });

    // First poll with stale output — captures baseline snapshot
    captureOutput = 'old stale CLI output\n❯ \n';
    const monitor = makeMonitor();
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'failed');

    // Pane now shows DIFFERENT Claude Code UI — CLI was manually restarted
    captureOutput = 'bypass permissions\n❯ \n';

    // Second poll: detects change + CLI-alive signal, increments heal counter
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'failed');

    // Third poll: confirms CLI alive (2 consecutive), heals to active
    await monitor.pollAll();
    const healed = db.getAgent(agentName)!;
    assert.equal(healed.state, 'active');
    assert.equal(healed.failedAt, null);
    assert.equal(healed.failureReason, null);
  });

  it('does not heal when pane output matches failure snapshot (stale)', async () => {
    const agentName = 'health-no-heal-stale';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'active', a.version, {
      tmuxSession: `agent-${agentName}`,
    });

    // Simulate CLI exit detection which captures failure snapshot
    captureOutput = 'sammons@crankshaft:~/Desktop$ \n';
    const monitor = makeMonitor();
    await monitor.pollAgent(db.getAgent(agentName)!);
    ensureActive(agentName);
    await monitor.pollAgent(db.getAgent(agentName)!);
    assert.equal(db.getAgent(agentName)!.state, 'failed');

    // Now change pane output to CLI-alive signals but SAME as what was there
    // before failure — simulate stale pane by using the exact failure snapshot
    captureOutput = 'sammons@crankshaft:~/Desktop$ \n';
    await monitor.pollAll();
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'failed', 'should not heal on stale pane');
  });

  it('heals failed agent on context percentage signal', async () => {
    const agentName = 'health-heal-ctx';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'failed', a.version, {
      tmuxSession: `agent-${agentName}`,
      failedAt: new Date().toISOString(),
      failureReason: 'Health check failed',
    });

    // Baseline poll (stale)
    captureOutput = 'stale shell output\n';
    const monitor = makeMonitor();
    await monitor.pollAll();

    // CLI revived with different output
    captureOutput = 'current: 12.5\ntokens\n';
    await monitor.pollAll();
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'active');
  });

  it('does not heal when shell prompt is still present', async () => {
    const agentName = 'health-no-heal-shell';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'failed', a.version, {
      tmuxSession: `agent-${agentName}`,
      failedAt: new Date().toISOString(),
      failureReason: 'CLI exited',
    });

    // Shell prompt still at bottom — CLI not restarted
    captureOutput = 'sammons@crankshaft:~/Desktop$ \n';

    const monitor = makeMonitor();
    await monitor.pollAll();
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'failed');
  });

  it('does not heal without proxyId or tmuxSession', async () => {
    const agentName = 'health-no-heal-noprxy';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'failed', a.version, {
      failedAt: new Date().toISOString(),
      failureReason: 'no proxy',
    });

    captureOutput = 'bypass permissions\n❯ \n';

    const monitor = makeMonitor();
    await monitor.pollAll();
    await monitor.pollAll();
    assert.equal(db.getAgent(agentName)!.state, 'failed'); // no proxy, can't heal
  });

  it('logs cli_healed event on recovery', async () => {
    const agentName = 'health-heal-event';
    db.createAgent({ name: agentName, engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    const a = db.getAgent(agentName)!;
    db.updateAgentState(agentName, 'failed', a.version, {
      tmuxSession: `agent-${agentName}`,
      failedAt: new Date().toISOString(),
      failureReason: 'CLI exited',
    });

    // Baseline poll
    captureOutput = 'stale output\n';
    const monitor = makeMonitor();
    await monitor.pollAll();

    // CLI revived
    captureOutput = 'context 45%\n❯ \n';
    await monitor.pollAll();
    await monitor.pollAll();

    const events = db.getEvents(agentName, 10);
    const healEvent = events.find(e => e.event === 'cli_healed');
    assert.ok(healEvent, 'should log cli_healed event');
  });
});

describe('HealthMonitor.stripAnsi', () => {
  it('strips CSI color sequences', () => {
    assert.equal(HealthMonitor.stripAnsi('\x1b[32mgreen\x1b[0m'), 'green');
    assert.equal(HealthMonitor.stripAnsi('\x1b[1;31mred bold\x1b[0m'), 'red bold');
  });

  it('strips OSC hyperlink sequences', () => {
    assert.equal(
      HealthMonitor.stripAnsi('\x1b]8;;https://example.com\x07link\x1b]8;;\x07'),
      'link',
    );
  });

  it('returns plain text unchanged', () => {
    assert.equal(HealthMonitor.stripAnsi('hello world'), 'hello world');
    assert.equal(HealthMonitor.stripAnsi(''), '');
  });

  it('strips cursor movement sequences', () => {
    assert.equal(HealthMonitor.stripAnsi('\x1b[2J\x1b[Hcontent'), 'content');
  });
});

describe('HealthMonitor.takeSnapshot', () => {
  it('captures last N lines', () => {
    const output = 'line1\nline2\nline3\nline4\nline5\nline6\nline7';
    const snapshot = HealthMonitor.takeSnapshot(output, 3);
    assert.equal(snapshot, 'line5\nline6\nline7');
  });

  it('strips ANSI codes before snapshotting', () => {
    const output = '\x1b[32mline1\x1b[0m\n\x1b[31mline2\x1b[0m';
    const snapshot = HealthMonitor.takeSnapshot(output, 5);
    assert.equal(snapshot, 'line1\nline2');
  });

  it('trims trailing whitespace per line', () => {
    const output = 'line1   \nline2  \t\nline3';
    const snapshot = HealthMonitor.takeSnapshot(output, 5);
    assert.equal(snapshot, 'line1\nline2\nline3');
  });

  it('handles fewer lines than requested', () => {
    const output = 'only\ntwo';
    const snapshot = HealthMonitor.takeSnapshot(output, 5);
    assert.equal(snapshot, 'only\ntwo');
  });

  it('handles empty output', () => {
    assert.equal(HealthMonitor.takeSnapshot('', 5), '');
    assert.equal(HealthMonitor.takeSnapshot('\n\n', 5), '\n\n');
  });
});

describe('HealthMonitor indicators', () => {
  let db: Database;
  let tmpDir: string;
  let captureOutput: string;
  let indicatorUpdates: Array<{ agentName: string; indicators: unknown[] }>;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'health-ind-'));
    db = new Database(join(tmpDir, 'test.db'));
    db.registerProxy('p1', 'tok', 'localhost:3100');
  });

  after(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    captureOutput = '> \n';
    indicatorUpdates = [];
  });

  function makeMonitorWithIndicators(): HealthMonitor {
    const dispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      if (command.action === 'capture') {
        return { ok: true, data: captureOutput };
      }
      if (command.action === 'has_session') {
        return { ok: true, data: true };
      }
      return { ok: true };
    };

    const locks = new LockManager(db.rawDb);

    return new HealthMonitor({
      db,
      locks,
      proxyDispatch: dispatch,
      orchestratorHost: 'http://localhost:3000',
      pollIntervalMs: 100,
      onIndicatorUpdate: (agentName, indicators) => {
        indicatorUpdates.push({ agentName, indicators });
      },
    });
  }

  it('evaluates indicators against pane output', async () => {
    const indicatorDefs = JSON.stringify([
      { id: 'approval', regex: '(Yes|No|Always allow)', badge: 'Needs Approval', style: 'warning' },
    ]);
    db.createAgent({ name: 'ind-test-1', engine: 'claude', cwd: '/tmp', proxyId: 'p1', indicators: indicatorDefs });
    const a = db.getAgent('ind-test-1')!;
    db.updateAgentState('ind-test-1', 'active', a.version, {
      tmuxSession: 'agent-ind-test-1',
      proxyId: 'p1',
    });

    captureOutput = 'Do you want to continue? (Yes/No)\n> ';
    const monitor = makeMonitorWithIndicators();
    await monitor.pollAll();

    assert.ok(indicatorUpdates.length > 0, 'should have indicator update');
    const update = indicatorUpdates.find(u => u.agentName === 'ind-test-1');
    assert.ok(update, 'should have update for ind-test-1');
    assert.equal(update!.indicators.length, 1);
    assert.equal((update!.indicators[0] as { badge: string }).badge, 'Needs Approval');
  });

  it('clears indicators when regex no longer matches', async () => {
    captureOutput = 'Do you want to continue? (Yes/No)\n> ';
    const monitor = makeMonitorWithIndicators();

    // First poll — matches
    await monitor.pollAll();
    indicatorUpdates = [];

    // Second poll — no match
    captureOutput = 'Working on task...\n> ';
    await monitor.pollAll();

    const update = indicatorUpdates.find(u => u.agentName === 'ind-test-1');
    assert.ok(update, 'should have clearance update');
    assert.equal(update!.indicators.length, 0);
  });

  it('skips invalid regex gracefully', async () => {
    const indicatorDefs = JSON.stringify([
      { id: 'bad', regex: '([invalid', badge: 'Bad Regex', style: 'info' },
      { id: 'good', regex: 'hello', badge: 'Hello', style: 'info' },
    ]);
    db.createAgent({ name: 'ind-test-2', engine: 'claude', cwd: '/tmp', proxyId: 'p1', indicators: indicatorDefs });
    const a = db.getAgent('ind-test-2')!;
    db.updateAgentState('ind-test-2', 'active', a.version, {
      tmuxSession: 'agent-ind-test-2',
      proxyId: 'p1',
    });

    captureOutput = 'hello world\n> ';
    const monitor = makeMonitorWithIndicators();
    await monitor.pollAll();

    const update = indicatorUpdates.find(u => u.agentName === 'ind-test-2');
    assert.ok(update, 'should have update for ind-test-2');
    // Only the good regex should match; bad regex should be skipped
    assert.equal(update!.indicators.length, 1);
    assert.equal((update!.indicators[0] as { badge: string }).badge, 'Hello');
  });

  it('honors indicator `lines: N` constraint — stale scrollback content does not match', async () => {
    // Stale spinner-line text from past activity sits 50 lines above the
    // current footer. A `lines: 10` constraint should evaluate only the bottom
    // 10 lines, so the spinner indicator must NOT fire on this idle agent.
    const indicatorDefs = JSON.stringify([
      { id: 'activity', regex: 'busy', badge: 'Busy', style: 'info', lines: 10 },
    ]);
    db.createAgent({ name: 'lines-test', engine: 'claude', cwd: '/tmp', proxyId: 'p1', indicators: indicatorDefs });
    const a = db.getAgent('lines-test')!;
    db.updateAgentState('lines-test', 'active', a.version, {
      tmuxSession: 'agent-lines-test',
      proxyId: 'p1',
    });

    // 50 lines of "busy" scrollback + 10 lines of idle footer at the bottom
    const scrollback = Array.from({ length: 50 }, (_, i) => `busy line ${i}`).join('\n');
    const footer = Array.from({ length: 10 }, () => 'idle prompt').join('\n');
    captureOutput = `${scrollback}\n${footer}`;
    const monitor = makeMonitorWithIndicators();
    await monitor.pollAll();

    // onIndicatorUpdate only fires on transitions; zero → zero on first poll
    // (the lines-constrained regex correctly matches nothing) produces no
    // callback. Assert via getActiveIndicators() instead — direct query of
    // the evaluated state.
    const live = monitor.getActiveIndicators('lines-test');
    assert.equal(
      live.length,
      0,
      'lines:10 must confine the regex to the last 10 lines — stale "busy" scrollback must not fire',
    );
  });

  it('honors indicator `lines: N` constraint — current footer DOES match', async () => {
    const indicatorDefs = JSON.stringify([
      { id: 'activity', regex: 'busy', badge: 'Busy', style: 'info', lines: 10 },
    ]);
    db.createAgent({ name: 'lines-test-2', engine: 'claude', cwd: '/tmp', proxyId: 'p1', indicators: indicatorDefs });
    const a = db.getAgent('lines-test-2')!;
    db.updateAgentState('lines-test-2', 'active', a.version, {
      tmuxSession: 'agent-lines-test-2',
      proxyId: 'p1',
    });

    // Idle scrollback + "busy" in the live footer area
    const scrollback = Array.from({ length: 50 }, (_, i) => `idle line ${i}`).join('\n');
    captureOutput = `${scrollback}\n✻ busy doing work\nfooter line`;
    const monitor = makeMonitorWithIndicators();
    await monitor.pollAll();

    const update = indicatorUpdates.find(u => u.agentName === 'lines-test-2');
    assert.ok(update, 'should have update for lines-test-2');
    assert.equal(update!.indicators.length, 1, 'live footer match should fire the indicator');
    assert.equal((update!.indicators[0] as { badge: string }).badge, 'Busy');
  });
});

describe('autoRecoverBackoffMs — exponential backoff curve', () => {
  it('should return 0 for the first attempt (preserves pre-backoff immediate-retry behaviour)', () => {
    assert.equal(autoRecoverBackoffMs(0), 0);
  });

  it('should return 30s after 1 failure', () => {
    assert.equal(autoRecoverBackoffMs(1), 30 * 1000);
  });

  it('should return 2min after 2 failures', () => {
    assert.equal(autoRecoverBackoffMs(2), 2 * 60 * 1000);
  });

  it('should return 5min after 3 failures', () => {
    assert.equal(autoRecoverBackoffMs(3), 5 * 60 * 1000);
  });

  it('should cap at 15min for 4+ consecutive failures', () => {
    assert.equal(autoRecoverBackoffMs(4), 15 * 60 * 1000);
    assert.equal(autoRecoverBackoffMs(5), 15 * 60 * 1000);
    assert.equal(autoRecoverBackoffMs(10), 15 * 60 * 1000);
    assert.equal(autoRecoverBackoffMs(100), 15 * 60 * 1000);
  });

  it('should treat negative counts as 0 (defensive — no crash on bad input)', () => {
    assert.equal(autoRecoverBackoffMs(-1), 0);
    assert.equal(autoRecoverBackoffMs(-100), 0);
  });

  it('should be monotonically non-decreasing through the curve', () => {
    let prev = -1;
    for (let n = 0; n <= 5; n++) {
      const cur = autoRecoverBackoffMs(n);
      assert.ok(cur >= prev, `backoff should not decrease: failures=${n} got ${cur}ms, prev ${prev}ms`);
      prev = cur;
    }
  });
});
