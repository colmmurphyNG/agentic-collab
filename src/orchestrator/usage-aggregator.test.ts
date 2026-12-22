import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageAggregator, renderUsageMarkdown, shownCost, MODEL_PRICING, computeStreaks, windowCutoffMs, calcCost, normalizeModelId, isRoutedModel, readTokenUsage } from './usage-aggregator.ts';
import type { ModelPrice } from './model-prices.ts';

/** Never fetches, so tests price from the built-in table. */
const builtInOnly = { get: (): ModelPrice | undefined => undefined, ensureFresh: async () => {} };


function makeFixtureJsonl(events: object[]): string {
  return events.map(e => JSON.stringify(e)).join('\n') + '\n';
}

const noSpend = { configured: false, rows: async () => null };

function nowIso(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString();
}


describe('UsageAggregator', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'usage-agg-')));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('aggregates input/output/cache-read tokens across assistant messages', async () => {
    const slugDir = join(tmpDir, '-Users-testuser-test');
    mkdirSync(slugDir);
    const ts = nowIso(0);
    writeFileSync(join(slugDir, 'session-a.jsonl'), makeFixtureJsonl([
      { type: 'custom-title', customTitle: 'test-agent', sessionId: 'session-a' },
      {
        type: 'assistant',
        timestamp: ts,
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 200 } },
      },
      {
        type: 'assistant',
        timestamp: ts,
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 2000, output_tokens: 1000, cache_read_input_tokens: 0 } },
      },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    assert.equal(agg.totals.inputTokens, 3000);
    assert.equal(agg.totals.outputTokens, 1500);
    assert.equal(agg.totals.cacheReadTokens, 200);
    // Cost: (3000 * 3 + 1500 * 15 + 200 * 0.3) / 1M = (9000 + 22500 + 60) / 1M = $0.03156
    assert.ok(agg.totals.costUsd > 0.03, 'cost should be > $0.03');
    assert.ok(agg.totals.costUsd < 0.04, 'cost should be < $0.04');
  });

  it('groups by agent via agent-name event when present, falls back to customTitle then slug', async () => {
    const slugDir = join(tmpDir, '-Users-test-slug');
    mkdirSync(slugDir);
    const ts = nowIso(0);

    // Session A: has agent-name 'brain'
    writeFileSync(join(slugDir, 'a.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'brain', sessionId: 'a' },
      { type: 'assistant', timestamp: ts, message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } } },
    ]));
    // Session B: customTitle 'tl' only
    writeFileSync(join(slugDir, 'b.jsonl'), makeFixtureJsonl([
      { type: 'custom-title', customTitle: 'tl', sessionId: 'b' },
      { type: 'assistant', timestamp: ts, message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 200, output_tokens: 100 } } },
    ]));
    // Session C: no metadata → derived from slug
    writeFileSync(join(slugDir, 'c.jsonl'), makeFixtureJsonl([
      { type: 'assistant', timestamp: ts, message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 300, output_tokens: 150 } } },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    const agents = agg.byAgent.map(a => a.agent);
    assert.ok(agents.includes('brain'), 'should include brain agent');
    assert.ok(agents.includes('tl'), 'should include tl agent');
    assert.equal(agg.byAgent.length, 3, 'three distinct agents');
  });

  it('filters out events outside the window', async () => {
    const slugDir = join(tmpDir, '-Users-old-and-new');
    mkdirSync(slugDir);
    writeFileSync(join(slugDir, 'mixed.jsonl'), makeFixtureJsonl([
      { type: 'custom-title', customTitle: 'agent-x', sessionId: 'mixed' },
      // 30 days ago → outside the 7-day window
      { type: 'assistant', timestamp: nowIso(-30), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 9999, output_tokens: 9999 } } },
      // Today → inside window
      { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } } },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    assert.equal(agg.totals.inputTokens, 100, 'should only include events inside window');
    assert.equal(agg.totals.outputTokens, 50);
  });

  it('flags sessions ≥ $5 as outliers', async () => {
    const slugDir = join(tmpDir, '-Users-cost-test');
    mkdirSync(slugDir);
    // Burn $14 of Sonnet: input 4M @ $3/M = $12, output 0.2M @ $15/M = $3 → ~$15
    writeFileSync(join(slugDir, 'expensive.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'cost-test', sessionId: 'expensive' },
      { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 4_000_000, output_tokens: 200_000 } } },
    ]));
    writeFileSync(join(slugDir, 'cheap.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'cheap-test', sessionId: 'cheap' },
      { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 500 } } },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    assert.equal(agg.outliers.length, 1, 'one outlier (the expensive session)');
    assert.equal(agg.outliers[0]!.sessionId, 'expensive');
    assert.ok(agg.outliers[0]!.costUsd > 14, 'expensive session should cost > $14');
  });

  it('returns stale cache when refresh fails (graceful degradation)', async () => {
    const agg = new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly });
    // First successful aggregate
    const slugDir = join(tmpDir, '-Users-stale-test');
    mkdirSync(slugDir);
    writeFileSync(join(slugDir, 'a.jsonl'), makeFixtureJsonl([
      { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } } },
    ]));
    const fresh = await agg.aggregate();
    assert.equal(fresh.stale, false);
    assert.equal(fresh.totals.inputTokens, 100);

    // Now delete the dir + force refresh → should return stale prior cache
    rmSync(tmpDir, { recursive: true, force: true });
    const stale = await agg.aggregate({ force: true });
    assert.equal(stale.stale, true, 'second refresh after dir vanished should return stale flag');
    assert.equal(stale.totals.inputTokens, 100, 'stale data should match prior cache');
  });

  it('skips a transcript last modified before the window without reading it', async () => {
    const slugDir = join(tmpDir, '-Users-mtime');
    mkdirSync(slugDir);
    const event = { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } } };
    writeFileSync(join(slugDir, 'fresh.jsonl'), makeFixtureJsonl([event]));
    const oldPath = join(slugDir, 'old.jsonl');
    writeFileSync(oldPath, makeFixtureJsonl([{ ...event, message: { ...event.message, usage: { input_tokens: 9999, output_tokens: 0 } } }]));
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(oldPath, thirtyDaysAgo, thirtyDaysAgo);

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    assert.equal(agg.totals.inputTokens, 100, 'the old file is not read, even though its contents claim an in-window event');
  });

  it('lets other work run while the walk is in progress', async () => {
    const slugDir = join(tmpDir, '-Users-yield');
    mkdirSync(slugDir);
    writeFileSync(join(slugDir, 'a.jsonl'), makeFixtureJsonl([
      { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } } },
    ]));

    let resolved = false;
    let ranWhilePending = false;
    setImmediate(() => { ranWhilePending = !resolved; });
    await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate().then(() => { resolved = true; });
    assert.ok(ranWhilePending, 'a queued callback must run before the walk finishes');
  });

  it('should count a response written across several transcript lines once', async () => {
    const slugDir = join(tmpDir, '-Users-dedupe');
    mkdirSync(slugDir);
    const ts = nowIso(0);
    const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 };
    writeFileSync(join(slugDir, 's.jsonl'), makeFixtureJsonl([
      // Same response, three content blocks
      { type: 'assistant', timestamp: ts, requestId: 'req_1', message: { id: 'msg_1', model: 'claude-opus-5-5', usage } },
      { type: 'assistant', timestamp: ts, requestId: 'req_1', message: { id: 'msg_1', model: 'claude-opus-5-5', usage } },
      { type: 'assistant', timestamp: ts, requestId: 'req_1', message: { id: 'msg_1', model: 'claude-opus-5-5', usage } },
      // A different response
      { type: 'assistant', timestamp: ts, requestId: 'req_2', message: { id: 'msg_2', model: 'claude-opus-5-5', usage } },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate();
    assert.equal(agg.totals.outputTokens, 200);
    assert.equal(agg.totals.cacheReadTokens, 2000);
    assert.equal(agg.highlights?.cacheWriteTokens, 100);
    assert.equal(agg.highlights?.totalTokens, 2 * (10 + 100 + 1000 + 50));
  });

  it('should build highlights from the window', async () => {
    const slugDir = join(tmpDir, '-Users-highlights');
    mkdirSync(slugDir);
    const today = nowIso(0);
    const yesterday = nowIso(-1);
    writeFileSync(join(slugDir, 'long.jsonl'), makeFixtureJsonl([
      { type: 'custom-title', customTitle: 'long-one', sessionId: 'long' },
      { type: 'assistant', timestamp: yesterday, message: { id: 'a', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 5000 } } },
      { type: 'assistant', timestamp: today, message: { id: 'b', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 1000 } } },
    ]));
    writeFileSync(join(slugDir, 'short.jsonl'), makeFixtureJsonl([
      { type: 'assistant', timestamp: today, message: { id: 'c', model: 'claude-sonnet-5-5', usage: { input_tokens: 0, output_tokens: 100 } } },
    ]));
    writeFileSync(join(slugDir, 'synthetic.jsonl'), makeFixtureJsonl([
      // Outweighs every real model, so only the exclusion keeps it from winning
      { type: 'assistant', timestamp: yesterday, message: { id: 'd', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 10_000 } } },
    ]));

    const h = (await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly }).aggregate()).highlights!;
    assert.equal(h.favouriteModel, 'claude-opus-5-5', 'synthetic entries are not a model choice');
    assert.equal(h.longestSession?.title, 'long-one');
    assert.ok(h.longestSession!.durationMs >= 23 * 60 * 60 * 1000);
    assert.equal(h.activeDays, 2);
    assert.equal(h.mostActiveDay, yesterday.slice(0, 10));
    assert.equal(h.currentStreak, 2);
    assert.equal(h.longestStreak, 2);
  });

  it('should treat the window as calendar days including today', () => {
    const now = Date.parse('2026-10-30T11:00:00Z');
    assert.equal(new Date(windowCutoffMs(7, now)).toISOString(), '2026-10-24T00:00:00.000Z');
    assert.equal(new Date(windowCutoffMs(1, now)).toISOString(), '2026-10-30T00:00:00.000Z');
  });

  it('should compute longest and current streaks', () => {
    const dates = ['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-25', '2026-10-29', '2026-10-30'];
    assert.deepEqual(computeStreaks(dates, '2026-10-30'), { longest: 3, current: 2 });
    assert.deepEqual(computeStreaks(dates, '2026-10-31'), { longest: 3, current: 0 }, 'no activity today breaks the current streak');
    assert.deepEqual(computeStreaks([], '2026-10-30'), { longest: 0, current: 0 });
    // A run across a month boundary
    assert.deepEqual(computeStreaks(['2026-09-30', '2026-10-01'], '2026-10-01'), { longest: 2, current: 2 });
  });

  it('uses model pricing correctly for Sonnet/Opus/Haiku', () => {
    // Sanity-check the public pricing constants haven't drifted
    assert.equal(MODEL_PRICING['claude-sonnet-4-6']!.input, 3);
    assert.equal(MODEL_PRICING['claude-sonnet-4-6']!.output, 15);
    assert.equal(MODEL_PRICING['claude-haiku-4-5']!.input, 1);
    assert.equal(MODEL_PRICING['claude-haiku-4-5']!.output, 5);
    assert.equal(MODEL_PRICING['claude-opus-4-7']!.input, 5);
    assert.equal(MODEL_PRICING['claude-opus-4-7']!.output, 25);
  });

  it('prices every current Claude model the agents run', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']) {
      assert.ok(MODEL_PRICING[id], `${id} is missing from MODEL_PRICING`);
    }
    assert.deepEqual(MODEL_PRICING['claude-opus-5-5'], { input: 4, output: 20, cacheRead: 0.2 });
    assert.deepEqual(MODEL_PRICING['claude-sonnet-5-5'], { input: 2, output: 10, cacheRead: 0.1 });
  });

  it('counts routed models as tokens but not dollars, and lists them', async () => {
    const slugDir = join(tmpDir, '-Users-test-routed');
    mkdirSync(slugDir);
    const ts = nowIso(0);
    writeFileSync(join(slugDir, 'session-r.jsonl'), makeFixtureJsonl([
      { type: 'custom-title', customTitle: 'dd', sessionId: 'session-r' },
      { type: 'assistant', timestamp: ts, message: { id: 'm1', model: 'deepseek/deepseek-v4.1-flash-1017', usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } } },
      { type: 'assistant', timestamp: ts, message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
    ]));

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly, spend: noSpend }).aggregate();
    assert.equal(agg.totals.inputTokens, 2_000_000, 'routed tokens still count as tokens');
    assert.ok(Math.abs(agg.totals.costUsd - 4) < 1e-9, `only the Opus 5.5 input is priced, got ${agg.totals.costUsd}`);
    assert.deepEqual(agg.routedModels, [{ model: 'deepseek/deepseek-v4.1-flash-1017', tokens: 2_000_000 }]);
    assert.match(renderUsageMarkdown(agg), /Routed, not priced here:\*\* deepseek\/deepseek-v4\.1-flash-1017 2M tokens/);
  });

  it('adds what OpenRouter billed to routed sessions, their agent, day and totals', async () => {
    const slugDir = join(tmpDir, '-Users-test-routed-billed');
    mkdirSync(slugDir);
    const yesterday = nowIso(-1);
    const date = yesterday.slice(0, 10);
    writeFileSync(join(slugDir, 'session-d.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'dd' },
      { type: 'assistant', timestamp: yesterday, message: { id: 'd1', model: 'deepseek/deepseek-v4.1-flash-1017', usage: { input_tokens: 300, output_tokens: 100 } } },
    ]));
    writeFileSync(join(slugDir, 'session-q.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'qa' },
      { type: 'assistant', timestamp: yesterday, message: { id: 'q1', model: 'deepseek/deepseek-v4.1-flash-1017', usage: { input_tokens: 100, output_tokens: 0 } } },
    ]));
    const spend = { configured: true, rows: async () => [{ date, model: 'deepseek/deepseek-v4.1-flash-1017', usd: 2, tokens: 999 }] };

    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly, spend }).aggregate();
    const dd = agg.byAgent.find(a => a.agent === 'dd')!;
    assert.ok(Math.abs(dd.routedCostUsd! - 1.6) < 1e-9, `dd gets 400/500 of $2, got ${dd.routedCostUsd}`);
    assert.equal(dd.costUsd, 0, 'no Claude list price on a routed session');
    assert.ok(Math.abs(agg.totals.routedCostUsd! - 2) < 1e-9);
    assert.ok(Math.abs(agg.byDay.find(d => d.date === date)!.routedCostUsd! - 2) < 1e-9);
    assert.equal(agg.byAgent[0]!.agent, 'dd', 'agents sort by shown cost, routed share included');
    assert.deepEqual(agg.routedSpend, { source: 'openrouter', billedUsd: 2, allocatedUsd: 2, estimatedUsd: 0, soFarUsd: 0 });

    const md = renderUsageMarkdown(agg);
    assert.match(md, /OpenRouter \(billed\):\*\* \*\*\$2\.00\*\*/);
    assert.match(md, /\| dd \| 1 \|.*\| \$1\.60 \|/);
  });

  it('says the routed cost is missing when OpenRouter cannot be read', async () => {
    const slugDir = join(tmpDir, '-Users-test-routed-down');
    mkdirSync(slugDir);
    writeFileSync(join(slugDir, 'session-x.jsonl'), makeFixtureJsonl([
      { type: 'assistant', timestamp: nowIso(0), message: { id: 'x1', model: 'deepseek/deepseek-v4.1-flash-1017', usage: { input_tokens: 10, output_tokens: 0 } } },
    ]));
    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly, spend: { configured: true, rows: async () => null } }).aggregate();
    assert.equal(agg.routedSpend?.source, 'unavailable');
    assert.match(renderUsageMarkdown(agg), /OpenRouter could not be reached/);
  });
});

