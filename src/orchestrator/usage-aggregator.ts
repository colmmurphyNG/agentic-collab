/**
 * OO Phase 0/1/2 — token-usage aggregation for the /usage report endpoint.
 *
 * Walks Claude Code session JSONLs at ~/.claude/projects/<slug>/<sid>.jsonl
 * (mounted into the container via docker-compose.override.yml as
 * /host-projects/<slug>/<sid>.jsonl) and extracts per-event usage data from
 * assistant messages: `message.usage = {input_tokens, output_tokens,
 * cache_read_input_tokens}`. Aggregates by (project_slug, date, model) and
 * applies Anthropic pricing to produce dollar-cost overlays.
 *
 * Refresh model: in-memory cache rebuilt every REFRESH_MS (default 5 min).
 * On-demand refresh via `aggregate({force: true})`. Slow path is the JSONL
 * walk (~3-5s for the current 378-file corpus); cached path returns
 * immediately. Background refresh is best-effort — if the JSONL dir is
 * unreachable, the previous cache is returned with a `stale` flag.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { livePrices, ratesFor, type LivePrices } from './model-prices.ts';
import { OpenRouterSpend, allocateRoutedCost, type RoutedDaySpend, type RoutedUse } from './openrouter-spend.ts';

/**
 * Built-in per-million-token list prices in USD (Anthropic public pricing, 2026-11),
 * used when OpenRouter's live list (model-prices.ts) has no entry or cannot be fetched.
 * Cache writes are priced from `input`: 5-minute writes at 1.25x, 1-hour writes at 2x.
 */
export const MODEL_PRICING: Record<string, { input: number; output: number; cacheRead: number }> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
};

const CACHE_WRITE_5M_MULT = 1.25;
const CACHE_WRITE_1H_MULT = 2;

/** Claude Code's short model aliases. */
const MODEL_ALIASES: Record<string, string> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

/** Unknown Claude models use the most expensive current rate, so cost is never under-reported. */
const UNKNOWN_PRICING = MODEL_PRICING['claude-fable-5-2']!;

/**
 * Maps the model id a transcript records to a MODEL_PRICING key. Handles the
 * `[1m]` context suffix, aliases, and OpenRouter's `anthropic/claude-opus-5.5` form.
 */
export function normalizeModelId(model: string): string {
  let m = model.trim().toLowerCase().replace(/\[1m\]$/, '');
  if (m.startsWith('anthropic/')) m = m.slice('anthropic/'.length).replace(/\./g, '-');
  return MODEL_ALIASES[m] ?? m;
}

/**
 * True for a non-Anthropic model reached through a router such as OpenRouter
 * (e.g. `deepseek/deepseek-v4.1-flash`). The router bills these at its own
 * prices, so Claude list prices must not be applied to them.
 */
export function isRoutedModel(model: string | null): boolean {
  if (!model) return false;
  const m = normalizeModelId(model);
  return !m.startsWith('claude-') && /[/~]/.test(m);
}

export type TokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
};

/** Splits a transcript usage block's cache writes into 5-minute and 1-hour parts. */
export function readTokenUsage(usage: Record<string, unknown>): TokenUsage {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const total = num(usage['cache_creation_input_tokens']);
  const detail = usage['cache_creation'] as Record<string, unknown> | undefined;
  const oneHour = detail ? Math.min(num(detail['ephemeral_1h_input_tokens']), total) : 0;
  return {
    input: num(usage['input_tokens']),
    output: num(usage['output_tokens']),
    cacheRead: num(usage['cache_read_input_tokens']),
    // Without a breakdown, treat every write as 5-minute (the API default).
    cacheWrite5m: total - oneHour,
    cacheWrite1h: oneHour,
  };
}

export type ModelCallCount = { agent: string; date: string; model: string; provider: string | null; calls: number };

/** Days of per-model call counts shown on the usage page. */
const MODEL_CALL_DAYS = 7;

export type DayBucket = {
  date: string;             // YYYY-MM-DD
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;          // input * pricing.input + output * pricing.output + cacheRead * pricing.cacheRead
  routedCostUsd?: number;   // OpenRouter-billed share; not scaled by COST_MULTIPLIER
  sessions: number;         // distinct sessions contributing on this day
};

export type AgentBucket = {
  agent: string;            // derived from customTitle or project_slug
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  routedCostUsd?: number;
  sessions: number;
  topSession?: {
    sessionId: string;
    title: string;
    costUsd: number;
    routedCostUsd?: number;
    inputTokens: number;
    outputTokens: number;
  };
};

export type SessionRow = {
  sessionId: string;
  title: string;            // customTitle or first user-message preview
  agent: string;
  projectSlug: string;
  startTs: string;
  endTs: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  routedCostUsd?: number;
};

