/**
 * Live Claude list prices from OpenRouter's public model list
 * (GET https://openrouter.ai/api/v1/models, no key needed). OpenRouter passes
 * Anthropic's list prices through unchanged, so new models and price changes
 * reach the usage page without a code change. Fetched at most once a day; when
 * the fetch fails the last good list is kept, and with none the caller falls
 * back to its built-in table.
 */

/** USD per million tokens. */
export type Rates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
};

/** `long` applies when one request's prompt is at least `minPromptTokens`. */
export type ModelPrice = Rates & { long?: Rates & { minPromptTokens: number } };

const MODELS_URL = 'https://openrouter.ai/api/v1/models';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

/** OpenRouter prices are USD per token, as strings. */
function perMillion(v: unknown): number | null {
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : null;
}

function readRates(p: Record<string, unknown>): Rates | null {
  const input = perMillion(p['prompt']);
  const output = perMillion(p['completion']);
  if (input === null || output === null) return null;
  return {
    input,
    output,
    cacheRead: perMillion(p['input_cache_read']) ?? input * 0.1,
    cacheWrite5m: perMillion(p['input_cache_write']) ?? input * 1.25,
    cacheWrite1h: perMillion(p['input_cache_write_1h']) ?? input * 2,
  };
}

/**
 * Claude entries of a /models response, keyed the way transcripts name them
 * (`anthropic/claude-opus-5.5` becomes `claude-opus-5-5`). Batch variants and
 * non-Anthropic models are skipped.
 */
export function parseModelList(body: unknown): Map<string, ModelPrice> {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error('OpenRouter models: no data array');
  const out = new Map<string, ModelPrice>();
  for (const m of data as Record<string, unknown>[]) {
    const id = typeof m['id'] === 'string' ? m['id'] : '';
    if (!/^anthropic\/claude-[^:]+$/.test(id)) continue;
    const pricing = m['pricing'] as Record<string, unknown> | undefined;
    const base = pricing && readRates(pricing);
    if (!base) continue;
    const price: ModelPrice = { ...base };
    const overrides = Array.isArray(pricing['overrides']) ? (pricing['overrides'] as Record<string, unknown>[]) : [];
    for (const o of overrides) {
      const min = typeof o['min_prompt_tokens'] === 'number' ? o['min_prompt_tokens'] : 0;
      const rates = readRates(o);
      if (min > 0 && rates && (!price.long || min < price.long.minPromptTokens)) {
        price.long = { ...rates, minPromptTokens: min };
      }
    }
    out.set(id.slice('anthropic/'.length).replace(/\./g, '-'), price);
  }
  return out;
}

/** Rates for one request, using the long-prompt tier when the prompt reaches it. */
export function ratesFor(price: ModelPrice, promptTokens: number): Rates {
  return price.long && promptTokens >= price.long.minPromptTokens ? price.long : price;
}

type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class LivePrices {
  private prices = new Map<string, ModelPrice>();
  private fetchedAt = 0;
  private lastAttempt = 0;
  private inFlight: Promise<void> | null = null;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(opts: { fetcher?: Fetcher; now?: () => number } = {}) {
    this.fetcher = opts.fetcher ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
  }

  get(model: string): ModelPrice | undefined {
    return this.prices.get(model);
  }

  /** ISO time of the list in use, or null when only the built-in table is available. */
  get asOf(): string | null {
    return this.fetchedAt ? new Date(this.fetchedAt).toISOString() : null;
  }

  /** Refetches when the list is a day old; after a failure waits an hour before trying again. Never throws. */
  async ensureFresh(): Promise<void> {
    const now = this.now();
    if (now - this.fetchedAt < MAX_AGE_MS || now - this.lastAttempt < RETRY_MS) return;
    this.inFlight ??= this.load().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async load(): Promise<void> {
    this.lastAttempt = this.now();
    try {
      const res = await this.fetcher(MODELS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = parseModelList(await res.json());
      if (parsed.size === 0) throw new Error('no Claude models in the list');
      this.prices = parsed;
      this.fetchedAt = this.now();
    } catch (e) {
      console.warn(`[usage] OpenRouter price list fetch failed, keeping ${this.fetchedAt ? 'last list' : 'built-in prices'}: ${(e as Error).message}`);
    }
  }
}

export const livePrices = new LivePrices();
