/**
 * What OpenRouter actually billed for routed (non-Anthropic) models, per UTC
 * day and model, and how that bill is split across the sessions that used it.
 *
 * Source: GET /api/v1/activity (completed days only, last 30), read with a
 * management key and filtered to one API key by its hash. The current day is
 * not in that feed, so today's routed tokens are priced at the latest day's
 * blended rate and reported as an estimate.
 *
 * The current day is not in that feed, so the key's running `usage_daily`
 * is added as one row for today (model unknown, so it is split across all of
 * today's routed sessions). If that is missing, today's tokens are priced at
 * the latest billed day's blended rate and reported as an estimate.
 */

/** `soFar` marks today's running total, which is still growing. */
export type RoutedDaySpend = { date: string; model: string; usd: number; tokens: number; soFar?: boolean };
export type RoutedUse = { sessionId: string; date: string; model: string; tokens: number };

export type RoutedAllocation = {
  /** USD per `${sessionId}|${date}`. */
  bySessionDay: Map<string, number>;
  /** Everything billed on or after `firstDate`. */
  billedUsd: number;
  /** Part of billedUsd assigned to a session. */
  allocatedUsd: number;
  /** Priced from an earlier day's rate because the day is not billed yet. */
  estimatedUsd: number;
  /** Part of billedUsd that is today's running total. */
  soFarUsd: number;
};

const API = 'https://openrouter.ai/api/v1';
const CACHE_MS = 60 * 60 * 1000;

const modelKey = (m: string) => m.trim().toLowerCase();
const isAnthropic = (m: string) => modelKey(m).startsWith('anthropic/');

/** Rows of an /activity response; Anthropic models are dropped because they are priced at list elsewhere. */
export function parseActivity(body: unknown): RoutedDaySpend[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error('OpenRouter activity: no data array');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const out: RoutedDaySpend[] = [];
  for (const r of data as Record<string, unknown>[]) {
    const model = typeof r['model'] === 'string' ? r['model'] : '';
    const date = typeof r['date'] === 'string' ? r['date'].slice(0, 10) : '';
    if (!model || !/^\d{4}-\d{2}-\d{2}$/.test(date) || isAnthropic(model)) continue;
    out.push({ date, model, usd: num(r['usage']), tokens: num(r['prompt_tokens']) + num(r['completion_tokens']) });
  }
  return out;
}

/** Splits each billed amount by token share: first per model, then whatever is left across unmatched usage. */
function splitByTokens(usd: number, uses: RoutedUse[], into: Map<string, number>): number {
  const total = uses.reduce((s, u) => s + u.tokens, 0);
  if (usd <= 0 || total <= 0) return 0;
  for (const u of uses) {
    const key = `${u.sessionId}|${u.date}`;
    into.set(key, (into.get(key) ?? 0) + (usd * u.tokens) / total);
  }
  return usd;
}