export type UsageAggregate = {
  refreshedAt: string;
  windowDays: number;
  totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; routedCostUsd?: number; sessions: number };
  byDay: DayBucket[];
  byAgent: AgentBucket[];
  topSessions: SessionRow[];   // outlier-cost sessions (>= $5 single session) plus top-10 overall
  outliers: SessionRow[];      // sessions >= OUTLIER_USD_THRESHOLD
  stale: boolean;              // true if last refresh failed and we're returning prior cache
  seatQuota: SeatQuotaReport | null; // null when SEAT_QUOTA_TOKENS_PER_MONTH unset
  costMultiplier: number;      // applied to displayed dollar figures; defaults to 1.0
  highlights?: UsageHighlights;
  /** Non-Anthropic models reached through a router; their tokens carry no cost here. */
  routedModels?: { model: string; tokens: number }[];
  /** Calls per agent, day, model and provider (main transcripts only). Absent on aggregates built before this existed. */
  modelCalls?: ModelCallCount[];
  /** How the routed models' cost was found. Absent on aggregates built before this existed. */
  routedSpend?: RoutedSpendSummary;
};

export type RoutedSpendSummary = {
  /** openrouter: billed figures used; unconfigured: no key; unavailable: the fetch failed with nothing cached. */
  source: 'openrouter' | 'unconfigured' | 'unavailable';
  billedUsd: number;
  allocatedUsd: number;
  estimatedUsd: number;
  /** Part of billedUsd that is today's running total. */
  soFarUsd?: number;
};

/** Cost shown for a bucket: list price scaled by the multiplier, plus what OpenRouter billed. */
export function shownCost(b: { costUsd: number; routedCostUsd?: number }, mult: number): number {
  return b.costUsd * mult + (b.routedCostUsd ?? 0);
}

type SpendSource = { configured: boolean; rows(): Promise<RoutedDaySpend[] | null> };

/** Headline figures in the style of Claude Code's own stats panel. */
export type UsageHighlights = {
  favouriteModel: string | null;
  totalTokens: number;         // input + output + cache read + cache write
  cacheWriteTokens: number;
  longestSession: { title: string; durationMs: number } | null;
  activeDays: number;
  mostActiveDay: string | null;
  longestStreak: number;
  currentStreak: number;
};

/** Seat-quota tracking — operator's Anthropic Enterprise tier includes a token
 *  allowance per seat-per-month. /usage shows what % of that allowance the
 *  observed token consumption represents, plus a warning flag when consumption
 *  crosses the alert threshold. Calibrates the cost overlay against real
 *  Enterprise reality rather than list pricing. */
export type SeatQuotaReport = {
  monthlyTokenAllowance: number;
  tokensConsumedThisWindow: number;
  percentConsumed: number;     // tokensConsumedThisWindow / monthlyTokenAllowance × 100
  alertThresholdPct: number;
  isOverThreshold: boolean;
  windowDays: number;          // matches UsageAggregate.windowDays for context
};


const REFRESH_MS = 5 * 60 * 1000;     // 5 minutes
const OUTLIER_USD = 5;                // single-session cost threshold for the outliers list
const TOP_N_SESSIONS = 10;

const DEFAULT_JSONL_DIR = process.env['USAGE_JSONL_DIR'] || '/host-projects';
const DEFAULT_WINDOW_DAYS = parseInt(process.env['USAGE_WINDOW_DAYS'] || '7', 10);
// COST_MULTIPLIER — operator-configurable scale for displayed dollar figures.
// PR #50's list-price overlay is ~100-300× the actual Enterprise contract cost
// per the 2026-05-31 enterprise chargeback calibration. Default 1.0 (list-price);
// operator sets ~0.01 (1%) for Enterprise reality, or 0.0 to suppress dollars.
const COST_MULTIPLIER = parseFloat(process.env['COST_MULTIPLIER'] || '1.0');
// SEAT_QUOTA_TOKENS_PER_MONTH — operator's Anthropic seat token allowance.
// Unset → no seat-quota section in /usage report. Set this to your tier's
// included token allowance (visible in claude.ai usage page after some math
// from the % displayed there). Used to compute %-of-quota consumed.
const SEAT_QUOTA_TOKENS_PER_MONTH = process.env['SEAT_QUOTA_TOKENS_PER_MONTH']
  ? parseInt(process.env['SEAT_QUOTA_TOKENS_PER_MONTH'], 10)
  : null;
// SEAT_QUOTA_ALERT_THRESHOLD_PCT — when %-of-quota crosses this, render
// the seat-quota section in warning style. Default 80%.
const SEAT_QUOTA_ALERT_THRESHOLD_PCT = parseFloat(process.env['SEAT_QUOTA_ALERT_THRESHOLD_PCT'] || '80');


/**
 * List-price cost in USD of one request: the live price when there is one,
 * else the built-in table. Routed (non-Anthropic) models return 0; the router bills them.
 */