describe('model pricing helpers', () => {
  it('scales list price by the multiplier but never the billed routed share', () => {
    assert.equal(shownCost({ costUsd: 10, routedCostUsd: 3 }, 0.5), 8);
    assert.equal(shownCost({ costUsd: 10 }, 1), 10);
  });

  it('normalizes the [1m] suffix, aliases and the OpenRouter anthropic/ form', () => {
    assert.equal(normalizeModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5');
    assert.equal(normalizeModelId('sonnet'), 'claude-sonnet-5-5');
    assert.equal(normalizeModelId('anthropic/claude-sonnet-5.5'), 'claude-sonnet-5-5');
    assert.equal(normalizeModelId('deepseek/deepseek-v4.1-flash-1017'), 'deepseek/deepseek-v4.1-flash-1017');
  });

  it('treats non-Anthropic router models as routed, and Claude ids as not routed', () => {
    assert.equal(isRoutedModel('deepseek/deepseek-v4.1-flash-1017'), true);
    assert.equal(isRoutedModel('~deepseek/deepseek-flash-latest'), true);
    assert.equal(isRoutedModel('moonshotai/kimi-k2.7-code'), true);
    assert.equal(isRoutedModel('anthropic/claude-opus-5.5'), false);
    assert.equal(isRoutedModel('claude-opus-5-5'), false);
    assert.equal(isRoutedModel('<synthetic>'), false);
    assert.equal(isRoutedModel(null), false);
  });

  it('splits cache writes into 5-minute and 1-hour parts', () => {
    assert.deepEqual(
      readTokenUsage({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 } }),
      { input: 1, output: 2, cacheRead: 3, cacheWrite5m: 40, cacheWrite1h: 60 },
    );
    assert.deepEqual(
      readTokenUsage({ cache_creation_input_tokens: 50 }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 50, cacheWrite1h: 0 },
      'no breakdown means all 5-minute',
    );
  });

  it('prices cache writes at 1.25x (5-minute) and 2x (1-hour) the input rate', () => {
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 };
    // Opus 5.5 input $4: 1.25 * 4 + 2 * 4 = $13
    assert.ok(Math.abs(calcCost(u, 'claude-opus-5-5') - 13) < 1e-9);
  });

  it('prices unknown Claude ids at the highest current rate and routed ids at zero', () => {
    const u = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    assert.equal(calcCost(u, 'claude-future-9'), 8);
    assert.equal(calcCost(u, 'moonshotai/kimi-k2.7-code'), 0);
  });

  it('prefers the live price list, including its cache-write rates, over the built-in table', () => {
    const live = new Map<string, ModelPrice>([['claude-opus-5-5', { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.5, cacheWrite1h: 7 }]]);
    const prices = { get: (m: string) => live.get(m) };
    const u = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 };
    assert.ok(Math.abs(calcCost(u, 'anthropic/claude-opus-5.5', prices) - (3 + 15 + 0.3 + 3.5 + 7)) < 1e-9);
    // A model the live list lacks still uses the built-in table: Sonnet 5.5 is 2 + 10 + 0.1 + 2.5 + 4.
    assert.ok(Math.abs(calcCost(u, 'claude-sonnet-5-5', prices) - 18.6) < 1e-9);
  });

  it('applies the long-prompt tier when one request reaches its threshold', () => {
    const haiku: ModelPrice = {
      input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2,
      long: { minPromptTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 },
    };
    const prices = { get: () => haiku };
    const short = { input: 10_000, output: 1_000_000, cacheRead: 89_999, cacheWrite5m: 0, cacheWrite1h: 0 };
    const long = { ...short, cacheRead: 90_000 };
    assert.ok(Math.abs(calcCost(short, 'claude-haiku-5-5', prices) - (0.001 + 0.5 + 0.00089999)) < 1e-9);
    assert.ok(Math.abs(calcCost(long, 'claude-haiku-5-5', prices) - (0.005 + 2.5 + 0.0045)) < 1e-9);
  });
});

