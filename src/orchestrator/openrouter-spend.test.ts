import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenRouterSpend, allocateRoutedCost, parseActivity, type RoutedDaySpend } from './openrouter-spend.ts';

const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, msg ?? `${a} != ${b}`);

describe('parseActivity', () => {
  it('keeps non-Anthropic rows as date, model, billed USD and prompt+completion tokens', () => {
    const rows = parseActivity({ data: [
      { date: '2026-12-11 00:00:00', model: 'deepseek/deepseek-v4.1-flash-1017', usage: 0.2, prompt_tokens: 900, completion_tokens: 100 },
      { date: '2026-12-11 00:00:00', model: 'anthropic/claude-sonnet-5.5', usage: 5, prompt_tokens: 10, completion_tokens: 10 },
      { date: 'not a date', model: 'x/y', usage: 1 },
    ] });
    assert.deepEqual(rows, [{ date: '2026-12-11', model: 'deepseek/deepseek-v4.1-flash-1017', usd: 0.2, tokens: 1000 }]);
  });

  it('throws on a body without a data array, so a bad response is not read as zero spend', () => {
    assert.throws(() => parseActivity({ error: { message: 'no' } }), /no data array/);
  });
});

describe('allocateRoutedCost', () => {
  const spend: RoutedDaySpend[] = [
    { date: '2026-12-10', model: 'deepseek/a', usd: 1, tokens: 1000 },
    { date: '2026-12-11', model: 'deepseek/a', usd: 3, tokens: 3000 },
    { date: '2026-12-11', model: 'kimi/b', usd: 2, tokens: 1000 },
  ];

  it('splits each model-day bill across the sessions that used that model, by token share', () => {
    const a = allocateRoutedCost([
      { sessionId: 's1', date: '2026-12-11', model: 'deepseek/a', tokens: 100 },
      { sessionId: 's2', date: '2026-12-11', model: 'deepseek/a', tokens: 300 },
      { sessionId: 's2', date: '2026-12-11', model: 'kimi/b', tokens: 50 },
    ], spend, '2026-12-11');
    near(a.bySessionDay.get('s1|2026-12-11')!, 0.75);
    near(a.bySessionDay.get('s2|2026-12-11')!, 2.25 + 2);
    near(a.billedUsd, 5);
    near(a.allocatedUsd, 5);
    near(a.estimatedUsd, 0);
  });

  it('gives bills for models no session names (an alias such as ~deepseek/latest) to the unmatched sessions', () => {
    const a = allocateRoutedCost([
      { sessionId: 's1', date: '2026-12-11', model: 'deepseek/a', tokens: 100 },
      { sessionId: 's3', date: '2026-12-11', model: '~deepseek/latest', tokens: 10 },
    ], spend, '2026-12-11');
    near(a.bySessionDay.get('s1|2026-12-11')!, 3);
    near(a.bySessionDay.get('s3|2026-12-11')!, 2);
  });

  it('leaves a bill unassigned when nothing here used it, but still counts it as billed', () => {
    const a = allocateRoutedCost([{ sessionId: 's1', date: '2026-12-11', model: 'deepseek/a', tokens: 1 }], spend, '2026-12-11');
    near(a.billedUsd, 5);
    near(a.allocatedUsd, 3);
  });

  it('prices a day with no bill yet at the latest earlier day\'s blended rate, as an estimate', () => {
    const a = allocateRoutedCost([{ sessionId: 's1', date: '2026-12-12', model: 'deepseek/a', tokens: 400 }], spend, '2026-12-11');
    // 2026-12-11 rate: $5 over 4000 tokens.
    near(a.bySessionDay.get('s1|2026-12-12')!, 0.5);
    near(a.estimatedUsd, 0.5);
    near(a.allocatedUsd, 0);
  });

  it('splits today\'s running total across all of today\'s routed sessions, whatever the model', () => {
    const a = allocateRoutedCost([
      { sessionId: 's1', date: '2026-12-12', model: 'deepseek/a', tokens: 300 },
      { sessionId: 's2', date: '2026-12-12', model: '~deepseek/latest', tokens: 100 },
    ], [...spend, { date: '2026-12-12', model: '*', usd: 2, tokens: 0, soFar: true }], '2026-12-12');
    near(a.bySessionDay.get('s1|2026-12-12')!, 1.5);
    near(a.bySessionDay.get('s2|2026-12-12')!, 0.5);
    near(a.soFarUsd, 2);
    near(a.estimatedUsd, 0, 'a running total is billed, not estimated');
  });

  it('counts only bills on or after the window start', () => {
    near(allocateRoutedCost([], spend, '2026-12-11').billedUsd, 5);
    near(allocateRoutedCost([], spend).billedUsd, 6);
  });
});

describe('OpenRouterSpend', () => {
  const okFetch = (calls: string[]) => (async (url: string | URL | Request) => {
    const u = String(url);
    calls.push(u);
    const body = u.endsWith('/keys')
      ? { data: [{ name: 'other', hash: 'h0', usage_daily: 9 }, { name: 'ConductorKey', hash: 'h1', usage_daily: 0.5 }] }
      : { data: [{ date: '2026-12-11', model: 'deepseek/a', usage: 1, prompt_tokens: 10, completion_tokens: 0 }] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;

  it('returns null without a management key and makes no request', async () => {
    const calls: string[] = [];
    const s = new OpenRouterSpend({ managementKey: '', fetchImpl: okFetch(calls) });
    assert.equal(s.configured, false);
    assert.equal(await s.rows(), null);
    assert.equal(calls.length, 0);
  });

  it('reads activity for the named key only, and caches it for an hour', async () => {
    const calls: string[] = [];
    const s = new OpenRouterSpend({ managementKey: 'k', keyName: 'ConductorKey', fetchImpl: okFetch(calls) });
    const rows = await s.rows(1_000);
    assert.deepEqual(rows, [
      { date: '2026-12-11', model: 'deepseek/a', usd: 1, tokens: 10 },
      { date: new Date().toISOString().slice(0, 10), model: '*', usd: 0.5, tokens: 0, soFar: true },
    ]);
    assert.ok(calls[1]!.endsWith('/activity?api_key_hash=h1'), calls[1]);
    await s.rows(1_000 + 59 * 60 * 1000);
    assert.equal(calls.length, 2, 'second read within the hour is cached');
  });

  it('keeps the last good rows when a refresh fails, and is null when there are none', async () => {
    let fail = false;
    const calls: string[] = [];
    const good = okFetch(calls);
    const flaky = (async (url: string | URL | Request) => (fail ? new Response('', { status: 502 }) : good(url))) as typeof fetch;
    const s = new OpenRouterSpend({ managementKey: 'k', fetchImpl: flaky });
    const first = await s.rows(0);
    fail = true;
    assert.deepEqual(await s.rows(2 * 60 * 60 * 1000), first);

    const never = new OpenRouterSpend({ managementKey: 'k', fetchImpl: (async () => new Response('', { status: 403 })) as typeof fetch });
    assert.equal(await never.rows(), null);
  });
});