export function calcCost(u: TokenUsage, model: string | null, prices: Pick<LivePrices, 'get'> = livePrices): number {
  if (isRoutedModel(model)) return 0;
  const id = model ? normalizeModelId(model) : '';
  const live = id ? prices.get(id) : undefined;
  const promptTokens = u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h;
  const fallback = MODEL_PRICING[id] ?? UNKNOWN_PRICING;
  const r = live
    ? ratesFor(live, promptTokens)
    : { ...fallback, cacheWrite5m: fallback.input * CACHE_WRITE_5M_MULT, cacheWrite1h: fallback.input * CACHE_WRITE_1H_MULT };
  return (u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead
    + u.cacheWrite5m * r.cacheWrite5m + u.cacheWrite1h * r.cacheWrite1h) / 1_000_000;
}

/** Longest and current run of consecutive dates; `dates` are YYYY-MM-DD. */
export function computeStreaks(dates: string[], today: string): { longest: number; current: number } {
  const days = new Set(dates);
  const dayMs = 24 * 60 * 60 * 1000;
  const prevDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - dayMs).toISOString().slice(0, 10);

  let longest = 0;
  for (const d of days) {
    if (days.has(prevDay(d))) continue;  // not the start of a run
    let len = 1;
    let next = new Date(Date.parse(`${d}T00:00:00Z`) + dayMs).toISOString().slice(0, 10);
    while (days.has(next)) {
      len++;
      next = new Date(Date.parse(`${next}T00:00:00Z`) + dayMs).toISOString().slice(0, 10);
    }
    longest = Math.max(longest, len);
  }

  let current = 0;
  for (let d = today; days.has(d); d = prevDay(d)) current++;
  return { longest, current };
}

/** Start of the window: UTC midnight, so N days means N calendar dates including today. */
export function windowCutoffMs(windowDays: number, nowMs: number): number {
  const midnight = new Date(nowMs);
  midnight.setUTCHours(0, 0, 0, 0);
  return midnight.getTime() - (windowDays - 1) * 24 * 60 * 60 * 1000;
}

/** Aggregator with refresh-on-demand cache. */
export class UsageAggregator {
  private cached: UsageAggregate | null = null;
  private refreshing: Promise<UsageAggregate> | null = null;
  private readonly jsonlDir: string;
  private readonly windowDays: number;
  private readonly prices: Pick<LivePrices, 'get' | 'ensureFresh'>;
  private readonly spend: SpendSource;

  constructor(opts: { jsonlDir?: string; windowDays?: number; prices?: Pick<LivePrices, 'get' | 'ensureFresh'>; spend?: SpendSource } = {}) {
    this.jsonlDir = opts.jsonlDir ?? DEFAULT_JSONL_DIR;
    this.windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
    this.prices = opts.prices ?? livePrices;
    this.spend = opts.spend ?? new OpenRouterSpend();
  }

