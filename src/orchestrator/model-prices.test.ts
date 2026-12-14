import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelList, ratesFor, LivePrices } from './model-prices.ts';

/** Trimmed from a real /api/v1/models response (2026-12-14). */
const SAMPLE = {
  data: [
    { id: 'anthropic/claude-opus-5.5', pricing: { prompt: '0.000004', completion: '0.00002', web_search: '0.01', input_cache_read: '0.0000002', input_cache_write: '0.000005', input_cache_write_1h: '0.000008' } },
    { id: 'anthropic/claude-opus-5.5:batch', pricing: { prompt: '0.000002', completion: '0.00001' } },
    {
      id: 'anthropic/claude-haiku-5.5',
      pricing: {
        prompt: '0.0000001', completion: '0.0000005', input_cache_read: '0.00000001', input_cache_write: '0.000000125', input_cache_write_1h: '0.0000002',
        overrides: [{ min_prompt_tokens: 100000, prompt: '0.0000005', completion: '0.0000025', input_cache_read: '0.00000005', input_cache_write: '0.000000625', input_cache_write_1h: '0.000001' }],
      },
    },
    { id: 'deepseek/deepseek-v4.1-flash', pricing: { prompt: '0.0000001', completion: '0.0000002' } },
    { id: 'anthropic/claude-broken', pricing: { prompt: 'n/a', completion: '0.00002' } },
  ],
};

const ok = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

describe('parseModelList', () => {
  it('keys Claude models the way transcripts name them, in USD per million tokens', () => {
    const m = parseModelList(SAMPLE);
    assert.deepEqual([...m.keys()].sort(), ['claude-haiku-5-5', 'claude-opus-5-5']);
    assert.deepEqual(m.get('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 });
  });

  it('reads the long-prompt tier from overrides', () => {
    const haiku = parseModelList(SAMPLE).get('claude-haiku-5-5')!;
    assert.deepEqual(haiku.long, { minPromptTokens: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 });
    assert.equal(ratesFor(haiku, 99_999).input, 0.1);
    assert.equal(ratesFor(haiku, 100_000).input, 0.5);
  });

  it('derives missing cache rates from the input price', () => {
    const m = parseModelList({ data: [{ id: 'anthropic/claude-new-6', pricing: { prompt: '0.000002', completion: '0.00001' } }] });
    assert.deepEqual(m.get('claude-new-6'), { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 });
  });

  it('rejects a body without a data array', () => {
    assert.throws(() => parseModelList({ error: 'rate limited' }), /no data array/);
  });
});

describe('LivePrices', () => {
  it('fetches once a day and serves the parsed list', async () => {
    let t = 1_000_000_000_000;
    let calls = 0;
    const lp = new LivePrices({ now: () => t, fetcher: async () => { calls++; return ok(SAMPLE)(); } });
    assert.equal(lp.get('claude-opus-5-5'), undefined);
    assert.equal(lp.asOf, null);
    await lp.ensureFresh();
    assert.equal(lp.get('claude-opus-5-5')?.input, 4);
    assert.equal(lp.asOf, new Date(t).toISOString());
    t += 23 * 60 * 60 * 1000;
    await lp.ensureFresh();
    assert.equal(calls, 1);
    t += 2 * 60 * 60 * 1000;
    await lp.ensureFresh();
    assert.equal(calls, 2);
  });

  it('keeps the last good list when a refetch fails, and waits an hour before retrying', async () => {
    let t = 1_000_000_000_000;
    let fail = false;
    let calls = 0;
    const lp = new LivePrices({
      now: () => t,
      fetcher: async () => { calls++; if (fail) return { ok: false, status: 503, json: async () => ({}) }; return ok(SAMPLE)(); },
    });
    await lp.ensureFresh();
    fail = true;
    t += 25 * 60 * 60 * 1000;
    await lp.ensureFresh();
    assert.equal(calls, 2);
    assert.equal(lp.get('claude-opus-5-5')?.input, 4, 'last good list kept');
    t += 30 * 60 * 1000;
    await lp.ensureFresh();
    assert.equal(calls, 2, 'no retry within the hour');
    t += 31 * 60 * 1000;
    await lp.ensureFresh();
    assert.equal(calls, 3);
  });

  it('never throws and stays empty when the first fetch fails', async () => {
    const lp = new LivePrices({ fetcher: async () => { throw new Error('ENOTFOUND openrouter.ai'); } });
    await lp.ensureFresh();
    assert.equal(lp.get('claude-opus-5-5'), undefined);
    assert.equal(lp.asOf, null);
  });

  it('ignores a list with no Claude models rather than wiping prices', async () => {
    const lp = new LivePrices({ fetcher: ok({ data: [] }) });
    await lp.ensureFresh();
    assert.equal(lp.asOf, null);
  });
});