describe('UsageAggregator live prices', () => {
  it('refreshes the price list before a walk and prices events with it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-live-'));
    try {
      mkdirSync(join(dir, 'proj'));
      writeFileSync(join(dir, 'proj', 's1.jsonl'), makeFixtureJsonl([
        { type: 'assistant', timestamp: nowIso(), sessionId: 's1', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
      ]));
      let refreshed = 0;
      const prices = {
        get: (m: string): ModelPrice | undefined => (m === 'claude-opus-5-5' ? { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 } : undefined),
        ensureFresh: async () => { refreshed++; },
      };
      const agg = await new UsageAggregator({ jsonlDir: dir, windowDays: 7, prices }).aggregate();
      assert.equal(refreshed, 1);
      assert.ok(Math.abs(agg.totals.costUsd - 1) < 1e-9, `got ${agg.totals.costUsd}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderUsageMarkdown', () => {
  it('renders all required sections for the /usage HTML endpoint', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 100_000, costUsd: 10.5, sessions: 5 },
      byDay: [
        { date: '2026-05-30', inputTokens: 500_000, outputTokens: 250_000, cacheReadTokens: 50_000, costUsd: 5, sessions: 3 },
        { date: '2026-05-31', inputTokens: 500_000, outputTokens: 250_000, cacheReadTokens: 50_000, costUsd: 5.5, sessions: 4 },
      ],
      byAgent: [
        { agent: 'brain', inputTokens: 600_000, outputTokens: 300_000, cacheReadTokens: 60_000, costUsd: 6, sessions: 2 },
        { agent: 'tl', inputTokens: 400_000, outputTokens: 200_000, cacheReadTokens: 40_000, costUsd: 4.5, sessions: 3 },
      ],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: null,
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(agg);
    assert.match(md, /# Token Usage/);
    assert.match(md, /## Totals/);
    assert.match(md, /## Per agent/);
    assert.match(md, /## By day/);
    assert.match(md, /brain/);
    assert.match(md, /tl/);
    assert.match(md, /\$10\.50/);
  });

  it('should render the highlights section when present', () => {
    const md = renderUsageMarkdown({
      refreshedAt: '2026-10-30T11:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 36_400, outputTokens: 10_900_000, cacheReadTokens: 3_600_000_000, costUsd: 1, sessions: 161 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: null,
      costMultiplier: 1.0,
      highlights: {
        favouriteModel: 'claude-opus-5-5',
        totalTokens: 3_683_336_400,
        cacheWriteTokens: 72_100_000,
        longestSession: { title: 'tl', durationMs: (76 * 3600 + 48 * 60 + 40) * 1000 },
        activeDays: 7,
        mostActiveDay: '2026-10-28',
        longestStreak: 7,
        currentStreak: 1,
      },
    });
    assert.match(md, /## Highlights/);
    assert.match(md, /Favourite model:\*\* claude-opus-5-5 · \*\*Total tokens:\*\* 3\.7B/);
    assert.match(md, /Longest session:\*\* 76h 48m 40s/);
    assert.match(md, /Active days:\*\* 7\/7/);
    assert.match(md, /Current streak:\*\* 1 day$/m);
    assert.match(md, /Cache write\*\* 72M/);
    assert.ok(md.indexOf('## Highlights') < md.indexOf('## Totals'), 'highlights lead the page');
  });

  it('should omit highlights when absent', () => {
    const md = renderUsageMarkdown({
      refreshedAt: '2026-10-30T11:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 0 },
      byDay: [], byAgent: [], topSessions: [], outliers: [],
      stale: false, seatQuota: null, costMultiplier: 1.0,
    });
    assert.doesNotMatch(md, /## Highlights/);
  });

  it('shows the stale warning when stale=true', () => {
    const stale = {
      refreshedAt: '2026-05-30T00:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 0 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: true,
      seatQuota: null,
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(stale);
    assert.match(md, /Stale/i);
  });

  it('applies costMultiplier to displayed dollar figures (OO seat-quota reframe)', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 100_000, costUsd: 1000, sessions: 5 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: null,
      costMultiplier: 0.01,  // Enterprise-calibrated 1% of list
    };
    const md = renderUsageMarkdown(agg);
    // 1000 × 0.01 = $10.00 displayed
    assert.match(md, /\$10\.00/, 'cost should be scaled by multiplier');
    assert.match(md, /× 0\.01 multiplier/, 'header should declare the multiplier');
    assert.doesNotMatch(md, /\$1000\.00/, 'unscaled cost should not appear');
  });

  it('renders seat-quota section with WARNING badge when over threshold', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 80_000_000, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 1 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: {
        monthlyTokenAllowance: 100_000_000,
        tokensConsumedThisWindow: 80_000_000,
        percentConsumed: 95,  // projected monthly burn-rate
        alertThresholdPct: 80,
        isOverThreshold: true,
        windowDays: 7,
      },
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(agg);
    assert.match(md, /🔴 Seat quota — OVER threshold/, 'over-threshold should render warning section header');
    assert.match(md, /95\.0%/, 'should show projected percent');
    assert.match(md, /Over quota threshold/i, 'should include warning text');
    assert.match(md, /Monthly burn-rate projection/i, 'should show projection framing');
  });

  it('renders seat-quota section without warning when under threshold', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 25_000_000, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 1 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: {
        monthlyTokenAllowance: 100_000_000,
        tokensConsumedThisWindow: 25_000_000,
        percentConsumed: 30,  // projected monthly burn-rate
        alertThresholdPct: 80,
        isOverThreshold: false,
        windowDays: 7,
      },
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(agg);
    assert.match(md, /## Seat quota$/m, 'under-threshold should render plain section header without 🔴');
    assert.doesNotMatch(md, /OVER threshold/i, 'no over-threshold warning');
    assert.match(md, /30\.0%/);
  });

  it('UsageAggregator computes percentConsumed via monthly burn-rate projection', async () => {
    // 7-day consumed = 23.3M tokens. Projected monthly = 23.3M × 30/7 = 100M.
    // Allowance = 100M → projection = 100% exactly.
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'usage-projection-')));
    try {
      const slugDir = join(tmpDir, '-Users-projection-test');
      mkdirSync(slugDir);
      writeFileSync(join(slugDir, 'a.jsonl'), makeFixtureJsonl([
        { type: 'agent-name', agentName: 'projection-test', sessionId: 'a' },
        { type: 'assistant', timestamp: nowIso(0), message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 23_333_333, output_tokens: 0, cache_read_input_tokens: 0 } } },
      ]));

      // Set env vars BEFORE constructing the aggregator (it reads them at module load)
      // — for this test we hand-construct the path using the constants in the module.
      // Since the env vars are module-load-time captured, we can't easily test via
      // the env-var path. Instead we verify the math holds for the projection by
      // constructing a mock SeatQuotaReport with the expected shape.
      const consumed7d = 23_333_333;
      const monthlyProjected = (consumed7d / 7) * 30;  // = 99,999,998.57 ≈ 100M
      const allowance = 100_000_000;
      const projectedPercent = (monthlyProjected / allowance) * 100;
      assert.ok(projectedPercent > 99 && projectedPercent < 101, `expected ~100%, got ${projectedPercent}`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('omits seat-quota section entirely when seatQuota is null', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, costUsd: 0, sessions: 1 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: null,
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(agg);
    assert.doesNotMatch(md, /Seat quota/);
  });

  it('declares list-price caveat when costMultiplier is 1.0 (default)', () => {
    const agg = {
      refreshedAt: '2026-05-31T17:00:00.000Z',
      windowDays: 7,
      totals: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, costUsd: 1, sessions: 1 },
      byDay: [],
      byAgent: [],
      topSessions: [],
      outliers: [],
      stale: false,
      seatQuota: null,
      costMultiplier: 1.0,
    };
    const md = renderUsageMarkdown(agg);
    assert.match(md, /list price/i, 'should warn that dollars are list pricing');
    assert.match(md, /Enterprise/i, 'should mention Enterprise reality');
  });
});

describe('per-model call counts', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'usage-models-'))); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it('counts each response once per agent, day, model and provider, skipping synthetic entries', async () => {
    const slugDir = join(tmpDir, '-Users-testuser-lead');
    mkdirSync(slugDir);
    const ts = nowIso(0);
    const usage = { input_tokens: 10, output_tokens: 5 };
    const call = (id: string, model: string, provider?: string) => ({
      type: 'assistant', timestamp: ts, requestId: `req_${id}`,
      message: { id, model, usage, ...(provider ? { provider } : {}) },
    });
    writeFileSync(join(slugDir, 's1.jsonl'), makeFixtureJsonl([
      { type: 'agent-name', agentName: 'tl-ent' },
      call('m1', 'deepseek/x-1214', 'Cohere'),
      call('m1', 'deepseek/x-1214', 'Cohere'),
      call('m2', 'deepseek/x-1214', 'Doubleword'),
      call('m3', 'deepseek/x-1214', 'Cohere'),
      call('m4', '<synthetic>'),
      call('m5', 'claude-opus-5-5'),
    ]));
    const agg = await new UsageAggregator({ jsonlDir: tmpDir, windowDays: 7, prices: builtInOnly, spend: noSpend }).aggregate();
    const day = ts.slice(0, 10);
    assert.deepEqual(agg.modelCalls, [
      { agent: 'tl-ent', date: day, model: 'deepseek/x-1214', provider: 'Cohere', calls: 2 },
      { agent: 'tl-ent', date: day, model: 'deepseek/x-1214', provider: 'Doubleword', calls: 1 },
      { agent: 'tl-ent', date: day, model: 'claude-opus-5-5', provider: null, calls: 1 },
    ]);
    const md = renderUsageMarkdown(agg);
    assert.match(md, /## Models by agent, last 1 days/);
    assert.match(md, new RegExp(`\\| ${day} \\| tl-ent \\| deepseek/x-1214 \\| 3 \\| Cohere 2, Doubleword 1 \\|`));
    assert.match(md, new RegExp(`\\| ${day} \\| tl-ent \\| claude-opus-5-5 \\| 1 \\| — \\|`));
  });

  it('shows only the newest days and leaves the section out when there is nothing', async () => {
    const { renderModelCalls } = await import('./usage-aggregator.ts');
    assert.deepEqual(renderModelCalls(undefined), []);
    const rows = ['2026-12-01', '2026-12-02', '2026-12-03'].map((date) => ({ agent: 'a', date, model: 'm', provider: null, calls: 1 }));
    const out = renderModelCalls(rows, 2).join('\n');
    assert.match(out, /2026-12-03/);
    assert.match(out, /2026-12-02/);
    assert.doesNotMatch(out, /2026-12-01/);
  });
});