/** Earlier rows are only used as the rate for days not billed yet. */
export function allocateRoutedCost(uses: RoutedUse[], spend: RoutedDaySpend[], firstDate = ''): RoutedAllocation {
  const bySessionDay = new Map<string, number>();
  const inWindow = spend.filter(r => r.date >= firstDate);
  const billedUsd = inWindow.reduce((s, r) => s + r.usd, 0);
  const soFarUsd = inWindow.filter(r => r.soFar).reduce((s, r) => s + r.usd, 0);
  let allocatedUsd = 0;
  let estimatedUsd = 0;

  const spendByDate = new Map<string, RoutedDaySpend[]>();
  for (const s of spend) spendByDate.set(s.date, [...(spendByDate.get(s.date) ?? []), s]);
  const usesByDate = new Map<string, RoutedUse[]>();
  for (const u of uses) if (u.tokens > 0) usesByDate.set(u.date, [...(usesByDate.get(u.date) ?? []), u]);
  const billedDates = [...spendByDate.keys()].sort();

  for (const [date, dayUses] of usesByDate) {
    const daySpend = spendByDate.get(date);
    if (!daySpend) {
      const prior = billedDates.filter(d => d < date).pop();
      if (!prior) continue;
      const rows = spendByDate.get(prior)!.filter(r => !r.soFar);
      const tokens = rows.reduce((s, r) => s + r.tokens, 0);
      if (tokens <= 0) continue;
      const rate = rows.reduce((s, r) => s + r.usd, 0) / tokens;
      const usd = dayUses.reduce((s, u) => s + u.tokens, 0) * rate;
      estimatedUsd += splitByTokens(usd, dayUses, bySessionDay);
      continue;
    }

    const usdByModel = new Map<string, number>();
    for (const r of daySpend) usdByModel.set(modelKey(r.model), (usdByModel.get(modelKey(r.model)) ?? 0) + r.usd);

    const unmatched: RoutedUse[] = [];
    const matched = new Map<string, RoutedUse[]>();
    for (const u of dayUses) {
      const k = modelKey(u.model);
      if (usdByModel.has(k)) matched.set(k, [...(matched.get(k) ?? []), u]);
      else unmatched.push(u);
    }
    let pool = 0;
    for (const [k, usd] of usdByModel) {
      const m = matched.get(k);
      if (m) allocatedUsd += splitByTokens(usd, m, bySessionDay);
      else pool += usd;
    }
    allocatedUsd += splitByTokens(pool, unmatched, bySessionDay);
  }

  return { bySessionDay, billedUsd, allocatedUsd, estimatedUsd, soFarUsd };
}

type FetchFn = typeof fetch;

/**
 * Cached reader for one key's billed activity. `managementKey` lists keys and
 * reads activity; `keyName` picks the key whose spend is wanted. Returns null
 * when unconfigured; keeps the last good answer when a refresh fails.
 */
export class OpenRouterSpend {
  private cached: { at: number; rows: RoutedDaySpend[] } | null = null;
  private readonly managementKey: string;
  private readonly keyName: string;
  private readonly fetchImpl: FetchFn;

  constructor(opts: { managementKey?: string; keyName?: string; fetchImpl?: FetchFn } = {}) {
    this.managementKey = opts.managementKey ?? process.env['OPENROUTER_SPEND_KEY'] ?? '';
    this.keyName = opts.keyName ?? process.env['OPENROUTER_SPEND_KEY_NAME'] ?? 'ConductorKey';
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return this.managementKey !== '';
  }

  async rows(nowMs = Date.now()): Promise<RoutedDaySpend[] | null> {
    if (!this.configured) return null;
    if (this.cached && nowMs - this.cached.at < CACHE_MS) return this.cached.rows;
    try {
      const rows = await this.fetchRows();
      this.cached = { at: nowMs, rows };
      return rows;
    } catch (e) {
      console.warn(`[usage] OpenRouter spend refresh failed: ${(e as Error).message}`);
      return this.cached?.rows ?? null;
    }
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${API}${path}`, {
      headers: { authorization: `Bearer ${this.managementKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`${path} returned ${res.status}`);
    return res.json();
  }

  private async fetchRows(): Promise<RoutedDaySpend[]> {
    const keys = (await this.getJson('/keys')) as { data?: { name?: string; hash?: string; usage_daily?: unknown }[] };
    const key = keys.data?.find(k => k.name === this.keyName);
    if (!key?.hash) throw new Error(`no key named ${this.keyName}`);
    const rows = parseActivity(await this.getJson(`/activity?api_key_hash=${encodeURIComponent(key.hash)}`));
    const today = new Date().toISOString().slice(0, 10);
    if (typeof key.usage_daily === 'number' && key.usage_daily > 0 && !rows.some(r => r.date === today)) {
      rows.push({ date: today, model: '*', usd: key.usage_daily, tokens: 0, soFar: true });
    }
    return rows;
  }
}