  /** Returns cached aggregate if fresh; otherwise refreshes from disk. */
  async aggregate(opts: { force?: boolean } = {}): Promise<UsageAggregate> {
    const now = Date.now();
    if (!opts.force && this.cached) {
      const age = now - new Date(this.cached.refreshedAt).getTime();
      if (age < REFRESH_MS) return this.cached;
    }
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async doRefresh(): Promise<UsageAggregate> {
    try {
      await this.prices.ensureFresh();
      const result = await this.walkJsonls();
      this.cached = result;
      return result;
    } catch (e) {
      if (this.cached) {
        return { ...this.cached, stale: true };
      }
      throw e;
    }
  }

  /**
   * Transcripts are append-only, so a file last modified before the window
   * cannot hold an in-window event and is skipped unread. Reads are async and
   * the loop yields between files so a large walk never freezes the HTTP server.
   */
  private async walkJsonls(): Promise<UsageAggregate> {
    if (!existsSync(this.jsonlDir)) {
      throw new Error(`JSONL dir not found: ${this.jsonlDir}`);
    }

    const cutoffMs = windowCutoffMs(this.windowDays, Date.now());
    const cutoffIso = new Date(cutoffMs).toISOString();

    // One API response is written as several transcript lines (one per content
    // block), each repeating the same usage. Count each response once.
    const seenResponses = new Set<string>();
    const modelTokens = new Map<string, number>();
    const routedTokens = new Map<string, number>();
    const routedUses = new Map<string, RoutedUse>();
    const dayTokens = new Map<string, number>();
    let cacheWriteTotal = 0;

    // Per-(date) buckets
    const dayMap = new Map<string, DayBucket>();
    // Per-(agent) buckets
    const agentMap = new Map<string, AgentBucket>();
    // Per-session rows
    const sessionMap = new Map<string, SessionRow>();
    // Per-(agent, date, model, provider) call counts
    const modelCallMap = new Map<string, ModelCallCount>();

    let slugs: string[];
    try {
      slugs = readdirSync(this.jsonlDir);
    } catch {
      throw new Error(`Cannot read JSONL dir: ${this.jsonlDir}`);
    }

    for (const slug of slugs) {
      const slugDir = join(this.jsonlDir, slug);
      let files: string[];
      try {
        files = readdirSync(slugDir).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      for (const fn of files) {
        const fp = join(slugDir, fn);
        let content: string;
        try {
          if (statSync(fp).mtimeMs < cutoffMs) continue;
          content = await readFile(fp, 'utf-8');
        } catch { continue; }

        const sessionId = fn.replace(/\.jsonl$/, '');
        let agentName: string | null = null;
        let sessionTitle: string | null = null;
        let sessionStart: string | null = null;
        let sessionEnd: string | null = null;
        let sessionInput = 0;
        let sessionOutput = 0;
        let sessionCacheRead = 0;
        let sessionCost = 0;
        let sessionHasEventsInWindow = false;
        const sessionModelCalls = new Map<string, Omit<ModelCallCount, 'agent'>>();

        for (const line of content.split('\n')) {
          if (!line.trim()) continue;
          let ev: Record<string, unknown>;
          try { ev = JSON.parse(line); } catch { continue; }

          const evType = ev['type'] as string | undefined;

          // Capture per-session metadata
          if (evType === 'custom-title') {
            sessionTitle = (ev['customTitle'] as string) ?? null;
            continue;
          }
          if (evType === 'agent-name') {
            agentName = (ev['agentName'] as string) ?? null;
            continue;
          }

          // Process assistant messages with usage data
          if (evType !== 'assistant') continue;
          const ts = ev['timestamp'] as string | undefined;
          if (!ts || ts < cutoffIso) continue;
          if (!sessionStart || ts < sessionStart) sessionStart = ts;
          if (!sessionEnd || ts > sessionEnd) sessionEnd = ts;
          sessionHasEventsInWindow = true;

          const msg = ev['message'] as Record<string, unknown> | undefined;
          const usage = msg?.['usage'] as Record<string, unknown> | undefined;
          const model = (msg?.['model'] as string) ?? null;
          if (!usage) continue;

          const responseId = msg?.['id'] as string | undefined;
          if (responseId) {
            const key = `${responseId}|${(ev['requestId'] as string) ?? ''}`;
            if (seenResponses.has(key)) continue;
            seenResponses.add(key);
          }

          if (model && !model.startsWith('<')) {
            const provider = typeof msg?.['provider'] === 'string' ? (msg['provider'] as string) : null;
            const key = `${ts.slice(0, 10)}|${model}|${provider ?? ''}`;
            const c = sessionModelCalls.get(key) ?? { date: ts.slice(0, 10), model, provider, calls: 0 };
            c.calls += 1;
            sessionModelCalls.set(key, c);
          }

          const tokens = readTokenUsage(usage);
          const { input, output, cacheRead } = tokens;
          const cacheWrite = tokens.cacheWrite5m + tokens.cacheWrite1h;
          const cost = calcCost(tokens, model, this.prices);

          const allTokens = input + output + cacheRead + cacheWrite;
          cacheWriteTotal += cacheWrite;
          if (model) modelTokens.set(model, (modelTokens.get(model) ?? 0) + allTokens);
          if (model && isRoutedModel(model)) {
            routedTokens.set(model, (routedTokens.get(model) ?? 0) + allTokens);
            const key = `${sessionId}|${ts.slice(0, 10)}|${model}`;
            const use = routedUses.get(key) ?? { sessionId, date: ts.slice(0, 10), model, tokens: 0 };
            use.tokens += allTokens;
            routedUses.set(key, use);
          }

          sessionInput += input;
          sessionOutput += output;
          sessionCacheRead += cacheRead;
          sessionCost += cost;

          // Day bucket
          const date = ts.slice(0, 10);
          let dayBucket = dayMap.get(date);
          if (!dayBucket) {
            dayBucket = { date, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 0 };
            dayMap.set(date, dayBucket);
          }
          dayBucket.inputTokens += input;
          dayBucket.outputTokens += output;
          dayBucket.cacheReadTokens += cacheRead;
          dayBucket.costUsd += cost;
          dayTokens.set(date, (dayTokens.get(date) ?? 0) + allTokens);
        }

        if (!sessionHasEventsInWindow) continue;

        const agent = agentName ?? sessionTitle ?? slug.replace(/^-Users-test-user-/, '').replace(/-/g, '/');
        const title = sessionTitle ?? `${agent} — ${sessionId.slice(0, 8)}`;

        // Session row
        sessionMap.set(sessionId, {
          sessionId,
          title,
          agent,
          projectSlug: slug,
          startTs: sessionStart!,
          endTs: sessionEnd!,
          inputTokens: sessionInput,
          outputTokens: sessionOutput,
          cacheReadTokens: sessionCacheRead,
          costUsd: sessionCost,
        });

        for (const c of sessionModelCalls.values()) {
          const key = `${agent}|${c.date}|${c.model}|${c.provider ?? ''}`;
          const row = modelCallMap.get(key) ?? { agent, ...c, calls: 0 };
          row.calls += c.calls;
          modelCallMap.set(key, row);
        }

        // Agent bucket
        let agentBucket = agentMap.get(agent);
        if (!agentBucket) {
          agentBucket = { agent, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, sessions: 0 };
          agentMap.set(agent, agentBucket);
        }
        agentBucket.inputTokens += sessionInput;
        agentBucket.outputTokens += sessionOutput;
        agentBucket.cacheReadTokens += sessionCacheRead;
        agentBucket.costUsd += sessionCost;
        agentBucket.sessions += 1;

        // Day-session counter is approximate — count per day where the session contributed
        const days = new Set<string>();
        for (const date of dayMap.keys()) {
          if (sessionStart && date >= sessionStart.slice(0, 10) && sessionEnd && date <= sessionEnd.slice(0, 10)) {
            days.add(date);
          }
        }
        for (const d of days) {
          const db = dayMap.get(d);
          if (db) db.sessions += 1;
        }
      }
    }

    const routedSpend = await this.applyRoutedSpend([...routedUses.values()], cutoffIso.slice(0, 10), sessionMap, agentMap, dayMap);

    // Compute top session per agent
    const sessionsByAgent = new Map<string, SessionRow[]>();
    for (const s of sessionMap.values()) {
      const list = sessionsByAgent.get(s.agent) ?? [];
      list.push(s);
      sessionsByAgent.set(s.agent, list);
    }
    for (const [agent, sessions] of sessionsByAgent) {
      sessions.sort((a, b) => shownCost(b, COST_MULTIPLIER) - shownCost(a, COST_MULTIPLIER));
      const top = sessions[0];
      if (top) {
        const ab = agentMap.get(agent);
        if (ab) ab.topSession = {
          sessionId: top.sessionId,
          title: top.title,
          costUsd: top.costUsd,
          ...(top.routedCostUsd !== undefined ? { routedCostUsd: top.routedCostUsd } : {}),
          inputTokens: top.inputTokens,
          outputTokens: top.outputTokens,
        };
      }
    }

    // Top-N overall + outliers
    const byShownCost = (a: { costUsd: number; routedCostUsd?: number }, b: { costUsd: number; routedCostUsd?: number }) =>
      shownCost(b, COST_MULTIPLIER) - shownCost(a, COST_MULTIPLIER);
    const allSessions = [...sessionMap.values()].sort(byShownCost);
    const topSessions = allSessions.slice(0, TOP_N_SESSIONS);
    const outliers = allSessions.filter(s => s.costUsd + (s.routedCostUsd ?? 0) >= OUTLIER_USD);

    // Totals
    const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, routedCostUsd: 0, sessions: sessionMap.size };
    for (const ab of agentMap.values()) {
      totals.inputTokens += ab.inputTokens;
      totals.outputTokens += ab.outputTokens;
      totals.cacheReadTokens += ab.cacheReadTokens;
      totals.costUsd += ab.costUsd;
      totals.routedCostUsd += ab.routedCostUsd ?? 0;
    }

    // Seat-quota tracking — computed only when SEAT_QUOTA_TOKENS_PER_MONTH is set.
    //
    // Semantics: `percentConsumed` is the **monthly-projected** % of allowance
    // at current burn rate, NOT raw (consumed / monthly_allowance). The
    // projection extrapolates the observed N-day consumption to 30 days, then
    // divides by the monthly allowance.
    //
    // Why projection: claude.ai's Usage page shows weekly cap % used (e.g.
    // "50% used, resets Tue 6:00 AM"). A raw (consumed/window) ÷ monthly view
    // would always under-report relative to claude.ai because the window is
    // smaller than a month. The projection makes our % directly comparable —
    // "if this burn rate holds for a full month, you'll use X% of allowance."
    //
    // Includes input + output + cache-read against the allowance. Anthropic's
    // actual seat-quota accounting may weight cache-reads at < full price;
    // operator self-calibrates SEAT_QUOTA_TOKENS_PER_MONTH against the visible
    // claude.ai % over 1-2 weeks until our % and theirs converge.
    let seatQuota: SeatQuotaReport | null = null;
    if (SEAT_QUOTA_TOKENS_PER_MONTH && SEAT_QUOTA_TOKENS_PER_MONTH > 0) {
      const consumed = totals.inputTokens + totals.outputTokens + totals.cacheReadTokens;
      const monthlyProjected = this.windowDays > 0
        ? (consumed / this.windowDays) * 30
        : consumed;
      const percent = (monthlyProjected / SEAT_QUOTA_TOKENS_PER_MONTH) * 100;
      seatQuota = {
        monthlyTokenAllowance: SEAT_QUOTA_TOKENS_PER_MONTH,
        tokensConsumedThisWindow: consumed,
        percentConsumed: percent,
        alertThresholdPct: SEAT_QUOTA_ALERT_THRESHOLD_PCT,
        isOverThreshold: percent >= SEAT_QUOTA_ALERT_THRESHOLD_PCT,
        windowDays: this.windowDays,
      };
    }

    const highlights = buildHighlights({
      totals,
      cacheWriteTotal,
      modelTokens,
      dayTokens,
      sessions: [...sessionMap.values()],
      today: new Date().toISOString().slice(0, 10),
    });

    return {
      highlights,
      routedModels: [...routedTokens.entries()]
        .map(([model, tokens]) => ({ model, tokens }))
        .sort((a, b) => b.tokens - a.tokens),
      routedSpend,
      modelCalls: [...modelCallMap.values()].sort((a, b) =>
        b.date.localeCompare(a.date) || a.agent.localeCompare(b.agent) || b.calls - a.calls),
      refreshedAt: new Date().toISOString(),
      windowDays: this.windowDays,
      totals,
      byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      byAgent: [...agentMap.values()].sort(byShownCost),
      topSessions,
      outliers,
      stale: false,
      seatQuota,
      costMultiplier: COST_MULTIPLIER,
    };
  }

  /** Adds each routed session's share of the OpenRouter bill to its session, agent and day. */
  private async applyRoutedSpend(
    uses: RoutedUse[],
    firstDate: string,
    sessionMap: Map<string, SessionRow>,
    agentMap: Map<string, AgentBucket>,
    dayMap: Map<string, DayBucket>,
  ): Promise<RoutedSpendSummary> {
    if (!this.spend.configured) return { source: 'unconfigured', billedUsd: 0, allocatedUsd: 0, estimatedUsd: 0 };
    const rows = await this.spend.rows();
    if (!rows) return { source: 'unavailable', billedUsd: 0, allocatedUsd: 0, estimatedUsd: 0 };

    const alloc = allocateRoutedCost(uses, rows, firstDate);
    for (const [key, usd] of alloc.bySessionDay) {
      const [sessionId, date] = key.split('|') as [string, string];
      const session = sessionMap.get(sessionId);
      if (!session) continue;
      session.routedCostUsd = (session.routedCostUsd ?? 0) + usd;
      const agent = agentMap.get(session.agent);
      if (agent) agent.routedCostUsd = (agent.routedCostUsd ?? 0) + usd;
      const day = dayMap.get(date);
      if (day) day.routedCostUsd = (day.routedCostUsd ?? 0) + usd;
    }
    return { source: 'openrouter', billedUsd: alloc.billedUsd, allocatedUsd: alloc.allocatedUsd, estimatedUsd: alloc.estimatedUsd, soFarUsd: alloc.soFarUsd };
  }
}


function buildHighlights(input: {
  totals: UsageAggregate['totals'];
  cacheWriteTotal: number;
  modelTokens: Map<string, number>;
  dayTokens: Map<string, number>;
  sessions: SessionRow[];
  today: string;
}): UsageHighlights {
  let favouriteModel: string | null = null;
  let favouriteTokens = -1;
  for (const [model, tokens] of input.modelTokens) {
    // '<synthetic>' marks locally generated messages, not a model anyone chose
    if (model === '<synthetic>') continue;
    if (tokens > favouriteTokens) { favouriteModel = model; favouriteTokens = tokens; }
  }

  let longestSession: UsageHighlights['longestSession'] = null;
  for (const s of input.sessions) {
    const durationMs = Date.parse(s.endTs) - Date.parse(s.startTs);
    if (!longestSession || durationMs > longestSession.durationMs) longestSession = { title: s.title, durationMs };
  }

  let mostActiveDay: string | null = null;
  let mostActiveTokens = -1;
  for (const [date, tokens] of input.dayTokens) {
    if (tokens > mostActiveTokens) { mostActiveDay = date; mostActiveTokens = tokens; }
  }

  const streaks = computeStreaks([...input.dayTokens.keys()], input.today);
  const { inputTokens, outputTokens, cacheReadTokens } = input.totals;
  return {
    favouriteModel,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + input.cacheWriteTotal,
    cacheWriteTokens: input.cacheWriteTotal,
    longestSession,
    activeDays: input.dayTokens.size,
    mostActiveDay,
    longestStreak: streaks.longest,
    currentStreak: streaks.current,
  };
}

function formatDuration(ms: number): string {
  const secs = Math.floor(ms / 1000);
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m ${secs % 60}s`;
}

/** Format the aggregate as a markdown report for the /usage HTML endpoint. */
export function renderUsageMarkdown(agg: UsageAggregate): string {
  const fmtTokens = (n: number) => {
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
    if (n >= 1_000_000) return `${Math.round(n / 1_000_000)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
    return `${n}`;
  };
  // Cost multiplier scales the list-price overlay against Enterprise reality.
  // Default 1.0 (list-price), operator can set COST_MULTIPLIER=0.01 (or whatever
  // their actual/list ratio is) to make the displayed dollars directionally
  // useful instead of wildly inflated. Calibration source: a 2026-05-31
  // enterprise chargeback review showed ~0.3-1% of list price on that plan.
  const mult = agg.costMultiplier;
  const fmtUsd = (n: number) => `$${(n * mult).toFixed(2)}`;
  // Routed shares are what OpenRouter billed, so the multiplier is not applied to them.
  const fmtShown = (b: { costUsd: number; routedCostUsd?: number }) => `$${shownCost(b, mult).toFixed(2)}`;

  const lines: string[] = [];
  lines.push(`# Token Usage — last ${agg.windowDays} days`);
  lines.push('');
  if (agg.stale) {
    lines.push(`> ⚠️ Stale: last refresh attempt failed; showing previous cache from ${agg.refreshedAt}.`);
    lines.push('');
  } else {
    lines.push(`_Refreshed: ${agg.refreshedAt}_`);
    lines.push('');
  }

  if (agg.highlights) {
    const h = agg.highlights;
    const plural = (n: number) => `${n} day${n === 1 ? '' : 's'}`;
    lines.push('## Highlights');
    lines.push('');
    lines.push(`- **Favourite model:** ${h.favouriteModel ?? '—'} · **Total tokens:** ${fmtTokens(h.totalTokens)}`);
    lines.push(`- **Sessions:** ${agg.totals.sessions} · **Longest session:** ${h.longestSession ? formatDuration(h.longestSession.durationMs) : '—'}`);
    lines.push(`- **Active days:** ${h.activeDays}/${agg.windowDays} · **Longest streak:** ${plural(h.longestStreak)} · **Current streak:** ${plural(h.currentStreak)}`);
    lines.push(`- **Most active day:** ${h.mostActiveDay ?? '—'}`);
    lines.push(`- **Input** ${fmtTokens(agg.totals.inputTokens)} · **Output** ${fmtTokens(agg.totals.outputTokens)} · **Cache read** ${fmtTokens(agg.totals.cacheReadTokens)} · **Cache write** ${fmtTokens(h.cacheWriteTokens)}`);
    lines.push('');
  }

  // Seat-quota section — only renders when SEAT_QUOTA_TOKENS_PER_MONTH is set
  if (agg.seatQuota) {
    const sq = agg.seatQuota;
    const label = sq.isOverThreshold ? '## 🔴 Seat quota — OVER threshold' : '## Seat quota';
    lines.push(label);
    lines.push('');
    lines.push(`- **Allowance:** ${fmtTokens(sq.monthlyTokenAllowance)} tokens/month (from \`SEAT_QUOTA_TOKENS_PER_MONTH\`)`);
    lines.push(`- **Consumed in last ${sq.windowDays}d:** ${fmtTokens(sq.tokensConsumedThisWindow)} tokens`);
    lines.push(`- **Monthly burn-rate projection:** ${sq.percentConsumed.toFixed(1)}% of allowance at current pace`);
    lines.push(`- **Alert threshold:** ${sq.alertThresholdPct.toFixed(0)}%`);
    if (sq.isOverThreshold) {
      lines.push('');
      lines.push(`> ⚠️ **Over quota threshold.** At your last-${sq.windowDays}-day burn rate, monthly consumption projects to ${sq.percentConsumed.toFixed(1)}% of the seat allowance. Investigate the per-agent breakdown below for outlier sessions, or recalibrate \`SEAT_QUOTA_TOKENS_PER_MONTH\` if you think this is a false alarm (compare against claude.ai's Usage page %).`);
    }
    lines.push('');
  }

  // Headline totals
  lines.push('## Totals');
  lines.push('');
  lines.push(`- **Input:** ${fmtTokens(agg.totals.inputTokens)} tokens`);
  lines.push(`- **Output:** ${fmtTokens(agg.totals.outputTokens)} tokens`);
  lines.push(`- **Cache read:** ${fmtTokens(agg.totals.cacheReadTokens)} tokens`);
  if (mult === 1.0) {
    lines.push(`- **Claude, estimated at list price:** **${fmtUsd(agg.totals.costUsd)}** — note: this is Anthropic public list pricing; Enterprise contracts typically pay ~1% of this`);
  } else {
    lines.push(`- **Estimated cost (× ${mult.toFixed(2)} multiplier):** **${fmtUsd(agg.totals.costUsd)}**`);
  }
  lines.push(`- **Sessions:** ${agg.totals.sessions}`);
  const rs = agg.routedSpend;
  if (rs?.source === 'openrouter' && rs.billedUsd + rs.estimatedUsd > 0) {
    const list = (agg.routedModels ?? []).map((r) => `${r.model} ${fmtTokens(r.tokens)}`).join(', ');
    const soFar = (rs.soFarUsd ?? 0) >= 0.01 ? `, including $${rs.soFarUsd!.toFixed(2)} so far today` : '';
    lines.push(`- **OpenRouter (billed):** **$${rs.billedUsd.toFixed(2)}**${soFar}${list ? `, for ${list} tokens` : ''}. Each day's bill is split across that day's routed sessions by token share, so per-session figures are estimates.`);
    const unassigned = rs.billedUsd - rs.allocatedUsd;
    if (unassigned >= 0.01) lines.push(`  - $${unassigned.toFixed(2)} of it matched no session here and is in this total only.`);
    if (rs.estimatedUsd >= 0.01) lines.push(`  - **Plus about $${rs.estimatedUsd.toFixed(2)} not billed yet** (today), priced at the last billed day's rate.`);
  } else if (agg.routedModels?.length) {
    const list = agg.routedModels.map((r) => `${r.model} ${fmtTokens(r.tokens)}`).join(', ');
    const why = rs?.source === 'unavailable' ? ' OpenRouter could not be reached, so their cost is missing.' : '';
    lines.push(`- **Routed, not priced here:** ${list} tokens. These go through OpenRouter and are billed there, so they are left out of the dollar figures.${why}`);
  }
  lines.push('');

  // Burn-rate trend (linear extrapolation)
  if (agg.byDay.length >= 2) {
    const recent = agg.byDay.slice(-Math.min(7, agg.byDay.length));
    const recentCost = recent.reduce((s, d) => s + shownCost(d, mult), 0);
    const daysCovered = recent.length;
    const dailyAvg = recentCost / daysCovered;
    lines.push(`**Burn rate (last ${daysCovered}d avg):** $${dailyAvg.toFixed(2)}/day · ${fmtTokens(recent.reduce((s, d) => s + d.inputTokens + d.outputTokens, 0) / daysCovered)} tokens/day`);
    lines.push('');
  }

  // Per-agent breakdown
  lines.push('## Per agent');
  lines.push('');
  lines.push('| Agent | Sessions | Input | Output | Cache read | Cost | Top session |');
  lines.push('|-------|---------:|------:|-------:|-----------:|-----:|-------------|');
  for (const ab of agg.byAgent) {
    const top = ab.topSession ? `${ab.topSession.title.slice(0, 50)} (${fmtShown(ab.topSession)})` : '—';
    lines.push(`| ${ab.agent} | ${ab.sessions} | ${fmtTokens(ab.inputTokens)} | ${fmtTokens(ab.outputTokens)} | ${fmtTokens(ab.cacheReadTokens)} | ${fmtShown(ab)} | ${top} |`);
  }
  lines.push('');

  lines.push(...renderModelCalls(agg.modelCalls));

  // Daily breakdown
  lines.push('## By day');
  lines.push('');
  lines.push('| Date | Sessions | Input | Output | Cache read | Cost |');
  lines.push('|------|---------:|------:|-------:|-----------:|-----:|');
  for (const d of agg.byDay) {
    lines.push(`| ${d.date} | ${d.sessions} | ${fmtTokens(d.inputTokens)} | ${fmtTokens(d.outputTokens)} | ${fmtTokens(d.cacheReadTokens)} | ${fmtShown(d)} |`);
  }
  lines.push('');

  // Outlier sessions (>= $5)
  if (agg.outliers.length > 0) {
    lines.push(`## Cost outliers (≥ $${OUTLIER_USD} single session)`);
    lines.push('');
    lines.push('| Date | Agent | Session | Cost | Input | Output |');
    lines.push('|------|-------|---------|-----:|------:|-------:|');
    for (const s of agg.outliers) {
      lines.push(`| ${s.startTs.slice(0, 10)} | ${s.agent} | ${s.title.slice(0, 60)} | ${fmtShown(s)} | ${fmtTokens(s.inputTokens)} | ${fmtTokens(s.outputTokens)} |`);
    }
    lines.push('');
  }

  // Top sessions
  lines.push(`## Top ${TOP_N_SESSIONS} sessions by cost`);
  lines.push('');
  lines.push('| Rank | Date | Agent | Session | Cost |');
  lines.push('|-----:|------|-------|---------|-----:|');
  for (let i = 0; i < agg.topSessions.length; i++) {
    const s = agg.topSessions[i]!;
    lines.push(`| ${i + 1} | ${s.startTs.slice(0, 10)} | ${s.agent} | ${s.title.slice(0, 60)} | ${fmtShown(s)} |`);
  }

  return lines.join('\n');
}

/**
 * One row per day, agent and model, newest day first, with the providers that
 * served it. Shows which model each agent actually ran on, so a change is visible.
 */
export function renderModelCalls(rows: ModelCallCount[] | undefined, days: number = MODEL_CALL_DAYS): string[] {
  if (!rows || rows.length === 0) return [];
  const dates = [...new Set(rows.map((r) => r.date))].sort().reverse().slice(0, days);
  const grouped = new Map<string, { date: string; agent: string; model: string; calls: number; providers: Map<string, number> }>();
  for (const r of rows) {
    if (!dates.includes(r.date)) continue;
    const key = `${r.date}|${r.agent}|${r.model}`;
    const g = grouped.get(key) ?? { date: r.date, agent: r.agent, model: r.model, calls: 0, providers: new Map<string, number>() };
    g.calls += r.calls;
    if (r.provider) g.providers.set(r.provider, (g.providers.get(r.provider) ?? 0) + r.calls);
    grouped.set(key, g);
  }
  const out = [`## Models by agent, last ${dates.length} days`, '', '| Date | Agent | Model | Calls | Served by |', '|------|-------|-------|------:|-----------|'];
  const sorted = [...grouped.values()].sort((a, b) =>
    b.date.localeCompare(a.date) || a.agent.localeCompare(b.agent) || b.calls - a.calls);
  for (const g of sorted) {
    const servedBy = [...g.providers.entries()].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p} ${n}`).join(', ') || '—';
    out.push(`| ${g.date} | ${g.agent} | ${g.model} | ${g.calls} | ${servedBy} |`);
  }
  out.push('');
  return out;
}
