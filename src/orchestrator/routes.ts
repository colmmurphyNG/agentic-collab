/**
 * HTTP API routes for the orchestrator.
 * Uses URLPattern for routing. No frameworks.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, rmSync, statSync, createWriteStream, createReadStream, realpathSync } from 'node:fs';
import { join, basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderMarkdown, wrapInHtml, DOC_PAGES } from '../docs/render.ts';
import { hostname } from 'node:os';
import type { Database } from './database.ts';
import type { WebSocketServer } from '../shared/websocket-server.ts';
import type { AgentState, DashboardMessage, DecisionOption, DestinationRecord, EngineType, FileRecord, PendingMessage, ProxyCommand, ProxyResponse, ProxyRegistration, TodoStatus } from '../shared/types.ts';
import { TELEGRAM_FILE_MAX_BYTES, type TelegramDispatcher, type TelegramFile } from './telegram.ts';
import { sanitizeMessage, generateMessageId } from '../shared/sanitize.ts';
import { parseCron, nextFireAt as cronNextFireAt } from '../shared/cron.ts';
import { getVersion, versionsMatch } from '../shared/version.ts';
import type { LockManager } from '../shared/lock.ts';
import { OVERLAY_ROUTES, isAgentRoute, isOverlayRoute, routeConfigured, routeModels } from './gateway-route.ts';
import { getPersonasDir, parseFrontmatter, createPersonaAndAgent, syncSinglePersona, syncPersonasWithDiff, updateFrontmatterField, resolvePersonaPath, toHostPath } from './persona.ts';
import {
  spawnAgent, resumeAgent, suspendAgent, destroyAgent,
  reloadAgent, recoverAgent, recycleAgent, unwedgeAgent, interruptAgent, compactAgent, killAgent,
  executeCustomButton, executeIndicatorAction,
  type LifecycleContext,
} from './lifecycle.ts';
import { getAdapter } from './adapters/index.ts';
import { shutdownAgents, restoreAllAgents } from './network.ts';
import { markProxyAlive } from './proxy-liveness.ts';
import { UsageAggregator, renderUsageMarkdown } from './usage-aggregator.ts';
import { buildBoard, NEXT5_DEFER_MS, NEXT5_DEFAULT_LEAD } from './board.ts';
import { DroneAuditAggregator, renderAuditMarkdown } from './drone-audit.ts';
import { sessionName } from '../shared/agent-entity.ts';
import { paneEndsWithShellPrompt } from './cli-failure-patterns.ts';
import { recordTelegramInbound, getActiveTelegramRoute, maybeAutoClearOnCommPref, isCommPrefDirective, isQuietCommand, clearAllTelegramRoutes, clearTelegramRoute, listTelegramRoutes, _resetTelegramRoutes } from './telegram-routing.ts';
import { updateLinkError } from './update-link.ts';
import { logIfSlow } from './scratch-index.ts';
import {
  createScratchIndexer, scratchIndexStatus, scratchTotals, scratchPersonaCounts, listScratchDocs, searchScratchNames,
  searchScratchContent, scratchSnippet, normalizeQuery, clampInt, MIN_CONTENT_QUERY_CHARS, type ScratchDocRow,
} from './scratch-search.ts';
import { parseManifestHours } from './manifest.ts';
import type { MessageDispatcher } from './message-dispatcher.ts';
import type { UsagePoller } from './usage-poller.ts';

/**
 * Per-agent message cap for GET /api/dashboard/threads. With no cap the route
 * loads every message ever stored, which exceeds the container's memory limit.
 */
export const THREADS_DEFAULT_LIMIT = 200;
export const THREADS_MAX_LIMIT = 2000;

/** Parses the `limit` query param: default when absent, clamped to 1..max, null when not a whole number. */
export function parseThreadsLimit(raw: string | null): number | null {
  if (raw === null) return THREADS_DEFAULT_LIMIT;
  if (!/^\d{1,9}$/.test(raw.trim())) return null;
  return Math.min(THREADS_MAX_LIMIT, Math.max(1, parseInt(raw, 10)));
}

/** Validates agent and persona names: 1-63 chars, alphanumeric start, [a-zA-Z0-9_-]. */
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

/**
 * Shared context injected into all route handlers.
 *
 * - db: SQLite persistence (agents, events, messages, proxies)
 * - wss: WebSocket server for real-time dashboard updates
 * - locks: Per-agent SQLite locks for lifecycle serialization
 * - proxyDispatch: Sends commands to tmux proxies (with retry)
 * - getDashboardHtml: Lazy-loaded dashboard HTML (cached after first read)
 * - orchestratorHost: Public URL for system prompts and inter-agent messaging
 * - orchestratorSecret: Shared secret for POST/DELETE auth (null = no auth)
 *
 * Lifecycle operations use makeLifecycleCtx() to extract the subset they need.
 */
export type RouteContext = {
  db: Database;
  wss: WebSocketServer;
  locks: LockManager;
  proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  getDashboardHtml: () => string;
  orchestratorHost: string;
  orchestratorSecret: string | null;
  messageDispatcher: MessageDispatcher;
  usagePoller: UsagePoller;
  voiceEnabled: boolean;
  accountStore: import('./accounts.ts').AccountStore;
  pagesDir: string;
  storesDir: string;
  filesDir: string;
  telegramDispatcher: TelegramDispatcher;
  /** Ticket state files read by /api/board; unset leaves the board without owed items. */
  ticketsDir?: string | null;
};

/**
 * Resolve the proxy ID for an agent at spawn/resume time.
 * Priority: explicit body value > agent's existing proxyId > any available proxy.
 */
function resolveProxyId(ctx: RouteContext, agent: { proxyId: string | null }, bodyProxyId?: string): string {
  // 1. Explicit override from request body
  if (bodyProxyId) return bodyProxyId;

  // 2. Already assigned (e.g. from a previous spawn)
  if (agent.proxyId) return agent.proxyId;

  // 3. Fall back to any registered proxy
  const proxies = ctx.db.listProxies();
  if (proxies.length > 0) return proxies[0]!.proxyId;

  return '';
}

/**
 * Self-heal: when a proxy (re-)registers, recover any failed agents on it
 * whose tmux sessions are still alive **and** whose pane shows a live CLI
 * (not just a bare shell prompt).
 *
 * The pane check (item HH) covers the case where the tmux session was
 * recreated externally (e.g. by a tmux/proxy restart) but the CLI engine
 * was never spawned inside it — the session "exists" yet only the host
 * shell is alive. Without the check, this routine would flip the agent
 * back to `active` and the dashboard would surface a healthy state while
 * messages get delivered into a bare zsh and discarded.
 */
export async function recoverFailedAgents(ctx: RouteContext, proxyId: string): Promise<void> {
  const agents = ctx.db.listAgents().filter(
    (a) => a.proxyId === proxyId && a.state === 'failed',
  );
  if (agents.length === 0) return;

  let recovered = 0;
  for (const agent of agents) {
    const session = sessionName(agent);
    const result = await ctx.proxyDispatch(proxyId, {
      action: 'has_session',
      sessionName: session,
    });

    if (!(result.ok && result.data === true)) continue;

    // Pane exists. Now verify the CLI is actually alive inside it — not
    // just a bare zsh/bash prompt left behind by a vanished CLI.
    const cap = await ctx.proxyDispatch(proxyId, {
      action: 'capture',
      sessionName: session,
      lines: 30,
    });
    if (cap.ok && typeof cap.data === 'string' && paneEndsWithShellPrompt(cap.data)) {
      // Pane exists but CLI is gone — refuse to self-heal. The agent
      // stays `failed` so the dashboard surfaces the real state and the
      // operator can decide to Recycle.
      ctx.db.logEvent(agent.name, 'self_heal_refused', undefined, {
        reason: 'tmux session alive but CLI not running (bare shell prompt)',
      });
      continue;
    }

    const current = ctx.db.getAgent(agent.name);
    if (!current || current.state !== 'failed') continue;
    ctx.db.updateAgentState(agent.name, 'active', current.version, {
      lastActivity: new Date().toISOString(),
      failedAt: null,
      failureReason: null,
    });
    ctx.db.logEvent(agent.name, 'self_healed', undefined, {
      reason: 'Proxy re-registered, tmux session alive with CLI running',
    });
    ctx.wss.broadcast(JSON.stringify({
      type: 'agent_update',
      agent: ctx.db.getAgent(agent.name),
    }));
    recovered++;
  }

  if (recovered > 0) {
    console.log(`[proxy-register] Self-healed ${recovered} agents on ${proxyId}`);
  }
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse, match: URLPatternResult, ctx: RouteContext) => Promise<void>;

/**
 * macOS sidecar metadata that must never be stored in, or served from, a page
 * bundle. AppleDouble files (`._foo.md`) are binary resource forks that end in
 * `.md`, so any `*.md` glob picks them up; feeding one to `renderMarkdown`
 * pins the event loop and wedges the orchestrator (all HTTP stops, CPU 100%,
 * log silence). Publishing from a macOS host produces them routinely — a live
 * sweep found 655 across 212 published bundles, 194 of them `._index.md`.
 */
export function isJunkFile(name: string): boolean {
  return name.startsWith('._') || name === '.DS_Store';
}

/**
 * Recursively delete macOS sidecar files left behind by a tar extract.
 *
 * Exported for direct testing: GNU/busybox tar (what the container runs)
 * extracts `._*` entries as ordinary files, but macOS bsdtar consumes them as
 * resource-fork metadata instead, so the contaminated-extract scenario cannot
 * be reproduced faithfully through HTTP on a macOS test host.
 */
export function pruneJunkFiles(dir: string): number {
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += pruneJunkFiles(p);
    } else if (isJunkFile(entry.name)) {
      rmSync(p, { force: true });
      removed++;
    }
  }
  return removed;
}

type Route = {
  method: string;
  pattern: URLPattern;
  handler: RouteHandler;
};

type ScratchIndexerFactoryOptions = { personas?: () => Set<string>; intervalMs?: number; log?: (l: string) => void };

/** The scratch helpers live inside buildRoutes, so the indexer factory is handed
 *  out here once `createRouter` has run. */
export const scratchIndexerState: {
  create: ((db: Database, opts?: ScratchIndexerFactoryOptions) => ReturnType<typeof createScratchIndexer>) | null;
} = { create: null };

function buildRoutes(): Route[] {
  const routes: Route[] = [];
  const route = (method: string, pathname: string, handler: RouteHandler) => {
    routes.push({ method, pattern: new URLPattern({ pathname }), handler });
  };

// ── Dashboard ──

route('GET', '/dashboard', async (_req, res, _match, ctx) => {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache, no-store, must-revalidate',
  });
  res.end(ctx.getDashboardHtml());
});

// Serve dashboard ES module assets (*.js files under src/dashboard/)
const ASSET_TYPES: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.ts': 'application/javascript; charset=utf-8', // browser-native type stripping
  '.css': 'text/css; charset=utf-8',
};

route('GET', '/dashboard/assets/:path+', async (req, res, match) => {
  const filePath = match.pathname.groups['path'] ?? '';
  const ext = filePath.slice(filePath.lastIndexOf('.'));
  const contentType = ASSET_TYPES[ext];
  if (filePath.includes('..') || !contentType) {
    res.writeHead(400); res.end('Bad request'); return;
  }
  try {
    const fullPath = join(import.meta.dirname!, '..', 'dashboard', filePath);
    const content = readFileSync(fullPath, 'utf-8');
    res.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-cache, no-store, must-revalidate',
    });
    res.end(content);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
});

// ── Docs ──

const DOCS_DIR = join(import.meta.dirname!, '..', 'docs');

route('GET', '/docs', async (_req, res) => {
  // Index page — redirect to quickstart
  res.writeHead(302, { location: '/docs/quickstart' });
  res.end();
});

route('GET', '/docs/:page', async (_req, res, match) => {
  const page = match.pathname.groups['page'] ?? '';
  if (page.includes('..') || !/^[a-z0-9-]+$/.test(page)) {
    res.writeHead(400); res.end('Bad request'); return;
  }
  const mdPath = join(DOCS_DIR, `${page}.md`);
  if (!existsSync(mdPath)) {
    res.writeHead(404); res.end('Page not found'); return;
  }
  const md = readFileSync(mdPath, 'utf-8');
  const bodyHtml = renderMarkdown(md);
  const docPage = DOC_PAGES.find(p => p.slug === page);
  const title = docPage?.title ?? page;
  const html = wrapInHtml(title, bodyHtml, page);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache, no-store, must-revalidate',
  });
  res.end(html);
});

// ── Usage report (OO Phase 0/1/2) ──
//
// Token-usage aggregation surfaced at /usage (HTML) + /api/usage (JSON).
// Reads Claude Code session JSONLs from the bind-mounted directory, computes
// per-agent / per-day token totals + dollar cost via per-model pricing, and
// renders a markdown report wrapped in the same HTML chrome as /docs/* pages.
// Cached in-memory with a 5-minute refresh window.

const usageAggregator = new UsageAggregator();

route('GET', '/api/usage', async (_req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, _req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const agg = await usageAggregator.aggregate();
    return json(res, 200, agg);
  } catch (e) {
    return json(res, 500, { error: (e as Error).message });
  }
});

route('GET', '/usage', async (_req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, _req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const agg = await usageAggregator.aggregate();
    const md = renderUsageMarkdown(agg);
    const bodyHtml = renderMarkdown(md);
    const html = wrapInHtml('Usage', bodyHtml, 'usage');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache, no-store, must-revalidate',
    });
    res.end(html);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`Usage report failed: ${(e as Error).message}`);
  }
});

// LiteLLM spend telemetry (Phase 1 of /pages/brain-litellm-pilot). Two routes:
//   - /api/llm-spend (JSON) — per-agent spend totals + cost-table staleness
//   - /llm-spend (HTML)     — sortable table view rendered for the dashboard
// Both query the litellm-proxy /spend/keys endpoint using LITELLM_MASTER_KEY.
// 60-second in-process cache prevents thrashing the proxy DB.

type LlmSpendKeyRow = {
  api_key: string;
  key_alias: string | null;
  spend: number;
  metadata?: { agent?: string; provisioned_by?: string } | null;
  created_at?: string;
  last_used_at?: string | null;
};

type LlmSpendSnapshot = {
  generatedAt: string;
  proxyImage: string;
  costTableSnapshotDate: string | null;
  costTableAgeDays: number | null;
  totalSpend: number;
  byAgent: Array<{ agent: string; keyAlias: string; spend: number; lastUsedAt: string | null }>;
};

let _llmSpendCache: { at: number; data: LlmSpendSnapshot } | null = null;
const LLM_SPEND_CACHE_MS = 60_000;

async function fetchLlmSpend(): Promise<LlmSpendSnapshot> {
  const cached = _llmSpendCache;
  if (cached && Date.now() - cached.at < LLM_SPEND_CACHE_MS) return cached.data;

  const proxyUrl = process.env['LITELLM_PROXY_URL'] ?? 'http://litellm-proxy:8080';
  const masterKey = process.env['LITELLM_MASTER_KEY'] ?? '';
  if (!masterKey) {
    throw new Error('LITELLM_MASTER_KEY not set; cannot query litellm-proxy /spend/keys');
  }

  // Use Node fetch (Node 24 has it native).
  const resp = await fetch(`${proxyUrl}/spend/keys`, {
    headers: { Authorization: `Bearer ${masterKey}` },
  });
  if (!resp.ok) {
    throw new Error(`litellm /spend/keys returned ${resp.status} ${resp.statusText}`);
  }
  const rows = (await resp.json()) as LlmSpendKeyRow[];

  const byAgent: LlmSpendSnapshot['byAgent'] = rows
    .map((r) => ({
      agent: r.metadata?.agent ?? r.key_alias ?? r.api_key.slice(0, 16),
      keyAlias: r.key_alias ?? r.api_key.slice(0, 16),
      spend: typeof r.spend === 'number' ? r.spend : 0,
      lastUsedAt: r.last_used_at ?? null,
    }))
    .sort((a, b) => b.spend - a.spend);

  const totalSpend = byAgent.reduce((sum, a) => sum + a.spend, 0);

  // Cost-table-staleness signal (R3 mitigation). Image SHA / version is hard-
  // pinned in docker-compose.yml — we surface that string here. The snapshot
  // date is best-effort: parsed from the LITELLM_IMAGE_SNAPSHOT_DATE env if the
  // operator has set it (recommended on each image bump); otherwise null.
  const proxyImage = process.env['LITELLM_IMAGE_TAG'] ?? 'ghcr.io/berriai/litellm:v1.89.1-stable';
  const snapshotDate = process.env['LITELLM_IMAGE_SNAPSHOT_DATE'] ?? null;
  const ageDays = snapshotDate
    ? Math.floor((Date.now() - new Date(snapshotDate).getTime()) / 86_400_000)
    : null;

  const data: LlmSpendSnapshot = {
    generatedAt: new Date().toISOString(),
    proxyImage,
    costTableSnapshotDate: snapshotDate,
    costTableAgeDays: ageDays,
    totalSpend,
    byAgent,
  };
  _llmSpendCache = { at: Date.now(), data };
  return data;
}

function renderLlmSpendMarkdown(s: LlmSpendSnapshot): string {
  const lines: string[] = [];
  lines.push('# LiteLLM spend — per-agent attribution');
  lines.push('');
  lines.push(`_Generated ${s.generatedAt}._`);
  lines.push('');
  lines.push('## Proxy + cost-table');
  lines.push('');
  lines.push(`- **Image**: \`${s.proxyImage}\``);
  if (s.costTableSnapshotDate) {
    const badge = (s.costTableAgeDays ?? 0) > 60 ? ' ⚠️ STALE — bump image' : '';
    lines.push(`- **Cost-table snapshot**: ${s.costTableSnapshotDate} (${s.costTableAgeDays} days old)${badge}`);
  } else {
    lines.push(`- **Cost-table snapshot**: unknown — set \`LITELLM_IMAGE_SNAPSHOT_DATE\` in env on next image bump`);
  }
  lines.push('');
  lines.push(`## Total spend: $${s.totalSpend.toFixed(4)}`);
  lines.push('');
  lines.push('## By agent');
  lines.push('');
  if (s.byAgent.length === 0) {
    lines.push('_No spend recorded yet — proxy is up but no calls have routed through it._');
  } else {
    lines.push('| Agent | Spend | Last used | Virtual key |');
    lines.push('|---|--:|---|---|');
    for (const a of s.byAgent) {
      const lastUsed = a.lastUsedAt ?? '_never_';
      lines.push(`| **${a.agent}** | $${a.spend.toFixed(4)} | ${lastUsed} | \`${a.keyAlias}\` |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

route('GET', '/api/llm-spend', async (req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const data = await fetchLlmSpend();
    return json(res, 200, data);
  } catch (e) {
    return json(res, 500, { error: (e as Error).message });
  }
});

route('GET', '/llm-spend', async (req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const data = await fetchLlmSpend();
    const md = renderLlmSpendMarkdown(data);
    const bodyHtml = renderMarkdown(md);
    const html = wrapInHtml('LiteLLM Spend', bodyHtml, 'llm-spend');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache, no-store, must-revalidate',
    });
    res.end(html);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`LiteLLM spend report failed: ${(e as Error).message}`);
  }
});

// PP-0 drone-offload audit surfaced at /audit (HTML) + /api/drone-audit (JSON).
// Scans the LL-0 session FTS5 index for repetitive cheap-task patterns and
// estimates the dollar savings of routing them to a Haiku-running drone
// persona. Cached in-memory with a 5-minute refresh window.

const droneAuditAggregator = new DroneAuditAggregator();

route('GET', '/api/drone-audit', async (_req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, _req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const report = await droneAuditAggregator.audit();
    return json(res, 200, report);
  } catch (e) {
    return json(res, 500, { error: (e as Error).message });
  }
});

route('GET', '/audit', async (_req, res, _m, ctx) => {
  if (!authorize(ctx.orchestratorSecret, _req)) return json(res, 401, { error: 'Unauthorized' });
  try {
    const report = await droneAuditAggregator.audit();
    const md = renderAuditMarkdown(report);
    const bodyHtml = renderMarkdown(md);
    const html = wrapInHtml('Drone audit', bodyHtml, 'audit');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache, no-store, must-revalidate',
    });
    res.end(html);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`Drone audit failed: ${(e as Error).message}`);
  }
});

// ── Agent CRUD ──

route('GET', '/api/agents', async (_req, res, _match, ctx) => {
  const agents = ctx.db.listAgents();
  json(res, 200, agents);
});

route('GET', '/api/agents/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const agent = ctx.db.getAgent(name);
  if (!agent) return json(res, 404, { error: 'Agent not found' });
  json(res, 200, agent);
});

route('POST', '/api/agents', async (req, res, _match, ctx) => {
  const body = await readJson<{
    name?: string;
    cwd?: string;
    engine?: string;
    model?: string;
    thinking?: string;
    permissions?: string;
    proxyId?: string;
    group?: string;
  }>(req);
  if (!body.name || !body.cwd) {
    return json(res, 400, { error: 'name, cwd required' });
  }

  const nameError = validateAgentName(body.name);
  if (nameError) return json(res, 400, { error: nameError });

  const resolvedEngine = body.engine;
  if (!resolvedEngine) {
    return json(res, 400, { error: 'engine is required' });
  }

  const VALID_ENGINES = new Set(['claude', 'codex', 'opencode']);
  if (!VALID_ENGINES.has(resolvedEngine)) {
    return json(res, 400, { error: 'engine must be claude, codex, or opencode' });
  }

  const existing = ctx.db.getAgent(body.name);
  if (existing) return json(res, 409, { error: 'Agent already exists' });

  const agent = ctx.db.createAgent({
    name: body.name,
    engine: resolvedEngine as EngineType,
    model: body.model,
    thinking: body.thinking,
    cwd: body.cwd,
    persona: body.name,
    permissions: body.permissions,
    proxyId: body.proxyId,
    agentGroup: body.group,
  });

  // Write persona file so agent config persists across restarts
  try {
    const fmLines: string[] = [];
    if (body.engine) fmLines.push(`engine: ${body.engine}`);
    if (body.model) fmLines.push(`model: ${body.model}`);
    if (body.thinking) fmLines.push(`thinking: ${body.thinking}`);
    fmLines.push(`cwd: ${body.cwd}`);
    if (body.permissions) fmLines.push(`permissions: ${body.permissions}`);
    if (body.group) fmLines.push(`group: ${body.group}`);
    const content = `---\n${fmLines.join('\n')}\n---\n`;
    const dir = getPersonasDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${body.name}.md`), content, 'utf-8');
  } catch (err) {
    // Non-fatal — agent is created in DB even if persona file write fails
    console.warn(`[routes] Failed to write persona file for ${body.name}: ${(err as Error).message}`);
  }

  ctx.db.logEvent(agent.name, 'created');
  broadcastAgentUpdate(ctx, agent.name);
  json(res, 201, agent);
});

route('DELETE', '/api/agents/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const agent = ctx.db.getAgent(name);
  if (!agent) return json(res, 404, { error: 'Agent not found' });

  // Clean up config profile for engines that use it (e.g. Codex)
  if (agent.proxyId) {
    const adapter = getAdapter(agent.engine);
    if (adapter.usesConfigProfile) {
      await ctx.proxyDispatch(agent.proxyId, {
        action: 'remove_codex_profile',
        profileName: name,
      }).catch((err) => { console.warn('[cleanup] Config profile removal failed:', (err as Error).message); });
    }
  }

  // Delete persona file so persona sync doesn't resurrect the agent
  const personaFilename = agent.persona ?? name;
  const personaPath = join(getPersonasDir(), `${personaFilename}.md`);
  try { unlinkSync(personaPath); } catch { /* file may not exist */ }

  ctx.db.deleteAgent(name);
  ctx.db.logEvent(name, 'destroyed');
  ctx.wss.broadcast(JSON.stringify({ type: 'agent_destroyed', name }));
  json(res, 200, { ok: true });
});

// ── Agent Messaging ──

route('POST', '/api/agents/send', async (req, res, _match, ctx) => {
  const body = await readJson<{
    from?: string;
    to?: string;
    message?: string;
    topic?: string;
    replyReminder?: number | boolean;
  }>(req);
  if (!body.from || !body.to || !body.message || !body.topic) {
    return json(res, 400, { error: 'from, to, message, topic required' });
  }

  const target = ctx.db.getAgent(body.to);
  if (!target) return json(res, 404, { error: `Target agent "${body.to}" not found` });
  if (target.state === 'void') {
    return json(res, 400, { error: `Target agent "${body.to}" is in void state (not spawned). Spawn it first with: collab spawn ${body.to}` });
  }

  const messageId = generateMessageId();
  const sanitized = sanitizeMessage(body.message);
  const topicStr = body.topic;

  // Format envelope with topic
  const envelope = buildReplyEnvelope(body.from, topicStr, sanitized);

  // Enqueue for async delivery
  const pending = ctx.db.enqueueMessage({
    sourceAgent: body.from,
    targetAgent: body.to,
    envelope,
  });

  // Store in dashboard_messages for sender thread (from_agent direction — agent sent it)
  const senderMsg = ctx.db.addDashboardMessage(body.from, 'from_agent', sanitized, {
    topic: topicStr,
    sourceAgent: body.from,
    targetAgent: body.to,
  });
  ctx.db.linkDashboardMessageToQueue(senderMsg.id, pending.id);

  // Store in dashboard_messages for receiver thread (to_agent direction — message going to agent)
  const receiverMsg = ctx.db.addDashboardMessage(body.to, 'to_agent', sanitized, {
    topic: topicStr,
    sourceAgent: body.from,
    targetAgent: body.to,
  });
  ctx.db.linkDashboardMessageToQueue(receiverMsg.id, pending.id);

  // Log routing events
  ctx.db.logEvent(body.from, 'message_queued', messageId, { to: body.to, queueId: pending.id });
  ctx.db.logEvent(body.to, 'message_queued', messageId, { from: body.from, queueId: pending.id });

  // Broadcast both messages + queue update to dashboard
  const linkedSenderMsg = { ...senderMsg, queueId: pending.id, deliveryStatus: 'pending' };
  const linkedReceiverMsg = { ...receiverMsg, queueId: pending.id, deliveryStatus: 'pending' };
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg: linkedSenderMsg }));
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg: linkedReceiverMsg }));
  ctx.wss.broadcast(JSON.stringify({ type: 'queue_update', message: pending }));

  // Auto-create reply reminder if requested
  if (body.replyReminder) {
    const cadence = typeof body.replyReminder === 'number' ? body.replyReminder : 30;
    const prompt = `[reply-reminder] topic: ${topicStr} | from: ${body.from} | "${sanitized}" — Please respond if you haven't already.`;
    ctx.db.createReminder({ agentName: body.to, createdBy: body.from, prompt, cadenceMinutes: Math.max(cadence, 5) });
  }

  // Event-driven delivery — attempt immediately, don't block response
  ctx.messageDispatcher.tryDeliver(body.to).catch((err) => {
    console.error(`[routes] Immediate delivery failed for ${body.to}:`, (err as Error).message);
  });

  json(res, 202, { ok: true, messageId, queueId: pending.id, status: 'pending' });
});

// ── Dashboard Messages ──

route('POST', '/api/dashboard/send', async (req, res, _match, ctx) => {
  const body = await readJson<{
    agent?: string;
    message?: string;
    topic?: string;
    replyReminder?: number | boolean;
  }>(req);
  if (!body.agent || !body.message || !body.topic) {
    return json(res, 400, { error: 'agent, message, topic required' });
  }

  const agent = ctx.db.getAgent(body.agent);
  if (!agent) return json(res, 404, { error: `Agent "${body.agent}" not found` });

  const sanitized = sanitizeMessage(body.message);
  const topicStr = body.topic;
  const fileIds = Array.isArray(body.fileIds) ? body.fileIds.filter((id: unknown) => typeof id === 'string') : undefined;

  // Auto-clear Telegram routes if the operator is signalling they're at
  // the dashboard now (or otherwise telling agents to stop notifying).
  // Pairs with _default.md §12 — silent compliance gets replaced by
  // immediate state cleanup.
  maybeAutoClearOnCommPref(sanitized, 'dashboard send');

  const envelope = buildReplyEnvelope('dashboard', topicStr, sanitized);
  const { msg, pending } = enqueueAndDeliver(ctx, {
    agentName: body.agent,
    displayMessage: sanitized,
    envelope,
    topic: topicStr,
    sourceAgent: 'dashboard',
    targetAgent: body.agent,
    queueSourceAgent: null,
    fileIds,
  });

  // Auto-create reply reminder if requested
  if (body.replyReminder) {
    const cadence = typeof body.replyReminder === 'number' ? body.replyReminder : 30;
    const prompt = `[reply-reminder] topic: ${topicStr} | from: dashboard | "${sanitized}" — Please respond if you haven't already.`;
    ctx.db.createReminder({ agentName: body.agent, createdBy: 'dashboard', prompt, cadenceMinutes: Math.max(cadence, 5) });
  }

  json(res, 202, { ok: true, msg, queueId: pending.id, status: 'pending' });
});

route('POST', '/api/dashboard/upload', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const agentName = url.searchParams.get('agent');
  const filename = url.searchParams.get('filename');
  const userMessage = url.searchParams.get('message');

  if (!agentName || !filename) {
    return json(res, 400, { error: 'agent and filename query params required' });
  }

  // Defense-in-depth filename validation (proxy also validates)
  if (!filename || filename.includes('/') || filename.includes('\\') ||
      filename === '.' || filename === '..' ||
      filename.includes('\0') || filename.length > 255 ||
      /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\..+)?$/i.test(filename)) {
    return json(res, 400, { error: 'Invalid filename' });
  }

  const agent = ctx.db.getAgent(agentName);
  if (!agent) return json(res, 404, { error: 'Agent not found' });
  if (!agent.proxyId) return json(res, 400, { error: 'Agent has no proxy' });

  const proxy = ctx.db.getProxy(agent.proxyId);
  if (!proxy) return json(res, 500, { error: 'Proxy not found' });

  // Stream file to proxy's /upload endpoint — no buffering
  const proxyUrl = new URL('/upload', `http://${proxy.host}`);
  proxyUrl.searchParams.set('cwd', agent.cwd);
  proxyUrl.searchParams.set('filename', filename);

  type UploadProxyResult = { ok: boolean; data?: { path?: string; size?: number }; error?: string };
  const proxyResult = await new Promise<UploadProxyResult>((resolve) => {
    let settled = false;
    const settle = (result: UploadProxyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const proxyReq = httpRequest(proxyUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-proxy-token': proxy.token,
        ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
      },
    }, (proxyRes) => {
      let body = '';
      proxyRes.on('data', (chunk: Buffer) => { body += chunk; });
      proxyRes.on('error', (err: Error) => settle({ ok: false, error: err.message }));
      proxyRes.on('end', () => {
        try { settle(JSON.parse(body)); }
        catch { settle({ ok: false, error: 'Invalid proxy response' }); }
      });
    });

    proxyReq.on('error', (err: Error) => {
      if (!settled) req.destroy();
      settle({ ok: false, error: err.message });
    });

    // Stream with backpressure via pipeline — handles flow control and cleanup
    pipeline(req, proxyReq).catch((err) => {
      settle({ ok: false, error: (err as Error).message });
    });
  });

  if (!proxyResult.ok) {
    return json(res, 500, { error: proxyResult.error ?? 'File write failed' });
  }

  const writtenPath = proxyResult.data?.path ?? `${agent.cwd}/${filename}`;
  const fileSize = proxyResult.data?.size ?? 0;

  // Enqueue agent notification through existing pipeline
  const uploadNotice = `I uploaded ${writtenPath}`;
  const agentMessage = userMessage ? `${userMessage}\n\n${uploadNotice}` : uploadNotice;
  const envelope = buildReplyEnvelope('dashboard', 'file-upload', sanitizeMessage(agentMessage));
  const displayMessage = userMessage
    ? `${userMessage}\n\nUploaded ${filename} (${formatBytes(fileSize)})`
    : `Uploaded ${filename} (${formatBytes(fileSize)})`;

  const { msg, pending } = enqueueAndDeliver(ctx, {
    agentName,
    displayMessage,
    envelope,
    topic: 'file-upload',
    sourceAgent: 'dashboard',
    targetAgent: agentName,
    queueSourceAgent: null,
    broadcastLinked: false,
  });

  json(res, 202, { ok: true, msg, queueId: pending.id, path: writtenPath, size: fileSize });
});

route('POST', '/api/dashboard/reply', async (req, res, _match, ctx) => {
  const body = await readJson<{
    agent?: string;
    message?: string;
    topic?: string;
  }>(req);
  if (!body.agent || !body.message || !body.topic) {
    return json(res, 400, { error: 'agent, message, topic required' });
  }

  const sanitized = sanitizeMessage(body.message);
  const msg = ctx.db.addDashboardMessage(body.agent, 'from_agent', sanitized, { topic: body.topic, sourceAgent: body.agent });

  // Broadcast to dashboard WebSocket
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg }));

  // Auto-forward to Telegram when the operator is on remote (i.e. an inbound
  // Telegram message has been delivered to this agent within the TTL window).
  // Without this, the agent's reply lands on the dashboard only, and an
  // operator on Telegram sees nothing back. Fire-and-forget — failures are
  // logged but don't fail the reply. See telegram-routing.ts for design.
  const route = getActiveTelegramRoute(body.agent);
  if (route) {
    const dest = ctx.db.getDestination(route.destName);
    if (dest && dest.enabled && dest.type === 'telegram') {
      const botToken = dest.config['botToken'] as string;
      const text = `[${body.agent}] ${sanitized}`;
      ctx.telegramDispatcher.send(botToken, route.chatId, text).then((ok) => {
        if (ok) {
          console.log(`[telegram-routing] Auto-forwarded ${body.agent} reply to chat ${route.chatId} (dest=${route.destName})`);
        }
      }).catch((err) => {
        console.error(`[telegram-routing] Auto-forward failed for ${body.agent}:`, (err as Error).message);
      });
    }
  }

  json(res, 200, { ok: true, msg });
});

route('GET', '/api/dashboard/threads', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const agent = url.searchParams.get('agent') ?? undefined;
  const limit = parseThreadsLimit(url.searchParams.get('limit'));
  if (limit === null) return json(res, 400, { error: 'limit must be a whole number' });
  const threads = ctx.db.getDashboardThreads(agent, limit);
  json(res, 200, threads);
});

route('GET', '/api/dashboard/messages/search', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const q = url.searchParams.get('q')?.trim();
  if (!q) return json(res, 400, { error: 'q (search query) required' });
  const agent = url.searchParams.get('agent') || undefined;
  const results = ctx.db.searchMessages(q, agent);
  json(res, 200, results);
});

route('GET', '/api/manifest', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const hours = parseManifestHours(url.searchParams.get('hours'));
  if (hours === null) return json(res, 400, { error: 'hours must be a whole number' });
  json(res, 200, ctx.db.getManifest(hours));
});

route('PUT', '/api/dashboard/read-cursor', async (req, res, _match, ctx) => {
  const body = await readJson<{ agent?: string }>(req);
  if (!body.agent || typeof body.agent !== 'string') {
    return json(res, 400, { error: 'agent (string) required' });
  }
  ctx.db.updateReadCursor(body.agent);
  json(res, 200, { ok: true });
});

route('POST', '/api/dashboard/messages/:id/withdraw', async (_req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid message ID' });

  const msg = ctx.db.getDashboardMessageById(id);
  if (!msg) return json(res, 404, { error: 'Message not found' });
  if (msg.direction !== 'to_agent') return json(res, 400, { error: 'Can only withdraw outgoing messages' });
  if (msg.withdrawn) return json(res, 400, { error: 'Message already withdrawn' });

  // Cancel pending delivery if not yet delivered
  if (msg.queueId) {
    ctx.db.cancelPendingMessage(msg.queueId);
  }

  // Mark the original message as withdrawn
  ctx.db.withdrawMessage(id);

  // Broadcast withdrawal of the original message before sending the notice
  const updatedOriginal = ctx.db.getDashboardMessageById(id)!;
  ctx.wss.broadcast(JSON.stringify({ type: 'message_withdrawn', msg: updatedOriginal }));

  // Send a follow-up withdrawal notice to the agent
  const withdrawalText = `[system] the user withdrew this message: "${msg.message}"`;
  const envelope = buildReplyEnvelope('dashboard', msg.topic ?? 'system', sanitizeMessage(withdrawalText));
  const { linkedMsg: linkedWithdrawMsg } = enqueueAndDeliver(ctx, {
    agentName: msg.agent,
    displayMessage: withdrawalText,
    envelope,
    topic: msg.topic ?? 'system',
    sourceAgent: 'dashboard',
    targetAgent: msg.agent,
    queueSourceAgent: null,
  });

  json(res, 200, { ok: true, withdrawnMsg: updatedOriginal, noticeMsg: linkedWithdrawMsg });
});

// ── Proxy Registration ──

route('POST', '/api/proxy/register', async (req, res, _match, ctx) => {
  const body = await readJson<{
    proxyId?: string;
    token?: string;
    host?: string;
    version?: string;
  }>(req);
  if (!body.proxyId || !body.token || !body.host) {
    return json(res, 400, { error: 'proxyId, token, host required' });
  }

  const proxyVersion = typeof body.version === 'string' ? body.version : undefined;
  const proxy = ctx.db.registerProxy(body.proxyId, body.token, body.host, proxyVersion);
  markProxyAlive(body.proxyId);

  // Compute version match and enrich the response
  const orchestratorVersion = getVersion();
  const versionMatch = !!proxyVersion && versionsMatch(proxyVersion, orchestratorVersion);
  const enriched: ProxyRegistration = { ...proxy, versionMatch };

  if (proxyVersion && !versionMatch) {
    console.warn(`[proxy-register] Version mismatch: proxy "${body.proxyId}" is ${proxyVersion}, orchestrator is ${orchestratorVersion}`);
  }

  broadcastProxyUpdate(ctx);
  json(res, 200, { ...enriched, orchestratorVersion });

  // Self-heal: recover failed agents on this proxy whose tmux sessions survived
  recoverFailedAgents(ctx, body.proxyId).catch((err) => {
    console.error(`[proxy-register] Recovery failed for ${body.proxyId}:`, err);
  });
});

route('POST', '/api/proxy/heartbeat', async (req, res, _match, ctx) => {
  const body = await readJson<{ proxyId?: string }>(req);
  if (!body.proxyId) return json(res, 400, { error: 'proxyId required' });

  const updated = ctx.db.updateProxyHeartbeat(body.proxyId);
  if (!updated) return json(res, 404, { error: 'Proxy not registered' });
  markProxyAlive(body.proxyId);

  json(res, 200, { ok: true });
});

route('DELETE', '/api/proxy/:proxyId', async (_req, res, match, ctx) => {
  const proxyId = match.pathname.groups['proxyId']!;
  const removed = ctx.db.removeProxy(proxyId);
  if (!removed) return json(res, 404, { error: 'Proxy not found' });
  broadcastProxyUpdate(ctx);
  json(res, 200, { ok: true });
});

route('GET', '/api/proxies', async (_req, res, _match, ctx) => {
  const proxies = enrichProxiesWithVersionMatch(ctx.db.listProxies());
  json(res, 200, proxies);
});

// ── Events ──

route('GET', '/api/events/:agentName', async (req, res, match, ctx) => {
  const agentName = match.pathname.groups['agentName']!;
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const rawLimit = parseInt(url.searchParams.get('limit') ?? '50', 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 10000) : 50;
  const events = ctx.db.getEvents(agentName, limit);
  json(res, 200, events);
});

// ── Message Queue ──

route('GET', '/api/queue', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const agent = url.searchParams.get('agent') ?? undefined;
  const status = url.searchParams.get('status') ?? undefined;
  const limit = parseInt(url.searchParams.get('limit') ?? '', 10) || undefined;
  const messages = ctx.db.listPendingMessages(agent, status, limit);
  json(res, 200, messages);
});

// One message in full. The list above is for scanning; this is for checking what a cited message
// actually said, so a relayed instruction can be verified against the sender's own words.
route('GET', '/api/queue/:id', async (_req, res, match, ctx) => {
  const raw = match.pathname.groups['id']!;
  if (!/^\d+$/.test(raw)) return json(res, 400, { error: 'id must be a number' });
  const message = ctx.db.getPendingMessageById(Number(raw));
  if (!message) return json(res, 404, { error: 'Message not found' });
  json(res, 200, message);
});

// ── Agent Files ──

route('GET', '/api/agents/:name/files', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const agent = ctx.db.getAgent(name);
  if (!agent) return json(res, 404, { error: 'Agent not found' });
  if (!agent.cwd) return json(res, 400, { error: 'Agent has no working directory' });
  if (!agent.proxyId) return json(res, 400, { error: 'Agent has no proxy' });

  try {
    const result = await ctx.proxyDispatch(agent.proxyId, {
      action: 'exec',
      command: `find . -maxdepth 1 -not -name '.' -printf '%T@\\t%s\\t%y\\t%f\\n' 2>/dev/null | sort -rn | head -100`,
      cwd: agent.cwd,
      timeoutMs: 5000,
    } as any);
    if (!result.ok) return json(res, 500, { error: 'Failed to list files' });

    const files = (result.data as string).split('\n').filter(Boolean).map(line => {
      const [mtime, size, type, ...nameParts] = line.split('\t');
      return {
        name: nameParts.join('\t'),
        size: parseInt(size ?? '0', 10),
        isDir: type === 'd',
        modified: new Date(parseFloat(mtime ?? '0') * 1000).toISOString(),
      };
    });
    json(res, 200, { cwd: agent.cwd, files });
  } catch {
    json(res, 500, { error: 'Failed to list files' });
  }
});

// ── Engine Configs ──

route('GET', '/api/engine-configs', async (_req, res, _match, ctx) => {
  json(res, 200, ctx.db.listEngineConfigs());
});

route('GET', '/api/engine-configs/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const config = ctx.db.getEngineConfig(name);
  if (!config) return json(res, 404, { error: 'Engine config not found' });
  json(res, 200, config);
});

route('POST', '/api/engine-configs', async (req, res, _match, ctx) => {
  const body = await readJson<{ name?: string; engine?: string }>(req);
  if (!body.name || !body.engine) return json(res, 400, { error: 'name and engine required' });
  try {
    ctx.db.createEngineConfig(body as Parameters<typeof ctx.db.createEngineConfig>[0]);
    const config = ctx.db.getEngineConfig(body.name);
    ctx.wss.broadcast(JSON.stringify({ type: 'engine_config_update', config }));
    json(res, 201, config);
  } catch (err) {
    json(res, 409, { error: 'Engine config already exists' });
  }
});

route('PUT', '/api/engine-configs/:name', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson(req);
  const updated = ctx.db.updateEngineConfig(name, body as Parameters<typeof ctx.db.updateEngineConfig>[1]);
  if (!updated) return json(res, 404, { error: 'Engine config not found' });
  const config = ctx.db.getEngineConfig(name);
  ctx.wss.broadcast(JSON.stringify({ type: 'engine_config_update', config }));
  json(res, 200, config);
});

route('DELETE', '/api/engine-configs/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  // Check if any agents use this engine (engine field is the config lookup key)
  const agents = ctx.db.listAgents();
  const refs = agents.filter(a => a.engine === name);
  if (refs.length > 0) {
    return json(res, 409, { error: `Cannot delete: ${refs.length} agent(s) use engine "${name}"` });
  }
  const deleted = ctx.db.deleteEngineConfig(name);
  if (!deleted) return json(res, 404, { error: 'Engine config not found' });
  ctx.wss.broadcast(JSON.stringify({ type: 'engine_config_deleted', name }));
  json(res, 200, { ok: true });
});

route('POST', '/api/engine-configs/reset-defaults', async (_req, res, _match, ctx) => {
  const { DEFAULT_ENGINE_CONFIGS } = await import('./default-engine-configs.ts');
  const results: string[] = [];
  for (const config of DEFAULT_ENGINE_CONFIGS) {
    const existing = ctx.db.getEngineConfig(config.name);
    if (existing) {
      // Delete and recreate to clear stale fields not in the new defaults
      ctx.db.deleteEngineConfig(config.name);
    }
    ctx.db.createEngineConfig(config);
    results.push(existing ? `reset: ${config.name}` : `created: ${config.name}`);
  }
  const configs = ctx.db.listEngineConfigs();
  ctx.wss.broadcast(JSON.stringify({ type: 'init', engineConfigs: configs }));
  json(res, 200, { ok: true, results });
});

// ── Preferences (dashboard prefs, item MM — server-side so they survive
//    localStorage origin partitioning across port/host changes) ──

route('GET', '/api/preferences', async (_req, res, _match, ctx) => {
  json(res, 200, ctx.db.listPreferences());
});

route('PUT', '/api/preferences', async (req, res, _match, ctx) => {
  const body = await readJson<Record<string, unknown>>(req);
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return json(res, 400, { error: 'body must be a JSON object of key→value pairs' });
  }
  ctx.db.setPreferences(body);
  json(res, 200, ctx.db.listPreferences());
});

route('DELETE', '/api/preferences/:key', async (_req, res, match, ctx) => {
  const key = match.pathname.groups['key']!;
  const deleted = ctx.db.deletePreference(key);
  if (!deleted) return json(res, 404, { error: 'Preference not found' });
  json(res, 200, { ok: true });
});

// ── Pages (static hosting) ──

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/;
const MAX_PAGE_BYTES = 50 * 1024 * 1024; // 50 MB

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'application/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.xml': 'application/xml',
  '.md': 'text/markdown',
};

function pageMime(filePath: string): string {
  const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** Wrap rendered markdown in a minimal, readable HTML page (no docs nav). */
function wrapMarkdownPage(title: string, bodyHtml: string, baseHref?: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // <base href> makes relative links in markdown (e.g. `[X](X.md)` references
  // to sibling files inside a bundle) resolve against the bundle's URL
  // rather than the browser's current URL. Without this, opening
  // `/pages/<slug>` and clicking `[X](X.md)` resolves to `/pages/X.md` — a 404
  // — because the browser drops the last URL segment when resolving the
  // relative href. Only injected when the caller supplies a baseHref;
  // generated index pages (which have no relative links) skip it.
  const baseTag = baseHref ? `\n  <base href="${esc(baseHref)}">` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${baseTag}
  <title>${esc(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { max-width: 820px; margin: 2rem auto; padding: 0 1.25rem;
           font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
           color: #1f2328; background: #fff; }
    @media (prefers-color-scheme: dark) {
      body { color: #e6edf3; background: #0d1117; }
      a { color: #58a6ff; }
      code, pre { background: #161b22 !important; }
      table th, table td { border-color: #30363d !important; }
      hr { border-color: #30363d !important; }
    }
    h1, h2, h3, h4, h5, h6 { margin: 1.5em 0 0.5em; line-height: 1.25; }
    h1 { font-size: 2em; border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
    h2 { font-size: 1.5em; border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
    p, ul, ol, table, pre { margin: 0.8em 0; }
    a { color: #0969da; }
    code { background: #f6f8fa; padding: 0.2em 0.4em; border-radius: 3px; font-size: 85%;
           font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; }
    pre { background: #f6f8fa; padding: 1em; border-radius: 6px; overflow-x: auto; }
    pre code { background: transparent; padding: 0; font-size: 100%; }
    table { border-collapse: collapse; }
    table th, table td { border: 1px solid #d0d7de; padding: 6px 12px; }
    table th { background: #f6f8fa; font-weight: 600; }
    blockquote { border-left: 4px solid #d0d7de; margin: 1em 0; padding: 0 1em; color: #656d76; }
    hr { border: none; border-top: 1px solid #d0d7de; margin: 2em 0; }
    img { max-width: 100%; }
  </style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

/** Render a .md file as a full HTML page using the existing renderMarkdown utility. */
function serveMarkdownAsHtml(res: ServerResponse, filePath: string, title: string, baseHref?: string, extraHtml = ''): void {
  const md = readFileSync(filePath, 'utf-8');
  const bodyHtml = renderMarkdown(md) + extraHtml;
  const html = wrapMarkdownPage(title, bodyHtml, baseHref);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

/**
 * Render a bundle directory as a list of links.
 *
 * Subdirectories get a trailing slash so they list in turn — nested bundle
 * content is otherwise unreachable by browsing, even though the file route
 * serves it correctly by direct URL.
 */
function bundleListingHtml(slug: string, relDir: string, absDir: string, exclude: ReadonlySet<string> = new Set()): string {
  const prefix = relDir ? `${relDir.replace(/\/$/, '')}/` : '';
  const entries = readdirSync(absDir, { withFileTypes: true })
    .filter(e => !e.name.startsWith('.') && !exclude.has(e.name))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const items = entries.map(e => {
    const href = `/pages/${slug}/${prefix}${e.name}${e.isDirectory() ? '/' : ''}`;
    const label = e.isDirectory() ? `${e.name}/` : e.name;
    return `<li><a href="${href}">${label}</a></li>`;
  }).join('');
  return `<ul>${items}</ul>`;
}

/** Recursively count files and total bytes in a directory. */
function dirStats(dir: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0, totalBytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirStats(p);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
    } else {
      fileCount++;
      totalBytes += statSync(p).size;
    }
  }
  return { fileCount, totalBytes };
}

// Publish a page: POST /api/pages?slug=<slug>&agent=<agent>&title=<title>
// Body: tar stream (extracted to pages/<slug>/) OR single file with &filename=<name>
route('POST', '/api/pages', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const slug = url.searchParams.get('slug');
  const agent = url.searchParams.get('agent') ?? null;
  const title = url.searchParams.get('title') ?? null;

  if (!slug || !SLUG_RE.test(slug)) return json(res, 400, { error: 'Invalid slug (kebab-case, 2-64 chars)' });

  const pageDir = join(ctx.pagesDir, slug);
  const filename = url.searchParams.get('filename');

  // Collect body
  const chunks: Buffer[] = [];
  let totalSize = 0;
  for await (const chunk of req) {
    totalSize += (chunk as Buffer).length;
    if (totalSize > MAX_PAGE_BYTES) return json(res, 413, { error: `Page exceeds ${MAX_PAGE_BYTES / 1024 / 1024}MB limit` });
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);

  if (filename) {
    // Single file upload
    if (isJunkFile(basename(filename))) return json(res, 400, { error: 'Refusing to store macOS sidecar file' });
    mkdirSync(pageDir, { recursive: true });
    writeFileSync(join(pageDir, filename), body);
  } else {
    // Tar stream — extract using node:child_process
    mkdirSync(pageDir, { recursive: true });
    const { execSync } = await import('node:child_process');
    try {
      execSync('tar xf -', { input: body, cwd: pageDir, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return json(res, 400, { error: 'Failed to extract tar: ' + (err as Error).message });
    }
    // Prune after extraction rather than passing --exclude to tar: the flag's
    // pattern semantics vary between GNU/BSD/busybox tar, and the container's
    // implementation is not guaranteed. Post-extract pruning is deterministic.
    pruneJunkFiles(pageDir);
  }

  const stats = dirStats(pageDir);
  const page = ctx.db.createPage({ slug, title, agent: agent ?? undefined, fileCount: stats.fileCount, totalBytes: stats.totalBytes });
  ctx.wss.broadcast(JSON.stringify({ type: 'pages_update', pages: ctx.db.listPages() }));
  json(res, 201, page);
});

route('GET', '/api/pages', async (req, res, _match, ctx) => {
  // Optional ?archived=true to list archived pages instead of active ones.
  // Default (no param or archived=false) returns active pages — preserves the
  // existing contract for callers that don't know about the archived flag.
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const archived = url.searchParams.get('archived') === 'true';
  json(res, 200, ctx.db.listPages({ archived }));
});

/**
 * Archive or unarchive a published page.
 *
 * The page's files stay on disk under pagesDir/<slug>/ — only the DB flag
 * changes. Archived pages are hidden from the default GET /api/pages listing
 * but remain reachable via GET /pages/<slug> (callers with the direct URL
 * can still view).
 *
 * Body: { archived?: boolean }   — defaults to true (archive) if omitted.
 *
 * Returns: { ok: true, slug, archived } on success, 404 if the slug is unknown.
 */
route('POST', '/api/pages/:slug/archive', async (req, res, match, ctx) => {
  const slug = match.pathname.groups['slug']!;
  const body = await readJson<{ archived?: boolean }>(req);
  const archived = body.archived === undefined ? true : !!body.archived;

  const existing = ctx.db.getPage(slug);
  if (!existing) return json(res, 404, { error: 'Page not found' });

  const updated = ctx.db.setPageArchived(slug, archived);
  if (!updated) return json(res, 404, { error: 'Page not found' });

  // Broadcast the active pages list so dashboards refresh.
  ctx.wss.broadcast(JSON.stringify({ type: 'pages_update', pages: ctx.db.listPages() }));
  json(res, 200, { ok: true, slug, archived });
});

route('DELETE', '/api/pages/:slug', async (_req, res, match, ctx) => {
  const slug = match.pathname.groups['slug']!;
  const pageDir = join(ctx.pagesDir, slug);
  if (existsSync(pageDir)) rmSync(pageDir, { recursive: true });
  const deleted = ctx.db.deletePage(slug);
  if (!deleted) return json(res, 404, { error: 'Page not found' });
  ctx.wss.broadcast(JSON.stringify({ type: 'pages_update', pages: ctx.db.listPages() }));
  json(res, 200, { ok: true });
});

// Public page serving (no auth)
route('GET', '/pages/:slug', async (_req, res, match, ctx) => {
  const slug = match.pathname.groups['slug']!;
  const pageDir = join(ctx.pagesDir, slug);
  const indexHtmlPath = join(pageDir, 'index.html');
  const indexMdPath = join(pageDir, 'index.md');

  // Prefer index.html (backward-compatible with existing pages).
  if (existsSync(indexHtmlPath)) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(readFileSync(indexHtmlPath));
    return;
  }
  // Fall back to index.md, rendered as HTML.
  // baseHref is the trailing-slash form of the bundle URL so relative
  // links in markdown (e.g. `[X](X.md)` references to sibling files in
  // the same bundle) resolve correctly when the user is browsing
  // `/pages/<slug>` without a trailing slash.
  if (existsSync(indexMdPath)) {
    // A bundle routinely carries supplementary files alongside index.md. Serving
    // index.md alone left them published, reachable by direct URL, and entirely
    // undiscoverable — 41 of 551 bundles were in that state when this was found.
    // Listing them costs one line of nav and makes the bundle browsable.
    const siblings = readdirSync(pageDir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.') && e.name !== 'index.md');
    const nav = siblings.length === 0
      ? ''
      : `<hr><p><strong>Also in this bundle</strong></p>${bundleListingHtml(slug, '', pageDir, new Set(['index.md']))}`;
    serveMarkdownAsHtml(res, indexMdPath, slug, `/pages/${slug}/`, nav);
    return;
  }
  // No index — list files (or single-file fallback).
  if (!existsSync(pageDir)) return json(res, 404, { error: 'Page not found' });
  // Hide macOS resource-fork sidecar files (._*) and hidden dotfiles. This must
  // happen BEFORE the single-file check: a bundle whose only entry is `._foo.md`
  // would otherwise take the single-file branch and render an AppleDouble binary.
  const visibleFiles = readdirSync(pageDir).filter(f => !f.startsWith('.'));
  if (visibleFiles.length === 1) {
    const filePath = join(pageDir, visibleFiles[0]!);
    if (filePath.toLowerCase().endsWith('.md')) {
      serveMarkdownAsHtml(res, filePath, `${slug}/${visibleFiles[0]}`, `/pages/${slug}/`);
      return;
    }
    res.writeHead(200, { 'Content-Type': pageMime(filePath) });
    res.end(readFileSync(filePath));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!DOCTYPE html><html><head><title>${slug}</title></head><body><h1>${slug}</h1>${bundleListingHtml(slug, '', pageDir)}</body></html>`);
});

// ── Scratch render (item R) ──
//
// Read-only renderer for ad-hoc markdown files under each whitelisted
// project's `scratch/` directory. Lets the operator + agents view draft
// docs (PR bodies, RCA drafts, ticket investigations) without going
// through `collab publish` and polluting the pages index.
//
// Auth-gated by default — scratch frequently contains unfinished WIP
// material. Returns 401 when ORCHESTRATOR_SECRET is set and the
// request lacks a valid Bearer token. When the secret is unset (dev
// mode) the routes are public, matching the rest of the orchestrator.
//
// Whitelist via PROJECT_RENDER_ROOTS env var (comma-separated absolute
// paths). The basename of each entry becomes the URL segment, e.g.
//   PROJECT_RENDER_ROOTS=/host-projects/project-a,/host-projects/project-b
//   → /scratch/project-a/<rel-path>, /scratch/project-b/<rel-path>
//
// Security:
//   - Path-traversal `..` rejected before resolving.
//   - realpathSync + prefix check rejects symlink escape.
//   - Only `.md` files are rendered.

/** Parse PROJECT_RENDER_ROOTS into a map: project-name → absolute path. */
function getProjectRenderRoots(): Map<string, string> {
  const raw = process.env['PROJECT_RENDER_ROOTS'];
  if (!raw) return new Map();
  const map = new Map<string, string>();
  for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!entry.startsWith('/')) continue; // must be absolute
    const name = entry.split('/').pop();
    if (!name) continue;
    // If two roots share a basename, the second wins — operator-visible at
    // boot via the index page (the duplicate would replace the first entry).
    map.set(name, entry);
  }
  return map;
}

type ScratchRoot = { absRoot: string; urlPrefix: string };

/** Discover all scratch roots for a project — the top-level `<project>/scratch/`
 *  plus any one-level-deep monorepo subdirectory that has its own scratch dir
 *  (e.g. `project-a/retail-react-app/scratch/`). Returns roots ordered by
 *  urlPrefix length descending so prefix matching in resolveScratchFile picks
 *  the most specific. The top-level root's urlPrefix is empty. */
function discoverScratchRoots(projectRoot: string): ScratchRoot[] {
  const roots: ScratchRoot[] = [];
  const topScratch = join(projectRoot, 'scratch');
  if (existsSync(topScratch)) {
    roots.push({ absRoot: topScratch, urlPrefix: '' });
  }
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try { entries = readdirSync(projectRoot, { withFileTypes: true }); } catch { return roots; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'scratch') continue;
    const nested = join(projectRoot, entry.name, 'scratch');
    if (existsSync(nested)) {
      roots.push({ absRoot: nested, urlPrefix: `${entry.name}/` });
    }
  }
  roots.sort((a, b) => b.urlPrefix.length - a.urlPrefix.length);
  return roots;
}

/** Resolve a (project, relPath) tuple to an absolute on-disk `.md` path.
 *  Returns null + a reason string if any check fails.
 *
 *  Supports nested scratch dirs via discoverScratchRoots — a relPath that
 *  starts with `<subdir>/` resolves under `<project>/<subdir>/scratch/`
 *  instead of `<project>/scratch/`. */
function resolveScratchFile(project: string, relPath: string): { path: string } | { error: string; status: number } {
  if (relPath.includes('..')) return { error: 'Invalid path', status: 400 };
  if (!relPath.toLowerCase().endsWith('.md')) return { error: 'Only .md files are renderable', status: 400 };

  const roots = getProjectRenderRoots();
  const projectRoot = roots.get(project);
  if (!projectRoot) return { error: 'Unknown project', status: 404 };

  const scratchRoots = discoverScratchRoots(projectRoot);
  if (scratchRoots.length === 0) return { error: 'Project has no scratch directory', status: 404 };

  // Pick the most-specific matching root for this relPath (roots are pre-sorted
  // longest-prefix-first so the first match wins).
  const matched = scratchRoots.find((r) => r.urlPrefix === '' || relPath.startsWith(r.urlPrefix));
  if (!matched) return { error: 'File not found', status: 404 };

  let scratchRootReal: string;
  try { scratchRootReal = realpathSync(matched.absRoot); } catch { return { error: 'Project has no scratch directory', status: 404 }; }

  const innerRel = matched.urlPrefix ? relPath.slice(matched.urlPrefix.length) : relPath;
  const candidate = join(matched.absRoot, innerRel);
  if (!existsSync(candidate)) return { error: 'File not found', status: 404 };

  let candidateReal: string;
  try { candidateReal = realpathSync(candidate); } catch { return { error: 'File not found', status: 404 }; }

  // Symlink-escape guard: realpath must stay under the matched scratch realroot.
  if (!candidateReal.startsWith(scratchRootReal + '/') && candidateReal !== scratchRootReal) {
    return { error: 'Path escapes project scratch dir', status: 400 };
  }
  return { path: candidateReal };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function formatRelativeAge(mtimeMs: number, nowMs: number = Date.now()): string {
  const ageMs = nowMs - mtimeMs;
  const m = Math.floor(ageMs / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} d ago`;
  const mo = Math.floor(d / 30);
  return `${mo} mo ago`;
}

// Persona attribution heuristic for /scratch view:
//   1. Filename starts with `handoff_<persona>_<date>` → that persona
//   2. First path segment under scratch/ is a known persona → that persona
//   3. Worktree-name pattern `<persona>-NNNN` → base persona (numeric suffix stripped)
//   4. Dir matching `pr-NNNN-{review,refresh,nits-check,...}` → `prev` (only when
//      `prev` is a known persona on this operator's setup; off otherwise)
//   5. Project-primary fallback (operator-configured via PROJECT_PRIMARY_PERSONAS env)
//   6. Otherwise `unattributed`
//
// Persona list is operator-local — derived at request time from the on-disk
// persistent-agents/ directory. NOT hardcoded in this file; persona handles
// stay in each operator's environment, never in the public codebase.
//
// Project-primary fallback is operator-configured via env:
//   PROJECT_PRIMARY_PERSONAS=project-a:agent-a,project-b:agent-b
// (comma-separated colon-pairs). Empty/unset → no fallback, `unattributed`.

function getKnownPersonas(): Set<string> {
  // Runtime discovery — the persona list IS the persistent-agents/ directory.
  // Excludes the inherited-defaults file (_default.md) which isn't a persona.
  try {
    const entries = readdirSync(getPersonasDir(), { withFileTypes: true });
    return new Set(
      entries
        .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_'))
        .map((e) => e.name.slice(0, -3).toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

function getProjectPrimaryPersona(): Record<string, string> {
  const raw = process.env['PROJECT_PRIMARY_PERSONAS'];
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [project, persona] = pair.split(':').map((s) => s.trim());
    if (project && persona) out[project] = persona;
  }
  return out;
}

function attributePersona(relPath: string, project: string, known: Set<string>): string {
  // Handoff filename: handoff_<persona>_<timestamp>.md
  const handoffMatch = /^handoff[-_]([a-zA-Z0-9-]+?)[-_]\d{8}/.exec(basename(relPath));
  if (handoffMatch) {
    const candidate = handoffMatch[1]!.toLowerCase();
    // Strip worktree suffix (agent-NNNN → agent) if base name is a known persona
    const base = candidate.replace(/-\d+$/, '');
    if (known.has(candidate)) return candidate;
    if (known.has(base)) return base;
  }
  // First path segment matches a known persona
  const firstSeg = relPath.split('/')[0]?.toLowerCase() ?? '';
  if (known.has(firstSeg)) return firstSeg;
  const firstSegBase = firstSeg.replace(/-\d+$/, '');
  if (known.has(firstSegBase)) return firstSegBase;
  // PR-review directory pattern — match anywhere in the path so nested scratch
  // dirs (e.g. `subapp/pr-NNNN-review/...`) attribute to `prev`. Only honoured
  // when `prev` is a known persona on this operator's setup.
  if (known.has('prev') && /(?:^|\/)pr-\d+(?:-[a-z]+)*(?:\/|$)/.test(relPath.toLowerCase())) {
    return 'prev';
  }
  // Project-primary fallback (operator-local env config)
  return getProjectPrimaryPersona()[project] ?? 'unattributed';
}

/** The scratch indexer for `db`: walks every configured scratch root (async, over
 *  a bind mount) into the SQLite index that `/scratch` and its search read from. */
function createScratchIndexerFor(db: Database, opts: ScratchIndexerFactoryOptions = {}) {
  const personas = opts.personas ?? getKnownPersonas;
  let known = new Set<string>();
  return createScratchIndexer({
    db: db.scratchDb,
    fts: db.scratchFts,
    ...(opts.intervalMs !== undefined && { intervalMs: opts.intervalMs }),
    ...(opts.log && { log: opts.log }),
    // Persona set and roots are re-read each run so new personas/projects are picked up.
    roots: () => {
      known = personas();
      return [...getProjectRenderRoots()].flatMap(([project, projectRoot]) =>
        discoverScratchRoots(projectRoot).map((r) => ({ project, absRoot: r.absRoot, urlPrefix: r.urlPrefix })));
    },
    attribute: (project, relPath) => attributePersona(relPath, project, known),
  });
}
scratchIndexerState.create = createScratchIndexerFor;

const SCRATCH_PAGE_MAX = 200;
const SCRATCH_SEARCH_MAX = 100;
const SCRATCH_SNIPPET_MAX = 20;

const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const scratchHref = (path: string) => `/scratch/${path.split('/').map(encodeURIComponent).join('/')}`;

function scratchDocJson(d: ScratchDocRow) {
  return { path: d.path, href: scratchHref(d.path), project: d.project, persona: d.persona, size: d.size, mtimeMs: d.mtimeMs, age: formatRelativeAge(d.mtimeMs), sizeLabel: formatBytes(d.size) };
}

route('GET', '/scratch', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return unauthorizedLink(req, res);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(buildScratchShellHtml(ctx.db));
});

route('GET', '/api/scratch/list', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return unauthorizedLink(req, res);
  const q = new URL(req.url ?? '', 'http://localhost').searchParams;
  const limit = clampInt(q.get('limit'), 50, 1, SCRATCH_PAGE_MAX);
  const offset = clampInt(q.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const persona = q.get('persona') || undefined;
  const { total, items } = listScratchDocs(ctx.db.scratchDb, { offset, limit, ...(persona && { persona }) });
  json(res, 200, { total, offset, limit, items: items.map(scratchDocJson) });
});

route('GET', '/api/scratch/search', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return unauthorizedLink(req, res);
  const params = new URL(req.url ?? '', 'http://localhost').searchParams;
  const q = normalizeQuery(params.get('q'));
  const limit = clampInt(params.get('limit'), 25, 1, SCRATCH_SEARCH_MAX);
  if (!q) return json(res, 200, { q, files: [], content: { status: 'ok', items: [] } });
  const db = ctx.db.scratchDb;
  const files = searchScratchNames(db, q, limit).map(scratchDocJson);
  const found = searchScratchContent(db, ctx.db.scratchFts, q, limit);
  if (found.status !== 'ok') return json(res, 200, { q, files, content: { status: found.status, minChars: MIN_CONTENT_QUERY_CHARS } });
  // Snippets come from disk for the first few hits only; the index stores no bodies.
  const items = await Promise.all(found.items.map(async (d, i) => ({
    ...scratchDocJson(d),
    snippet: i < SCRATCH_SNIPPET_MAX ? await scratchSnippet(d.absPath, q) : '',
  })));
  json(res, 200, { q, files, content: { status: 'ok', items } });
});

/** Light shell: totals, latest 10, one collapsed section per persona, a search
 *  box. File lists and search results are fetched by the inline script. */
function buildScratchShellHtml(dbh: Database): string {
  if (getProjectRenderRoots().size === 0) {
    return wrapMarkdownPage('Scratch', renderMarkdown('# Scratch files\n\n_No projects are configured for scratch rendering. Set `PROJECT_RENDER_ROOTS` to a comma-separated list of absolute paths._'));
  }
  const db = dbh.scratchDb;
  const totals = scratchTotals(db);
  const latest = listScratchDocs(db, { offset: 0, limit: 10 }).items;
  const personas = scratchPersonaCounts(db).sort((a, b) => {
    if (a.persona === 'unattributed') return 1;
    if (b.persona === 'unattributed') return -1;
    return b.count - a.count;
  });
  const st = scratchIndexStatus;
  const note = totals.files === 0
    ? (st.running || st.lastFinishedAt === null ? 'Indexing in progress; reload in a moment.' : 'No markdown files yet.')
    : `Index scanned ${st.lastFinishedAt ? formatRelativeAge(st.lastFinishedAt) : 'at startup'}${st.running ? ', rescanning now' : ''}.`;
  const row = (d: ScratchDocRow, withPersona: boolean) =>
    `<li><a href="${escHtml(scratchHref(d.path))}">${escHtml(d.path)}</a> &mdash; ${withPersona ? `<b>${escHtml(d.persona)}</b>, ` : ''}${formatBytes(d.size)}, ${formatRelativeAge(d.mtimeMs)}</li>`;
  const body = [
    '<h1>Scratch files</h1>',
    `<p><em>Total: ${totals.files} files across ${totals.projects} projects. ${escHtml(note)}</em></p>`,
    '<input id="q" type="search" placeholder="Search file names and contents" autocomplete="off" style="width:100%;padding:8px;font:inherit;box-sizing:border-box">',
    '<div id="results"></div>',
    '<h2>Latest 10</h2>',
    `<ul>${latest.map((d) => row(d, true)).join('')}</ul>`,
    '<h2>By persona</h2>',
    ...personas.map((p) => `<details data-persona="${escHtml(p.persona)}"><summary><b>${escHtml(p.persona)}</b> (${p.count} file${p.count === 1 ? '' : 's'})</summary><ul></ul><button hidden>Load more</button></details>`),
    `<script>${SCRATCH_PAGE_JS}</script>`,
  ].join('\n');
  return wrapMarkdownPage('Scratch', body);
}

// Every path and snippet is inserted with textContent / attributes, never as HTML.
const SCRATCH_PAGE_JS = `
(function () {
  var PAGE = 100;
  function li(d, withSnippet) {
    var el = document.createElement('li');
    var a = document.createElement('a');
    a.href = d.href; a.textContent = d.path; el.appendChild(a);
    el.appendChild(document.createTextNode(' \\u2014 ' + d.persona + ', ' + d.sizeLabel + ', ' + d.age));
    if (withSnippet && d.snippet) {
      var s = document.createElement('div');
      s.style.cssText = 'color:#656d76;font-size:90%;white-space:pre-wrap;word-break:break-word';
      s.textContent = d.snippet; el.appendChild(s);
    }
    return el;
  }
  function getJson(url) { return fetch(url, { credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }); }
  document.querySelectorAll('details[data-persona]').forEach(function (det) {
    var ul = det.querySelector('ul'), btn = det.querySelector('button'), offset = 0, loaded = false;
    function more() {
      getJson('/api/scratch/list?persona=' + encodeURIComponent(det.dataset.persona) + '&offset=' + offset + '&limit=' + PAGE).then(function (r) {
        r.items.forEach(function (d) { ul.appendChild(li(d)); });
        offset += r.items.length; btn.hidden = offset >= r.total;
      }).catch(function (e) { ul.appendChild(document.createTextNode('Failed to load: ' + e.message)); });
    }
    det.addEventListener('toggle', function () { if (det.open && !loaded) { loaded = true; more(); } });
    btn.addEventListener('click', more);
  });
  var q = document.getElementById('q'), out = document.getElementById('results'), timer = null, seq = 0;
  function section(title, items, snip) {
    var h = document.createElement('h3'); h.textContent = title; out.appendChild(h);
    var ul = document.createElement('ul'); items.forEach(function (d) { ul.appendChild(li(d, snip)); }); out.appendChild(ul);
  }
  function note(t) { var p = document.createElement('p'); p.textContent = t; out.appendChild(p); }
  function search() {
    var term = q.value.trim(), mine = ++seq;
    out.textContent = '';
    if (!term) return;
    getJson('/api/scratch/search?q=' + encodeURIComponent(term)).then(function (r) {
      if (mine !== seq) return;
      out.textContent = '';
      section('File names (' + r.files.length + ')', r.files, false);
      var c = r.content;
      if (c.status === 'ok') section('Contents (' + c.items.length + ')', c.items, true);
      else if (c.status === 'unavailable') note('Content search unavailable on this server.');
      else if (c.status === 'too_short') note('Type at least ' + c.minChars + ' characters to search contents.');
      else note('Content search failed.');
    }).catch(function (e) { if (mine === seq) { out.textContent = ''; note('Search failed: ' + e.message); } });
  }
  q.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(search, 250); });
})();
`;

route('GET', '/scratch/:project/:path+', async (req, res, match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return unauthorizedLink(req, res);

  const project = match.pathname.groups['project']!;
  const relPath = match.pathname.groups['path']!;
  const resolved = resolveScratchFile(project, relPath);
  if ('error' in resolved) return json(res, resolved.status, { error: resolved.error });
  // baseHref = directory of this file so relative links between scratch
  // markdown files (e.g. `[A](./other.md)`) resolve correctly.
  const lastSlash = relPath.lastIndexOf('/');
  const dirPart = lastSlash >= 0 ? relPath.slice(0, lastSlash + 1) : '';
  serveMarkdownAsHtml(res, resolved.path, `${project}/${relPath}`, `/scratch/${project}/${dirPart}`);
});

route('GET', '/pages/:slug/:path+', async (_req, res, match, ctx) => {
  const slug = match.pathname.groups['slug']!;
  const filePath = match.pathname.groups['path']!;
  if (filePath.includes('..')) return json(res, 400, { error: 'Invalid path' });
  // Never serve a macOS sidecar file. `._foo.md` ends in `.md`, so without this
  // guard the renderer below would be handed an AppleDouble binary and wedge.
  if (isJunkFile(basename(filePath))) return json(res, 404, { error: 'File not found' });
  const fullPath = join(ctx.pagesDir, slug, filePath);
  if (!existsSync(fullPath)) return json(res, 404, { error: 'File not found' });

  // A path can resolve to a directory. It passes existsSync, is not `.md`, and
  // then reached readFileSync below — which throws EISDIR. Nothing caught it, so
  // no response was ever written and the client hung until it gave up (verified
  // on two live bundles; the orchestrator itself stayed responsive). List it
  // instead: nested files already serve correctly, they were just unbrowsable.
  if (statSync(fullPath).isDirectory()) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><head><title>${slug}/${filePath}</title></head><body><h1>${slug}/${filePath}</h1>${bundleListingHtml(slug, filePath, fullPath)}</body></html>`);
    return;
  }

  // Render .md files as HTML so they display in the browser (instead of downloading).
  // baseHref is the directory of this file so relative links to siblings
  // (e.g. another .md in the same dir, or `../other-dir/file.md`) resolve
  // correctly. Use the dirname of filePath inside the bundle — e.g.
  // `runbooks/foo.md` → baseHref `/pages/<slug>/runbooks/`.
  if (filePath.toLowerCase().endsWith('.md')) {
    const lastSlash = filePath.lastIndexOf('/');
    const dirPart = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : '';
    serveMarkdownAsHtml(res, fullPath, `${slug}/${filePath}`, `/pages/${slug}/${dirPart}`);
    return;
  }
  res.writeHead(200, { 'Content-Type': pageMime(fullPath) });
  res.end(readFileSync(fullPath));
});

// ── Data Stores ──

const MAX_STORE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_STORE_ROWS = 1000;

/** SQL statements allowed in store queries. */
const ALLOWED_SQL_RE = /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i;

/** Dangerous statements that must be rejected outright. */
const DENIED_SQL_RE = /\b(ATTACH|DETACH)\b/i;

/** PRAGMA whitelist — only table_info is allowed. */
const PRAGMA_TABLE_INFO_RE = /^\s*PRAGMA\s+table_info\s*\(/i;

function validateStoreSql(sql: string): string | null {
  const trimmed = sql.trim();
  if (!trimmed) return 'Empty SQL statement';

  // Check for multiple statements (semicolons followed by more content)
  const stmtParts = trimmed.split(';').filter(s => s.trim().length > 0);
  if (stmtParts.length > 1) return 'Multiple statements not allowed';

  // Check for denied keywords
  if (DENIED_SQL_RE.test(trimmed)) return 'ATTACH/DETACH not allowed';

  // Allow PRAGMA table_info specifically
  if (/^\s*PRAGMA\b/i.test(trimmed)) {
    if (!PRAGMA_TABLE_INFO_RE.test(trimmed)) return 'Only PRAGMA table_info is allowed';
    return null;
  }

  // Check against allowed statement types
  if (!ALLOWED_SQL_RE.test(trimmed)) return 'Only SELECT, INSERT, UPDATE, DELETE, CREATE TABLE, ALTER TABLE, DROP TABLE are allowed';

  return null;
}

function openStoreDb(storesDir: string, name: string): DatabaseSync {
  const dbPath = join(storesDir, `${name}.db`);
  const storeDb = new DatabaseSync(dbPath);
  storeDb.exec('PRAGMA journal_mode = WAL');
  storeDb.exec('PRAGMA busy_timeout = 5000');
  return storeDb;
}

function checkStoreSize(storesDir: string, name: string): boolean {
  const dbPath = join(storesDir, `${name}.db`);
  if (!existsSync(dbPath)) return true;
  const stat = statSync(dbPath);
  return stat.size <= MAX_STORE_BYTES;
}

route('POST', '/api/stores', async (req, res, _match, ctx) => {
  const body = await readJson<{ name?: string; agent?: string }>(req);
  const name = body.name;
  const agent = body.agent ?? null;

  if (!name || !SLUG_RE.test(name)) return json(res, 400, { error: 'Invalid store name (kebab-case, 2-64 chars)' });

  // Create the SQLite file to make it real
  const storeDb = openStoreDb(ctx.storesDir, name);
  storeDb.close();

  const record = ctx.db.createStore({ name, agent: agent ?? undefined });
  ctx.wss.broadcast(JSON.stringify({ type: 'stores_update', stores: ctx.db.listStores() }));
  json(res, 201, record);
});

route('GET', '/api/stores', async (_req, res, _match, ctx) => {
  json(res, 200, ctx.db.listStores());
});

route('GET', '/api/stores/:name/schema', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  if (!SLUG_RE.test(name)) return json(res, 400, { error: 'Invalid store name' });

  const record = ctx.db.getStore(name);
  if (!record) return json(res, 404, { error: 'Store not found' });

  const dbPath = join(ctx.storesDir, `${name}.db`);
  if (!existsSync(dbPath)) return json(res, 404, { error: 'Store file not found' });

  const storeDb = openStoreDb(ctx.storesDir, name);
  try {
    const tables = storeDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<Record<string, unknown>>;
    const schema: Record<string, Array<{ name: string; type: string; notnull: boolean; pk: boolean }>> = {};
    for (const t of tables) {
      const tableName = t['name'] as string;
      const cols = storeDb.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all() as Array<Record<string, unknown>>;
      schema[tableName] = cols.map(c => ({
        name: c['name'] as string,
        type: c['type'] as string,
        notnull: (c['notnull'] as number) === 1,
        pk: (c['pk'] as number) > 0,
      }));
    }
    json(res, 200, schema);
  } finally {
    storeDb.close();
  }
});

route('POST', '/api/stores/:name/query', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  if (!SLUG_RE.test(name)) return json(res, 400, { error: 'Invalid store name' });

  const record = ctx.db.getStore(name);
  if (!record) return json(res, 404, { error: 'Store not found' });

  const body = await readJson<{ sql?: string; params?: unknown[] }>(req);
  const sql = body.sql;
  const params = body.params ?? [];

  if (!sql) return json(res, 400, { error: 'sql is required' });
  const sqlErr = validateStoreSql(sql);
  if (sqlErr) return json(res, 400, { error: sqlErr });

  // Size check for mutating operations
  const isRead = /^\s*SELECT\b/i.test(sql.trim());
  if (!isRead && !checkStoreSize(ctx.storesDir, name)) {
    return json(res, 413, { error: `Store exceeds ${MAX_STORE_BYTES / 1024 / 1024}MB limit` });
  }

  const dbPath = join(ctx.storesDir, `${name}.db`);
  if (!existsSync(dbPath)) return json(res, 404, { error: 'Store file not found' });

  const storeDb = openStoreDb(ctx.storesDir, name);
  try {
    const trimmed = sql.trim();
    if (/^\s*SELECT\b/i.test(trimmed) || PRAGMA_TABLE_INFO_RE.test(trimmed)) {
      const stmt = storeDb.prepare(trimmed);
      const rows = stmt.all(...params) as unknown[];
      const limited = rows.slice(0, MAX_STORE_ROWS);
      json(res, 200, { rows: limited, truncated: rows.length > MAX_STORE_ROWS });
    } else {
      const stmt = storeDb.prepare(trimmed);
      const result = stmt.run(...params);
      ctx.db.touchStore(name);
      json(res, 200, { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) });
    }
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  } finally {
    storeDb.close();
  }
});

route('DELETE', '/api/stores/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  if (!SLUG_RE.test(name)) return json(res, 400, { error: 'Invalid store name' });

  // Remove the SQLite file
  const dbPath = join(ctx.storesDir, `${name}.db`);
  if (existsSync(dbPath)) unlinkSync(dbPath);
  // Also remove WAL/SHM if present
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  if (existsSync(walPath)) unlinkSync(walPath);
  if (existsSync(shmPath)) unlinkSync(shmPath);

  const deleted = ctx.db.deleteStore(name);
  if (!deleted) return json(res, 404, { error: 'Store not found' });
  ctx.wss.broadcast(JSON.stringify({ type: 'stores_update', stores: ctx.db.listStores() }));
  json(res, 200, { ok: true });
});

// ── Files (orchestrator-native file registry) ──

const FILE_MAX_BYTES = 100 * 1024 * 1024; // 100 MB

/**
 * Derive MIME type from filename extension. Returns application/octet-stream
 * for unknown extensions.
 */
function fileMime(filename: string): string {
  const ext = filename.substring(filename.lastIndexOf('.')).toLowerCase();
  const MIME_MAP: Record<string, string> = {
    '.txt': 'text/plain',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
  };
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

/**
 * Upload a file. Accepts multipart/form-data or raw octet-stream.
 * Files are stored in `$DATA_DIR/files/<uuid>.<ext>`.
 * Returns the FileRecord with metadata.
 */
route('POST', '/api/files', async (req, res, _match, ctx) => {
  // Ensure files directory exists
  mkdirSync(ctx.filesDir, { recursive: true });

  const contentType = req.headers['content-type'] ?? '';
  let filename: string | null = null;
  let fileBuffer: Buffer | null = null;

  if (contentType.startsWith('multipart/form-data')) {
    // Parse multipart — extract first file field
    const boundary = contentType.split('boundary=')[1];
    if (!boundary) {
      return json(res, 400, { error: 'Missing multipart boundary' });
    }

    const chunks: Buffer[] = [];
    let totalSize = 0;
    for await (const chunk of req) {
      totalSize += (chunk as Buffer).length;
      if (totalSize > FILE_MAX_BYTES) {
        return json(res, 413, { error: `File exceeds ${FILE_MAX_BYTES / 1024 / 1024}MB limit` });
      }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);

    // Simple multipart parser — find the first file field
    const boundaryBytes = Buffer.from(`--${boundary}`);
    const parts = splitBuffer(body, boundaryBytes);
    for (const part of parts) {
      const headerEnd = part.indexOf('\r\n\r\n');
      if (headerEnd === -1) continue;
      const headers = part.slice(0, headerEnd).toString('utf-8');
      const filenameMatch = headers.match(/filename="([^"]+)"/);
      if (filenameMatch) {
        filename = filenameMatch[1]!;
        // Content starts after \r\n\r\n, ends before trailing \r\n
        const content = part.slice(headerEnd + 4);
        // Trim trailing \r\n if present
        if (content.length >= 2 && content[content.length - 2] === 0x0d && content[content.length - 1] === 0x0a) {
          fileBuffer = content.slice(0, content.length - 2);
        } else {
          fileBuffer = content;
        }
        break;
      }
    }

    if (!filename || !fileBuffer) {
      return json(res, 400, { error: 'No file found in multipart body' });
    }
  } else {
    // Raw octet-stream upload — filename from query param or header
    const url = new URL(req.url!, `http://${req.headers.host}`);
    filename = url.searchParams.get('filename') ?? (req.headers['x-filename'] as string | undefined) ?? null;

    if (!filename) {
      return json(res, 400, { error: 'filename required (query param or X-Filename header)' });
    }

    // Stream to a temp buffer (with size check)
    const chunks: Buffer[] = [];
    let totalSize = 0;
    for await (const chunk of req) {
      totalSize += (chunk as Buffer).length;
      if (totalSize > FILE_MAX_BYTES) {
        return json(res, 413, { error: `File exceeds ${FILE_MAX_BYTES / 1024 / 1024}MB limit` });
      }
      chunks.push(chunk as Buffer);
    }
    fileBuffer = Buffer.concat(chunks);
  }

  // Validate filename
  if (filename.includes('/') || filename.includes('\\') ||
      filename === '.' || filename === '..' ||
      filename.includes('\0') || filename.length > 255) {
    return json(res, 400, { error: 'Invalid filename' });
  }

  // Generate UUID and preserve extension
  const id = randomUUID();
  const ext = filename.includes('.') ? filename.substring(filename.lastIndexOf('.')) : '';
  const storedFilename = `${id}${ext}`;
  const storedPath = join(ctx.filesDir, storedFilename);
  const mime = fileMime(filename);

  // Write file to disk
  writeFileSync(storedPath, fileBuffer);

  // Record in database
  const fileRecord = ctx.db.addFile({
    id,
    name: filename,
    size: fileBuffer.length,
    mime,
    path: storedPath,
  });

  json(res, 201, fileRecord);
});

/** Split a buffer by a delimiter buffer. */
function splitBuffer(buf: Buffer, delim: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  let idx: number;
  while ((idx = buf.indexOf(delim, start)) !== -1) {
    if (idx > start) {
      parts.push(buf.slice(start, idx));
    }
    start = idx + delim.length;
  }
  if (start < buf.length) {
    parts.push(buf.slice(start));
  }
  return parts;
}

/**
 * Get file content by ID. Returns the raw file with proper content-type.
 */
route('GET', '/api/files/:id', async (_req, res, match, ctx) => {
  const id = match.pathname.groups['id']!;
  const fileRecord = ctx.db.getFile(id);
  if (!fileRecord) {
    return json(res, 404, { error: 'File not found' });
  }

  if (!existsSync(fileRecord.path)) {
    return json(res, 404, { error: 'File content not found on disk' });
  }

  res.writeHead(200, {
    'Content-Type': fileRecord.mime,
    'Content-Length': String(fileRecord.size),
    'Content-Disposition': `inline; filename="${encodeURIComponent(fileRecord.name)}"`,
  });

  // Stream the file
  const stream = createReadStream(fileRecord.path);
  stream.pipe(res);
  stream.on('error', () => {
    res.end();
  });
});

/**
 * Get file metadata by ID. Returns the FileRecord JSON.
 */
route('GET', '/api/files/:id/meta', async (_req, res, match, ctx) => {
  const id = match.pathname.groups['id']!;
  const fileRecord = ctx.db.getFile(id);
  if (!fileRecord) {
    return json(res, 404, { error: 'File not found' });
  }
  json(res, 200, fileRecord);
});

/**
 * List all files.
 */
route('GET', '/api/files', async (_req, res, _match, ctx) => {
  const files = ctx.db.listFiles();
  json(res, 200, files);
});

/**
 * Delete a file by ID. Removes both the database record and the file on disk.
 */
route('DELETE', '/api/files/:id', async (_req, res, match, ctx) => {
  const id = match.pathname.groups['id']!;
  const fileRecord = ctx.db.getFile(id);
  if (!fileRecord) {
    return json(res, 404, { error: 'File not found' });
  }

  // Delete from disk
  if (existsSync(fileRecord.path)) {
    unlinkSync(fileRecord.path);
  }

  // Delete from database
  ctx.db.deleteFile(id);
  json(res, 200, { ok: true });
});

// ── Destinations (Telegram, etc.) ──

/** Telegram lets only one reader poll a bot, so two destinations with the same token would block each other. */
function destinationWithToken(ctx: RouteContext, botToken: unknown, exceptName: string): string | undefined {
  return ctx.db.listDestinations()
    .find((d) => d.type === 'telegram' && d.name !== exceptName && d.config['botToken'] === botToken)?.name;
}

route('POST', '/api/destinations', async (req, res, _match, ctx) => {
  const body = await readJson<{
    name?: string;
    type?: string;
    config?: { botToken?: string; chatId?: string } & Record<string, unknown>;
  }>(req);
  const name = body.name;
  const type = body.type;
  const config = body.config;

  if (!name || typeof name !== 'string' || name.length < 1 || name.length > 64) {
    return json(res, 400, { error: 'name required (1-64 chars)' });
  }
  if (!type || typeof type !== 'string') {
    return json(res, 400, { error: 'type required (e.g. "telegram")' });
  }
  if (!config || typeof config !== 'object') {
    return json(res, 400, { error: 'config required (object)' });
  }
  if (type === 'telegram') {
    if (!config.botToken || !config.chatId) {
      return json(res, 400, { error: 'telegram config requires botToken and chatId' });
    }
  }

  if (ctx.db.getDestination(name)) {
    return json(res, 409, { error: `Destination "${name}" already exists` });
  }
  const sameBot = type === 'telegram' ? destinationWithToken(ctx, config.botToken, name) : undefined;
  if (sameBot) {
    return json(res, 409, { error: `Destination "${sameBot}" already uses this bot` });
  }

  const record = ctx.db.createDestination({ name, type, config });
  ctx.wss.broadcast(JSON.stringify({ type: 'destinations_update', destinations: ctx.db.listDestinations() }));

  // Start polling for newly created telegram destinations
  if (type === 'telegram' && record.enabled) {
    startTelegramPolling(ctx, record);
  }

  json(res, 201, record);
});

route('GET', '/api/destinations', async (_req, res, _match, ctx) => {
  json(res, 200, ctx.db.listDestinations());
});

route('PATCH', '/api/destinations/:name', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const existing = ctx.db.getDestination(name);
  if (!existing) return json(res, 404, { error: 'Destination not found' });

  const body = await readJson<{ config?: Record<string, unknown>; enabled?: boolean }>(req);
  const config = body.config;
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;

  if (config === undefined && enabled === undefined) {
    return json(res, 400, { error: 'At least one of "config" or "enabled" must be provided' });
  }
  if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config))) {
    return json(res, 400, { error: 'config must be an object' });
  }
  // Re-run telegram-specific config validation if updating config on a telegram dest.
  if (config !== undefined && existing.type === 'telegram') {
    if (!config['botToken'] || !config['chatId']) {
      return json(res, 400, { error: 'telegram config requires botToken and chatId' });
    }
    const sameBot = destinationWithToken(ctx, config['botToken'], name);
    if (sameBot) {
      return json(res, 409, { error: `Destination "${sameBot}" already uses this bot` });
    }
  }

  const updates: { config?: Record<string, unknown>; enabled?: boolean } = {};
  if (config !== undefined) updates.config = config;
  if (enabled !== undefined) updates.enabled = enabled;

  const updated = ctx.db.updateDestination(name, updates);
  if (!updated) return json(res, 404, { error: 'Destination not found' });

  // If telegram polling state may have changed (config affects bot token / default agent;
  // enabled flag flips polling on/off), restart polling cleanly.
  if (updated.type === 'telegram') {
    ctx.telegramDispatcher.stopPolling(name);
    if (updated.enabled) {
      startTelegramPolling(ctx, updated);
    }
  }

  ctx.wss.broadcast(JSON.stringify({ type: 'destinations_update', destinations: ctx.db.listDestinations() }));
  json(res, 200, updated);
});

route('DELETE', '/api/destinations/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const existing = ctx.db.getDestination(name);
  if (!existing) return json(res, 404, { error: 'Destination not found' });

  // Stop polling if telegram
  if (existing.type === 'telegram') {
    ctx.telegramDispatcher.stopPolling(name);
  }

  const deleted = ctx.db.deleteDestination(name);
  if (!deleted) return json(res, 404, { error: 'Destination not found' });
  ctx.wss.broadcast(JSON.stringify({ type: 'destinations_update', destinations: ctx.db.listDestinations() }));
  json(res, 200, { ok: true });
});

route('POST', '/api/destinations/:name/send', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const dest = ctx.db.getDestination(name);
  if (!dest) return json(res, 404, { error: 'Destination not found' });
  if (!dest.enabled) return json(res, 400, { error: 'Destination is disabled' });

  const body = await readJson<{ message?: string; fromAgent?: string }>(req);
  const message = body.message;
  if (!message) return json(res, 400, { error: 'message required' });

  const fromAgent = body.fromAgent;
  const text = fromAgent ? `[${fromAgent}] ${message}` : message;

  if (dest.type === 'telegram') {
    const botToken = dest.config['botToken'] as string;
    const chatId = dest.config['chatId'] as string;
    const ok = await ctx.telegramDispatcher.send(botToken, chatId, text);
    if (!ok) return json(res, 502, { error: 'Telegram send failed' });
    json(res, 200, { ok: true });
  } else {
    json(res, 400, { error: `Unsupported destination type: ${dest.type}` });
  }
});

route('POST', '/api/destinations/:name/test', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const dest = ctx.db.getDestination(name);
  if (!dest) return json(res, 404, { error: 'Destination not found' });

  if (dest.type === 'telegram') {
    const botToken = dest.config['botToken'] as string;
    const chatId = dest.config['chatId'] as string;
    const ok = await ctx.telegramDispatcher.send(botToken, chatId, `[agentic-collab] Test message from destination "${name}"`);
    if (!ok) return json(res, 502, { error: 'Telegram test send failed' });
    json(res, 200, { ok: true });
  } else {
    json(res, 400, { error: `Unsupported destination type: ${dest.type}` });
  }
});

// ── Personas ──


route('GET', '/api/personas', async (_req, res) => {
  try {
    const dir = getPersonasDir();
    const files = readdirSync(dir).filter(f => f.endsWith('.md')).sort();
    const personas = files.map(f => ({ name: f.replace(/\.md$/, ''), filename: f }));
    json(res, 200, personas);
  } catch {
    json(res, 200, []);
  }
});

route('GET', '/api/personas/:name', async (_req, res, match) => {
  const name = match.pathname.groups['name']!;
  if (!NAME_RE.test(name)) return json(res, 400, { error: 'Invalid persona name' });
  try {
    const filePath = join(getPersonasDir(), `${name}.md`);
    const raw = readFileSync(filePath, 'utf-8');
    const { frontmatter, body } = parseFrontmatter(raw);
    json(res, 200, { name, content: raw, frontmatter, body, filePath: toHostPath(filePath), hostname: hostname() });
  } catch {
    json(res, 404, { error: 'Persona not found' });
  }
});

route('PUT', '/api/personas/:name', async (req, res, match) => {
  const name = match.pathname.groups['name']!;
  if (!NAME_RE.test(name)) return json(res, 400, { error: 'Invalid persona name' });
  const body = await readJson<{ content?: string }>(req);
  if (typeof body.content !== 'string') return json(res, 400, { error: 'content (string) required' });
  try {
    const dir = getPersonasDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), body.content, 'utf-8');
    json(res, 200, { name, content: body.content });
  } catch (err) {
    json(res, 500, { error: `Failed to write persona: ${(err as Error).message}` });
  }
});

route('POST', '/api/personas', async (req, res, _match, ctx) => {
  const body = await readJson<{ name?: string; content?: string }>(req);
  if (!body.name || typeof body.name !== 'string') {
    return json(res, 400, { error: 'name (string) required' });
  }
  if (!body.content || typeof body.content !== 'string') {
    return json(res, 400, { error: 'content (string) required' });
  }

  const name = body.name;
  if (!NAME_RE.test(name)) return json(res, 400, { error: 'Invalid persona name' });

  try {
    const persona = createPersonaAndAgent(ctx.db, name, body.content);
    const agent = ctx.db.getAgent(name);
    ctx.db.logEvent(name, 'persona_created');
    broadcastAgentUpdate(ctx, name);
    json(res, 201, { persona: { name: persona.name, frontmatter: persona.frontmatter }, agent });
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/sync-personas', async (_req, res, _match, ctx) => {
  const result = syncPersonasWithDiff(ctx.db);
  // Broadcast agent updates for any created or updated agents
  for (const name of [...result.created, ...result.updated]) {
    broadcastAgentUpdate(ctx, name);
  }
  if (result.created.length > 0 || result.updated.length > 0) {
    console.log(`[sync-personas] created: ${result.created.length}, updated: ${result.updated.length}, unchanged: ${result.unchanged.length}, skipped: ${result.skipped.length}`);
  }
  json(res, 200, result);
});

// ── Agent Lifecycle Operations ──

route('POST', '/api/agents/:name/spawn', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{
    model?: string;
    thinking?: string;
    cwd?: string;
    persona?: string;
    proxyId?: string;
    task?: string;
  }>(req);

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    // Re-sync persona from disk to pick up config changes (engine, model, etc.)
    syncSinglePersona(ctx.db, name);
    const agent = ctx.db.getAgent(name);
    if (!agent) return json(res, 404, { error: 'Agent not found' });

    // Universal "start" verb: if the agent is suspended, treat /spawn as
    // /resume. UI surfaces (kebab menus, profile popover, etc.) all call
    // Spawn without having to switch endpoints by state.
    if (agent.state === 'suspended') {
      const proxyId = resolveProxyId(ctx, agent, body.proxyId as string | undefined);
      if (proxyId && !agent.proxyId) {
        ctx.db.updateAgentState(name, agent.state, agent.version, { proxyId });
      }
      const result = await resumeAgent(lifecycleCtx, name, {
        // Spread rather than assign undefined — exactOptionalPropertyTypes
        // rejects an explicit undefined for an optional field.
        ...(body.task !== undefined ? { task: body.task as string } : {}),
      });
      broadcastAgentUpdate(ctx, name);
      broadcastLifecycleEvent(ctx, name, 'Resumed');
      return json(res, 200, result);
    }

    const result = await spawnAgent(lifecycleCtx, {
      name,
      engine: agent.engine,
      model: body.model ?? agent.model ?? undefined,
      thinking: body.thinking ?? agent.thinking ?? undefined,
      cwd: body.cwd ?? agent.cwd,
      persona: body.persona ?? agent.persona ?? undefined,
      proxyId: resolveProxyId(ctx, agent, body.proxyId),
      task: body.task,
    });

    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Spawned');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/agents/:name/resume', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ proxyId?: string; task?: string }>(req);

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    // Re-sync persona from disk to pick up config changes (engine, model, etc.)
    syncSinglePersona(ctx.db, name);
    const agent = ctx.db.getAgent(name);
    if (!agent) return json(res, 404, { error: 'Agent not found' });

    // Pre-assign proxy if the agent doesn't have one (e.g. first resume after persona sync)
    const proxyId = resolveProxyId(ctx, agent, body.proxyId);
    if (proxyId && !agent.proxyId) {
      ctx.db.updateAgentState(name, agent.state, agent.version, { proxyId });
    }

    const result = await resumeAgent(lifecycleCtx, name, {
      task: body.task,
    });
    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Resumed');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

// Primary "exit" endpoint + backward-compat "suspend" alias
const handleExit: RouteHandler = async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    const result = await suspendAgent(lifecycleCtx, name);
    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Exited');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
};
route('POST', '/api/agents/:name/exit', handleExit);
route('POST', '/api/agents/:name/suspend', handleExit);

route('POST', '/api/agents/:name/reload', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ immediate?: boolean; task?: string }>(req);

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    // Re-sync persona from disk to pick up config changes (engine, model, etc.)
    syncSinglePersona(ctx.db, name);
    const result = await reloadAgent(lifecycleCtx, name, {
      immediate: body.immediate,
      task: body.task,
    });
    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Reloaded');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/agents/:name/recover', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    syncSinglePersona(ctx.db, name);
    const result = await recoverAgent(lifecycleCtx, name);
    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Recovered');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/agents/:name/recycle', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    syncSinglePersona(ctx.db, name);
    const result = await recycleAgent(lifecycleCtx, name);
    broadcastAgentUpdate(ctx, name);
    broadcastLifecycleEvent(ctx, name, 'Recycled');
    json(res, 200, result);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/agents/:name/unwedge', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    await unwedgeAgent(lifecycleCtx, name);
    broadcastLifecycleEvent(ctx, name, 'Unwedged');
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('POST', '/api/agents/:name/interrupt', lifecycleRoute(interruptAgent, { eventLabel: 'Interrupted' }));

route('POST', '/api/agents/:name/compact', lifecycleRoute(compactAgent, { eventLabel: 'Compacted' }));

route('POST', '/api/agents/:name/kill', lifecycleRoute(killAgent, { broadcast: true, eventLabel: 'Killed' }));

route('GET', '/api/agents/:name/peek', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!agent.proxyId) { json(res, 400, { error: `Agent "${name}" has no proxy` }); return; }

  // Support ?lines=N query param (default 50, max 1000)
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const linesParam = url.searchParams.get('lines');
  const lines = linesParam ? Math.max(1, Math.min(parseInt(linesParam, 10) || 50, 1000)) : 50;

  const result = await ctx.proxyDispatch(agent.proxyId, {
    action: 'capture',
    sessionName: agent.tmuxSession ?? `agent-${name}`,
    lines,
  });

  if (!result.ok) { json(res, 500, { error: result.error }); return; }
  json(res, 200, { output: result.data });
});

route('POST', '/api/agents/:name/keys', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ keys?: string }>(req);
  const keys = body?.keys;
  if (typeof keys !== 'string' || !keys) { json(res, 400, { error: 'keys required' }); return; }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!agent.proxyId) { json(res, 400, { error: `Agent "${name}" has no proxy` }); return; }

  const result = await ctx.proxyDispatch(agent.proxyId, {
    action: 'send_keys',
    sessionName: agent.tmuxSession ?? `agent-${name}`,
    keys,
  });

  if (!result.ok) { json(res, 500, { error: result.error }); return; }
  json(res, 200, { ok: true });
});

function parseTmuxCaptureLines(args: string[]): number {
  let sawPrint = false;
  let lines = 50;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-p') {
      sawPrint = true;
      continue;
    }
    if (args[i] === '-S') {
      const start = args[++i];
      const match = typeof start === 'string' ? /^-(\d+)$/.exec(start) : null;
      if (!match) {
        throw new Error('capture-pane only supports -S -<lines>');
      }
      lines = Math.max(1, Math.min(parseInt(match[1]!, 10), 10000));
      continue;
    }
    throw new Error('capture-pane only supports -p and optional -S -<lines>');
  }

  if (!sawPrint) {
    throw new Error('capture-pane currently requires -p');
  }
  return lines;
}

function parseTmuxResize(args: string[]): { width: number; height: number } {
  if (args.length !== 4) {
    throw new Error('resize-window requires -x <width> and -y <height>');
  }
  const xIdx = args.indexOf('-x');
  const yIdx = args.indexOf('-y');
  const width = xIdx !== -1 ? parseInt(args[xIdx + 1] ?? '', 10) : NaN;
  const height = yIdx !== -1 ? parseInt(args[yIdx + 1] ?? '', 10) : NaN;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('resize-window requires -x <width> and -y <height>');
  }
  return { width: Math.floor(width), height: Math.floor(height) };
}

route('POST', '/api/agents/:name/tmux', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ args?: string[] }>(req);
  const args = body?.args;
  if (!Array.isArray(args) || args.length === 0 || !args.every((arg: unknown) => typeof arg === 'string')) {
    json(res, 400, { error: 'args (string[]) required' }); return;
  }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!agent.proxyId) { json(res, 400, { error: `Agent "${name}" has no proxy` }); return; }

  const sessionName = agent.tmuxSession ?? `agent-${name}`;
  const [subcommand, ...rest] = args as string[];
  let result: ProxyResponse;

  try {
    switch (subcommand) {
      case 'send-keys':
        if (rest.length === 0) throw new Error('send-keys requires at least one key/token');
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'send_keys_raw',
          sessionName,
          keys: rest,
        });
        break;

      case 'capture-pane':
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'capture',
          sessionName,
          lines: parseTmuxCaptureLines(rest),
        });
        break;

      case 'display-message':
        if (rest.length !== 2 || rest[0] !== '-p' || !rest[1]) {
          throw new Error('display-message currently requires -p <format>');
        }
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'display_message',
          sessionName,
          format: rest[1],
        });
        break;

      case 'resize-window': {
        const { width, height } = parseTmuxResize(rest);
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'resize_pane',
          sessionName,
          width,
          height,
        });
        break;
      }

      case 'has-session':
        if (rest.length > 0) throw new Error('has-session does not take extra arguments');
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'has_session',
          sessionName,
        });
        break;

      case 'pane-activity':
        if (rest.length > 0) throw new Error('pane-activity does not take extra arguments');
        result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'pane_activity',
          sessionName,
        });
        break;

      default:
        throw new Error('supported tmux commands: send-keys, capture-pane, display-message, resize-window, has-session, pane-activity');
    }
  } catch (err) {
    json(res, 400, { error: (err as Error).message }); return;
  }

  if (!result.ok) { json(res, 500, { error: result.error }); return; }
  json(res, 200, { ok: true, data: result.data ?? null });
});

route('POST', '/api/agents/:name/type', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ text?: string; pressEnter?: boolean }>(req);
  const text = body?.text;
  if (typeof text !== 'string' || !text) { json(res, 400, { error: 'text required' }); return; }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!agent.proxyId) { json(res, 400, { error: `Agent "${name}" has no proxy` }); return; }

  const pressEnter = body?.pressEnter === true;
  const result = await ctx.proxyDispatch(agent.proxyId, {
    action: 'paste',
    sessionName: agent.tmuxSession ?? `agent-${name}`,
    text,
    pressEnter,
  });

  if (!result.ok) { json(res, 500, { error: result.error }); return; }
  json(res, 200, { ok: true });
});

route('POST', '/api/agents/:name/resize', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ width?: number; height?: number }>(req);
  const width = body?.width;
  const height = body?.height;
  if (typeof width !== 'number' || typeof height !== 'number' || width < 1 || height < 1) {
    json(res, 400, { error: 'width and height required (positive integers)' }); return;
  }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!agent.proxyId) { json(res, 400, { error: `Agent "${name}" has no proxy` }); return; }

  const result = await ctx.proxyDispatch(agent.proxyId, {
    action: 'resize_pane',
    sessionName: agent.tmuxSession ?? `agent-${name}`,
    width: Math.floor(width),
    height: Math.floor(height),
  });

  if (!result.ok) { json(res, 500, { error: result.error }); return; }
  json(res, 200, { ok: true });
});

route('POST', '/api/agents/:name/destroy', lifecycleRoute(destroyAgent, { broadcast: 'destroyed' }));

// ── Custom Buttons ──

route('POST', '/api/agents/:name/custom/:button', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const button = match.pathname.groups['button']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    await executeCustomButton(lifecycleCtx, name, button);
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

// ── Indicator Actions ──

route('POST', '/api/agents/:name/indicator/:indicator/:action', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const indicator = match.pathname.groups['indicator']!;
  const action = match.pathname.groups['action']!;

  try {
    const lifecycleCtx = makeLifecycleCtx(ctx);
    await executeIndicatorAction(lifecycleCtx, name, indicator, action);
    json(res, 200, { ok: true });
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

// ── Agent Reorder ──

route('POST', '/api/agents/reorder', async (req, res, _match, ctx) => {
  const body = await readJson<{ orders?: Array<{ name: string; sortOrder: number }> }>(req);
  const orders = body?.orders;
  if (!Array.isArray(orders) || !orders.every((o: unknown) =>
    typeof o === 'object' && o !== null && typeof (o as Record<string, unknown>)['name'] === 'string' && typeof (o as Record<string, unknown>)['sortOrder'] === 'number'
  )) {
    json(res, 400, { error: 'orders must be an array of {name, sortOrder}' });
    return;
  }
  ctx.db.batchUpdateSortOrder(orders);
  json(res, 200, { ok: true });
});

route('PATCH', '/api/agents/:name/group', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const body = await readJson<{ group?: string }>(req);
  const group = body?.group;
  if (typeof group !== 'string') { json(res, 400, { error: 'group (string) required' }); return; }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }

  // Update persona frontmatter on disk
  const personaPath = resolvePersonaPath(name);
  if (personaPath) {
    updateFrontmatterField(personaPath, 'group', group || null);
  }

  // Update DB (reuse the agent fetched above)
  ctx.db.updateAgentState(name, agent.state, agent.version, {
    agentGroup: group || null,
  });

  ctx.wss.broadcast(JSON.stringify({
    type: 'agent_update',
    agent: ctx.db.getAgent(name),
  }));

  json(res, 200, { ok: true });
});

// Seat / Gateway / OpenRouter switch. Takes effect on the agent's next launch; the
// session id is untouched, so a resume keeps the conversation.
route('POST', '/api/agents/:name/route/:target', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const target = match.pathname.groups['target']!;
  if (!isAgentRoute(target)) {
    json(res, 400, { error: `route must be one of: seat, ${OVERLAY_ROUTES.join(', ')}` }); return;
  }

  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (isOverlayRoute(target) && agent.engine !== 'claude') {
    json(res, 409, { error: `Only claude agents can use the ${target} route ("${name}" is ${agent.engine})` }); return;
  }
  if (isOverlayRoute(target) && !routeConfigured(target)) {
    json(res, 409, { error: `The ${target} route is not set up: ${target}-settings.json is missing from the config dir` }); return;
  }

  const route = isOverlayRoute(target) ? target : null;
  // Frontmatter first: persona sync re-reads it, so a DB-only change would be undone.
  const personaPath = resolvePersonaPath(name);
  if (personaPath) updateFrontmatterField(personaPath, 'route', route);
  // A route model names a model on one route only, so a switch drops it.
  const routeModel = route === agent.route ? agent.routeModel : null;
  if (personaPath && routeModel === null) updateFrontmatterField(personaPath, 'route_model', null);
  ctx.db.updateAgentState(name, agent.state, agent.version, { route, routeModel });
  ctx.db.logEvent(name, 'route_changed', undefined, { route: target });

  ctx.wss.broadcast(JSON.stringify({ type: 'agent_update', agent: ctx.db.getAgent(name) }));
  json(res, 200, { ok: true, route: target, appliesOn: 'next launch' });
});

// Models an operator may pick per agent on a route (the overlay's `models` list).
route('GET', '/api/routes/:route/models', async (_req, res, match) => {
  const target = match.pathname.groups['route']!;
  if (!isOverlayRoute(target)) { json(res, 400, { error: `route must be one of: ${OVERLAY_ROUTES.join(', ')}` }); return; }
  json(res, 200, { route: target, models: routeModels(target) });
});

// Per-agent model on an overlay route. Body: { model: string | null }; null goes back to the
// persona model. Only models listed in the route's overlay are accepted.
route('POST', '/api/agents/:name/route-model', async (req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const agent = ctx.db.getAgent(name);
  if (!agent) { json(res, 404, { error: `Agent "${name}" not found` }); return; }
  if (!isOverlayRoute(agent.route)) {
    json(res, 409, { error: `"${name}" is on the seat; switch it to a route before picking a route model` }); return;
  }
  let body: unknown;
  try { body = await readJson(req); } catch { json(res, 400, { error: 'body must be JSON: { "model": string | null }' }); return; }
  const model = (body as { model?: unknown } | null)?.model ?? null;
  if (model !== null && typeof model !== 'string') { json(res, 400, { error: 'model must be a string or null' }); return; }
  if (model !== null && !routeModels(agent.route).includes(model)) {
    json(res, 400, { error: `"${model}" is not in the ${agent.route} models list (${agent.route}-settings.json)` }); return;
  }

  const personaPath = resolvePersonaPath(name);
  if (personaPath) updateFrontmatterField(personaPath, 'route_model', model);
  ctx.db.updateAgentState(name, agent.state, agent.version, { routeModel: model });
  ctx.db.logEvent(name, 'route_model_changed', undefined, { route: agent.route, model });

  ctx.wss.broadcast(JSON.stringify({ type: 'agent_update', agent: ctx.db.getAgent(name) }));
  json(res, 200, { ok: true, model, appliesOn: 'next launch' });
});

// ── Orchestrator Control ──

route('POST', '/api/orchestrator/shutdown', async (_req, res, _match, ctx) => {
  const networkCtx = makeLifecycleCtx(ctx);
  const count = shutdownAgents(networkCtx);
  json(res, 200, { ok: true, suspended: count });
});

route('POST', '/api/orchestrator/restore', async (_req, res, _match, ctx) => {
  try {
    const networkCtx = makeLifecycleCtx(ctx);
    const count = await restoreAllAgents(networkCtx);
    json(res, 200, { ok: true, restored: count });
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

route('GET', '/api/engines/status', async (_req, res, _match, ctx) => {
  const agents = ctx.db.listAgents();
  const engines: Record<string, { configured: number; active: number; idle: number; failed: number; agents: string[] }> = {};
  for (const engine of ['claude', 'codex', 'opencode']) {
    const engineAgents = agents.filter(a => a.engine === engine);
    engines[engine] = {
      configured: engineAgents.length,
      active: engineAgents.filter(a => a.state === 'active').length,
      idle: engineAgents.filter(a => a.state === 'idle').length,
      failed: engineAgents.filter(a => a.state === 'failed').length,
      agents: engineAgents.map(a => a.name),
    };
  }
  const usage = ctx.usagePoller.getUsageData();
  json(res, 200, { engines, usage });
});

route('GET', '/api/voice/status', async (_req, res, _match, ctx) => {
  json(res, 200, { enabled: ctx.voiceEnabled });
});

// Fed by the host's status-line script, which receives the account's rate limits on every render.
route('POST', '/api/usage/status-line', async (req, res, _match, ctx) => {
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch (err) {
    return json(res, 400, { error: (err as Error).message });
  }
  if (!ctx.usagePoller.recordStatusLineRateLimits(body['rate_limits'])) {
    return json(res, 400, { error: 'rate_limits holds no valid five_hour or seven_day window' });
  }
  json(res, 200, { ok: true, usage: ctx.usagePoller.getUsageData() });
});

route('POST', '/api/engines/poll', async (_req, res, _match, ctx) => {
  try {
    await ctx.usagePoller.pollNow();
    const usage = ctx.usagePoller.getUsageData();
    json(res, 200, { ok: true, usage });
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

route('GET', '/api/orchestrator/status', async (_req, res, _match, ctx) => {
  const agents = ctx.db.listAgents();
  const proxies = ctx.db.listProxies();
  const stats = {
    totalAgents: agents.length,
    byState: {} as Record<string, number>,
    totalProxies: proxies.length,
  };
  for (const a of agents) {
    stats.byState[a.state] = (stats.byState[a.state] ?? 0) + 1;
  }
  json(res, 200, stats);
});

// ── Reminders ──

// ── Decisions ──
// Agents raise a decision instead of burying a question in a report; the operator answers
// it from one list and the answer arrives back as an ordinary dashboard message.

const DECISION_KEY_RE = /^[A-Za-z0-9]{1,8}$/;

route('POST', '/api/decisions', async (req, res, _match, ctx) => {
  const body = await readJson<{
    agentName?: unknown; topic?: unknown; question?: unknown; options?: unknown; recommended?: unknown; blocking?: unknown;
  }>(req);
  if (typeof body.agentName !== 'string' || !body.agentName) return json(res, 400, { error: 'agentName required' });
  if (typeof body.topic !== 'string' || !body.topic.trim() || body.topic.length > 80) {
    return json(res, 400, { error: 'topic required, at most 80 characters' });
  }
  if (typeof body.question !== 'string' || !body.question.trim() || body.question.length > 2000) {
    return json(res, 400, { error: 'question required, at most 2000 characters' });
  }
  const rawOptions = body.options === undefined ? [] : body.options;
  if (!Array.isArray(rawOptions) || rawOptions.length > 8) return json(res, 400, { error: 'options must be a list of at most 8' });
  const options: DecisionOption[] = [];
  for (const o of rawOptions) {
    const key = (o as { key?: unknown })?.key;
    const label = (o as { label?: unknown })?.label;
    if (typeof key !== 'string' || !DECISION_KEY_RE.test(key)) return json(res, 400, { error: 'each option key must be 1-8 letters or digits' });
    if (typeof label !== 'string' || !label.trim() || label.length > 300) return json(res, 400, { error: `option "${key}" needs a label of at most 300 characters` });
    if (options.some((x) => x.key === key)) return json(res, 400, { error: `duplicate option key "${key}"` });
    const steps = (o as { steps?: unknown })?.steps;
    if (steps !== undefined && steps !== null) {
      if (typeof steps !== 'string' || !steps.trim() || steps.length > 500) {
        return json(res, 400, { error: `option "${key}" steps must be at most 500 characters` });
      }
    }
    options.push({ key, label: sanitizeMessage(label), steps: steps ? sanitizeMessage(steps.trim()) : null });
  }
  let recommended: string | null = null;
  if (body.recommended !== undefined && body.recommended !== null) {
    if (typeof body.recommended !== 'string' || !options.some((o) => o.key === body.recommended)) {
      return json(res, 400, { error: 'recommended must be one of the option keys' });
    }
    recommended = body.recommended;
  }
  const agent = ctx.db.getAgent(body.agentName);
  if (!agent) return json(res, 404, { error: `Agent "${body.agentName}" not found` });

  const decision = ctx.db.createDecision({
    agentName: body.agentName,
    topic: body.topic.trim(),
    question: sanitizeMessage(body.question),
    options,
    recommended,
    blocking: body.blocking === true,
  });

  // Also show it in the agent's thread, so the conversation history stays complete.
  const summary = `[decision #${decision.id}${decision.blocking ? ', blocking' : ''}] ${decision.question}` +
    decision.options.map((o) => `\n  (${o.key}) ${o.label}${o.key === decision.recommended ? '  ← recommended' : ''}`).join('');
  const msg = ctx.db.addDashboardMessage(decision.agentName, 'from_agent', summary, { topic: decision.topic });
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg }));

  broadcastDecisionUpdate(ctx);
  json(res, 201, decision);
});

route('GET', '/api/decisions', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const status = url.searchParams.get('status') ?? 'open';
  if (!['open', 'answered', 'withdrawn', 'all'].includes(status)) return json(res, 400, { error: 'invalid status' });
  const agent = url.searchParams.get('agent') ?? undefined;
  json(res, 200, ctx.db.listDecisions({ status: status as 'open', agentName: agent }));
});

// Any agent may read any one decision, so a lead can point a specialist at "#N".
route('GET', '/api/decisions/:id', async (_req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid decision ID' });
  const decision = ctx.db.getDecision(id);
  if (!decision) return json(res, 404, { error: `No decision #${id}` });
  json(res, 200, decision);
});

route('POST', '/api/decisions/:id/answer', async (req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid decision ID' });
  const body = await readJson<{ choice?: unknown; text?: unknown }>(req);
  const existing = ctx.db.getDecision(id);
  if (!existing) return json(res, 404, { error: 'Decision not found' });
  if (existing.status !== 'open') return json(res, 409, { error: `Decision is already ${existing.status}` });

  let chosen: DecisionOption | undefined;
  if (body.choice !== undefined && body.choice !== null) {
    chosen = existing.options.find((o) => o.key === body.choice);
    if (!chosen) return json(res, 400, { error: 'choice must be one of the option keys' });
  }
  const text = typeof body.text === 'string' ? sanitizeMessage(body.text.trim()) : '';
  if (!chosen && !text) return json(res, 400, { error: 'choose an option or write a reply' });

  const answer = [chosen ? `(${chosen.key}) ${chosen.label}` : '', text].filter(Boolean).join(' — ');
  const closed = ctx.db.closeDecision(id, 'answered', answer);
  if (!closed) return json(res, 409, { error: 'Decision was answered elsewhere just now' });

  // An option that carries steps is an action for the operator: choosing it opens a to-do
  // item carrying them, and marking that done tells this agent. Keep it out of the reply
  // when the answer is only text or a plain choice.
  let todo = null;
  if (chosen?.steps) {
    todo = ctx.db.createTodo({
      agentName: closed.agentName,
      title: chosen.label,
      steps: chosen.steps,
      decisionId: closed.id,
      topic: closed.topic,
    });
    broadcastTodosChange(ctx);
  }
  const reply = `DECISION #${closed.id} answered: ${answer}\n(Your question: ${closed.question})` +
    (todo ? `\n(A to-do item #${todo.id} opened for the operator: ${chosen!.label}; you will be told when it is done.)` : '');
  enqueueAndDeliver(ctx, {
    agentName: closed.agentName,
    displayMessage: reply,
    envelope: buildReplyEnvelope('dashboard', closed.topic, reply),
    topic: closed.topic,
    sourceAgent: 'dashboard',
    targetAgent: closed.agentName,
    queueSourceAgent: null,
  });
  broadcastDecisionUpdate(ctx);
  json(res, 200, closed);
});

route('POST', '/api/decisions/:id/withdraw', async (req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid decision ID' });
  const body = await readJson<{ agentName?: unknown }>(req);
  const existing = ctx.db.getDecision(id);
  if (!existing) return json(res, 404, { error: 'Decision not found' });
  if (body.agentName !== existing.agentName) return json(res, 403, { error: 'only the agent that raised a decision can withdraw it' });
  const closed = ctx.db.closeDecision(id, 'withdrawn', null);
  if (!closed) return json(res, 409, { error: `Decision is already ${existing.status}` });
  broadcastDecisionUpdate(ctx);
  json(res, 200, closed);
});

// ── Updates ──
// Finished work (a page, a PR, a report) an agent hands to the operator as a link. Nothing to
// answer: the operator opens it from one list and marks it done.

function optionalText(value: unknown, max: number): string | null | false {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) return false;
  return value.trim() ? sanitizeMessage(value.trim()) : null;
}

route('POST', '/api/updates', async (req, res, _match, ctx) => {
  const body = await readJson<{
    agent?: unknown; agentName?: unknown; title?: unknown; summary?: unknown; link?: unknown; topic?: unknown;
  }>(req);
  const agentName = body.agent ?? body.agentName;
  if (typeof agentName !== 'string' || !agentName) return json(res, 400, { error: 'agent required' });
  if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) {
    return json(res, 400, { error: 'title required, at most 200 characters' });
  }
  const summary = optionalText(body.summary, 500);
  if (summary === false) return json(res, 400, { error: 'summary must be one line of at most 500 characters' });
  if (summary && summary.includes('\n')) return json(res, 400, { error: 'summary must be one line of at most 500 characters' });
  const topic = optionalText(body.topic, 80);
  if (topic === false) return json(res, 400, { error: 'topic must be at most 80 characters' });
  const linkError = updateLinkError(body.link);
  if (linkError) return json(res, 400, { error: linkError });
  if (!ctx.db.getAgent(agentName)) return json(res, 404, { error: `Agent "${agentName}" not found` });

  const update = ctx.db.createUpdate({
    agentName,
    title: sanitizeMessage(body.title.trim()),
    summary,
    link: (body.link as string).trim(),
    topic,
  });

  // Also show it in the agent's thread, so the conversation history stays complete.
  const line = `[update #${update.id}] ${update.title}\n${update.link}${update.summary ? `\n${update.summary}` : ''}`;
  const msg = ctx.db.addDashboardMessage(update.agentName, 'from_agent', line, update.topic ? { topic: update.topic } : undefined);
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg }));

  broadcastUpdatesChange(ctx);
  json(res, 201, update);
});

route('GET', '/api/updates', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const status = url.searchParams.get('status') ?? 'open';
  if (!['open', 'done', 'all'].includes(status)) return json(res, 400, { error: 'status must be open, done or all' });
  const agent = url.searchParams.get('agent');
  json(res, 200, ctx.db.listUpdates({ status: status as 'open', ...(agent ? { agentName: agent } : {}) }));
});

function updateIdFrom(match: URLPatternResult): number | null {
  const raw = match.pathname.groups['id'] ?? '';
  return /^\d+$/.test(raw) ? parseInt(raw, 10) : null;
}

route('POST', '/api/updates/:id/seen', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid update ID' });
  if (!ctx.db.getUpdate(id)) return json(res, 404, { error: 'Update not found' });
  // Seeing it twice is not an error, and only the first time changes anything worth broadcasting.
  if (ctx.db.markUpdateSeen(id)) broadcastUpdatesChange(ctx);
  json(res, 200, ctx.db.getUpdate(id));
});

route('POST', '/api/updates/:id/done', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid update ID' });
  const existing = ctx.db.getUpdate(id);
  if (!existing) return json(res, 404, { error: 'Update not found' });
  const done = ctx.db.markUpdateDone(id);
  if (!done) return json(res, 409, { error: 'Update is already done' });
  broadcastUpdatesChange(ctx);
  json(res, 200, done);
});

route('POST', '/api/updates/:id/reopen', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid update ID' });
  const existing = ctx.db.getUpdate(id);
  if (!existing) return json(res, 404, { error: 'Update not found' });
  const reopened = ctx.db.reopenUpdate(id);
  if (!reopened) return json(res, 409, { error: 'Update is already open' });
  broadcastUpdatesChange(ctx);
  json(res, 200, reopened);
});

// ── To-dos ──
// Actions for the operator that came out of a decision. An option with steps opens one when it
// is chosen; marking it done notifies the raising agent on the decision's topic.

route('GET', '/api/todos', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const status = url.searchParams.get('status') ?? 'open';
  if (!['open', 'done', 'dismissed', 'closed', 'all'].includes(status)) return json(res, 400, { error: 'status must be open, done, dismissed, closed or all' });
  json(res, 200, ctx.db.listTodos({ status: status as TodoStatus | 'closed' | 'all' }));
});

// Read-only: who owes what across the ticket files, plus what waits on the operator.
function currentBoard(ctx: RouteContext) {
  const now = new Date();
  return buildBoard({
    ticketsDir: ctx.ticketsDir ?? null,
    agents: ctx.db.listAgents().map((a) => a.name),
    decisions: ctx.db.listDecisions({ status: 'open' }),
    todos: ctx.db.listTodos({ status: 'open' }),
    hiddenNext5: ctx.db.hiddenNext5Keys(now.toISOString()),
    now,
  });
}

route('GET', '/api/board', async (_req, res, _match, ctx) => {
  json(res, 200, currentBoard(ctx));
});

// The operator's Drop / Defer on a Next 5 item. Drop hides it for good and tells the agent that wrote
// the list, which owns removing the item behind it; Defer hides it for a day so the next one moves up.
route('POST', '/api/board/next5', async (req, res, _match, ctx) => {
  const body = await readJson<{ key?: unknown; action?: unknown }>(req);
  if (body.action !== 'drop' && body.action !== 'defer') return json(res, 400, { error: 'action must be drop or defer' });
  if (typeof body.key !== 'string' || !body.key.trim() || body.key.length > 120) return json(res, 400, { error: 'key is required (max 120 chars)' });
  const key = body.key.trim().toLowerCase();
  const next5 = currentBoard(ctx).next5;
  const item = next5?.items.find((i) => i.key === key);
  if (!item) return json(res, 404, { error: 'That item is not in the current Next 5' });
  const hiddenUntil = body.action === 'defer' ? new Date(Date.now() + NEXT5_DEFER_MS).toISOString() : null;
  ctx.db.recordNext5Action(key, body.action, item.text, hiddenUntil);
  if (body.action === 'drop') {
    const lead = next5?.by && ctx.db.getAgent(next5.by) ? next5.by : NEXT5_DEFAULT_LEAD;
    const topic = 'board-next5';
    const reply = `NEXT 5 DROPPED by the operator: "${item.text}" [${key}]. Withdraw, close or delete the item behind it (decision, to-do or owed line), or tell the operator why it should stay.`;
    enqueueAndDeliver(ctx, {
      agentName: lead,
      displayMessage: reply,
      envelope: buildReplyEnvelope('dashboard', topic, reply),
      topic,
      sourceAgent: 'dashboard',
      targetAgent: lead,
      queueSourceAgent: null,
    });
  }
  json(res, 200, currentBoard(ctx));
});

route('POST', '/api/todos/:id/done', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid to-do ID' });
  const existing = ctx.db.getTodo(id);
  if (!existing) return json(res, 404, { error: 'To-do not found' });
  const done = ctx.db.markTodoDone(id);
  if (!done) return json(res, 409, { error: 'To-do is already done' });
  // Tell the agent that raised the decision, so it learns its action happened without asking.
  const topic = done.topic ?? 'general';
  const reply = `TO-DO #${done.id} done: ${done.title}${done.decisionId ? ` (from decision #${done.decisionId})` : ''}`;
  enqueueAndDeliver(ctx, {
    agentName: done.agentName,
    displayMessage: reply,
    envelope: buildReplyEnvelope('dashboard', topic, reply),
    topic,
    sourceAgent: 'dashboard',
    targetAgent: done.agentName,
    queueSourceAgent: null,
  });
  broadcastTodosChange(ctx);
  json(res, 200, done);
});

// Closes a to-do that went stale without telling the agent it was done, since it was not.
route('POST', '/api/todos/:id/dismiss', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid to-do ID' });
  const existing = ctx.db.getTodo(id);
  if (!existing) return json(res, 404, { error: 'To-do not found' });
  const dismissed = ctx.db.dismissTodo(id);
  if (!dismissed) return json(res, 409, { error: 'To-do is not open' });
  broadcastTodosChange(ctx);
  json(res, 200, dismissed);
});

route('POST', '/api/todos/:id/reopen', async (_req, res, match, ctx) => {
  const id = updateIdFrom(match);
  if (id === null) return json(res, 400, { error: 'Invalid to-do ID' });
  const existing = ctx.db.getTodo(id);
  if (!existing) return json(res, 404, { error: 'To-do not found' });
  const reopened = ctx.db.reopenTodo(id);
  if (!reopened) return json(res, 409, { error: 'To-do is already open' });
  broadcastTodosChange(ctx);
  json(res, 200, reopened);
});

route('POST', '/api/reminders', async (req, res, _match, ctx) => {
  const body = await readJson<{
    agentName?: string;
    prompt?: string;
    cadenceMinutes?: number;
    createdBy?: string;
    skipIfActive?: boolean;
  }>(req);
  if (!body.agentName || typeof body.agentName !== 'string') {
    return json(res, 400, { error: 'agentName required' });
  }
  if (!body.prompt || typeof body.prompt !== 'string') {
    return json(res, 400, { error: 'prompt required' });
  }
  if (typeof body.cadenceMinutes !== 'number' || body.cadenceMinutes < 5) {
    return json(res, 400, { error: 'cadenceMinutes must be >= 5' });
  }

  const agent = ctx.db.getAgent(body.agentName);
  if (!agent) return json(res, 404, { error: `Agent "${body.agentName}" not found` });

  const reminder = ctx.db.createReminder({
    agentName: body.agentName,
    createdBy: body.createdBy,
    prompt: body.prompt,
    cadenceMinutes: body.cadenceMinutes,
    skipIfActive: typeof body.skipIfActive === 'boolean' ? body.skipIfActive : undefined,
  });

  broadcastReminderUpdate(ctx);
  json(res, 201, reminder);
});

route('GET', '/api/reminders', async (req, res, _match, ctx) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);
  const agent = url.searchParams.get('agent') ?? undefined;
  const reminders = ctx.db.listReminders(agent);
  json(res, 200, reminders);
});

route('POST', '/api/reminders/:id/complete', async (_req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid reminder ID' });

  const reminder = ctx.db.getReminder(id);
  if (!reminder) return json(res, 404, { error: 'Reminder not found' });

  // `done` stops the reminder. Reminders recur on their own cadence, so there is no queue to promote.
  ctx.db.deleteReminder(id);

  broadcastReminderUpdate(ctx);
  json(res, 200, { ok: true, deleted: id });
});

route('PATCH', '/api/reminders/:id', async (req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid reminder ID' });

  const body = await readJson<{ prompt?: string; cadenceMinutes?: number; skipIfActive?: boolean }>(req);
  const opts: { prompt?: string; cadenceMinutes?: number; skipIfActive?: boolean } = {};
  if (typeof body.prompt === 'string') opts.prompt = body.prompt;
  if (typeof body.cadenceMinutes === 'number') opts.cadenceMinutes = body.cadenceMinutes;
  if (typeof body.skipIfActive === 'boolean') opts.skipIfActive = body.skipIfActive;

  try {
    const updated = ctx.db.updateReminder(id, opts);
    if (!updated) return json(res, 404, { error: 'Reminder not found' });
    broadcastReminderUpdate(ctx);
    json(res, 200, updated);
  } catch (err) {
    json(res, 400, { error: (err as Error).message });
  }
});

route('DELETE', '/api/reminders/:id', async (_req, res, match, ctx) => {
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid reminder ID' });

  ctx.db.deleteReminder(id);
  broadcastReminderUpdate(ctx);
  json(res, 200, { ok: true });
});

route('POST', '/api/reminders/swap', async (req, res, _match, ctx) => {
  const body = await readJson<{ a?: number; b?: number; id1?: number; id2?: number }>(req);
  // Accept both { a, b } (dashboard) and { id1, id2 } (API) field names
  const id1 = typeof body.a === 'number' ? body.a : body.id1;
  const id2 = typeof body.b === 'number' ? body.b : body.id2;
  if (typeof id1 !== 'number' || typeof id2 !== 'number') {
    return json(res, 400, { error: 'id1/id2 (or a/b) required' });
  }

  const ok = ctx.db.swapReminderOrder(id1, id2);
  if (!ok) return json(res, 400, { error: 'Swap failed — reminders must exist and belong to same agent' });

  broadcastReminderUpdate(ctx);
  json(res, 200, { ok: true });
});

// ── Jobs (JJ — recurring cron-scheduled prompts) ──

function broadcastJobUpdate(ctx: RouteContext): void {
  const jobs = ctx.db.listJobs();
  ctx.wss.broadcast(JSON.stringify({ type: 'job_update', jobs }));
}

route('POST', '/api/jobs', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const body = await readJson<{
    agentName?: string;
    createdBy?: string;
    prompt?: string;
    cronExpr?: string;
    skipIfActive?: boolean;
  }>(req);

  if (!body.agentName || typeof body.agentName !== 'string') {
    return json(res, 400, { error: 'agentName required' });
  }
  if (!body.prompt || typeof body.prompt !== 'string') {
    return json(res, 400, { error: 'prompt required' });
  }
  if (!body.cronExpr || typeof body.cronExpr !== 'string') {
    return json(res, 400, { error: 'cronExpr required' });
  }

  // Validate cron + compute next fire BEFORE insert so we never persist a bad cron.
  let nextIso: string;
  try {
    parseCron(body.cronExpr);
    nextIso = cronNextFireAt(body.cronExpr, new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  } catch (e) {
    return json(res, 400, { error: `Invalid cronExpr: ${(e as Error).message}` });
  }

  // Verify the target agent exists
  if (!ctx.db.getAgent(body.agentName)) {
    return json(res, 400, { error: `Agent '${body.agentName}' does not exist` });
  }

  const job = ctx.db.createJob({
    agentName: body.agentName,
    createdBy: body.createdBy ?? undefined,
    prompt: body.prompt,
    cronExpr: body.cronExpr,
    nextFireAt: nextIso,
    skipIfActive: body.skipIfActive !== false,
  });

  broadcastJobUpdate(ctx);
  json(res, 201, job);
});

route('GET', '/api/jobs', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const url = new URL(req.url ?? '', 'http://localhost');
  const agent = url.searchParams.get('agent') ?? undefined;
  const jobs = ctx.db.listJobs(agent);
  json(res, 200, jobs);
});

route('PATCH', '/api/jobs/:id', async (req, res, match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid job ID' });

  const existing = ctx.db.getJob(id);
  if (!existing) return json(res, 404, { error: 'Job not found' });

  const body = await readJson<{
    status?: 'active' | 'paused';
    cronExpr?: string;
    prompt?: string;
  }>(req);

  // status change (pause/resume) — recompute next_fire_at on resume
  if (body.status && body.status !== existing.status) {
    if (body.status !== 'active' && body.status !== 'paused') {
      return json(res, 400, { error: 'status must be active or paused' });
    }
    ctx.db.updateJobStatus(id, body.status);
    if (body.status === 'active') {
      try {
        const nextIso = cronNextFireAt(existing.cronExpr, new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
        ctx.db.updateJobSchedule(id, { nextFireAt: nextIso });
      } catch (e) {
        return json(res, 400, { error: `Cannot resume — invalid cron: ${(e as Error).message}` });
      }
    }
  }

  // cron / prompt change — validate then update
  const updates: { cronExpr?: string; prompt?: string; nextFireAt?: string } = {};
  if (body.cronExpr !== undefined && body.cronExpr !== existing.cronExpr) {
    try {
      const nextIso = cronNextFireAt(body.cronExpr, new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
      updates.cronExpr = body.cronExpr;
      updates.nextFireAt = nextIso;
    } catch (e) {
      return json(res, 400, { error: `Invalid cronExpr: ${(e as Error).message}` });
    }
  }
  if (body.prompt !== undefined) {
    updates.prompt = body.prompt;
  }
  if (Object.keys(updates).length > 0) {
    ctx.db.updateJobSchedule(id, updates);
  }

  broadcastJobUpdate(ctx);
  json(res, 200, ctx.db.getJob(id));
});

route('DELETE', '/api/jobs/:id', async (req, res, match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const id = parseInt(match.pathname.groups['id']!, 10);
  if (isNaN(id)) return json(res, 400, { error: 'Invalid job ID' });

  const ok = ctx.db.deleteJob(id);
  if (!ok) return json(res, 404, { error: 'Job not found' });

  broadcastJobUpdate(ctx);
  json(res, 200, { ok: true });
});

// ── Accounts ──

route('GET', '/api/accounts', async (_req, res, _match, ctx) => {
  const accounts = ctx.accountStore.list();
  json(res, 200, accounts);
});

route('POST', '/api/accounts', async (req, res, _match, ctx) => {
  const body = await readBody(req);
  const name = body?.name;
  if (typeof name !== 'string' || name.length === 0) {
    return json(res, 400, { error: 'name is required' });
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    return json(res, 400, { error: 'name must be alphanumeric with dashes/underscores' });
  }
  try {
    const account = ctx.accountStore.registerFromCurrent(name);
    json(res, 201, account);
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

route('DELETE', '/api/accounts/:name', async (_req, res, match, ctx) => {
  const name = match.pathname.groups['name']!;
  const removed = ctx.accountStore.remove(name);
  if (!removed) return json(res, 404, { error: 'Account not found' });
  json(res, 200, { ok: true, deleted: name });
});

// ── Telegram routes admin ──
//
// Telegram auto-forward (PR #37) records ephemeral routes in an in-memory map
// when the operator sends a Telegram inbound. Each route auto-expires after
// TELEGRAM_ROUTE_TTL_MS (default 30 min). These admin endpoints let the
// operator inspect active routes and clear them manually — useful when
// they've moved from Telegram back to the dashboard but the 30-min TTL is
// still firing auto-forwards on agent replies. Cause-of-existence:
// 2026-06-12 incident where every Telegram complaint refreshed the TTL,
// extending the noise loop indefinitely.
//
//   GET    /api/telegram/routes          — list active routes
//   DELETE /api/telegram/routes          — clear all routes (operator at dashboard)
//   DELETE /api/telegram/routes/:agent   — clear one agent's route

route('GET', '/api/telegram/routes', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  json(res, 200, { routes: listTelegramRoutes() });
});

route('DELETE', '/api/telegram/routes', async (req, res, _match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const before = listTelegramRoutes().length;
  _resetTelegramRoutes();
  json(res, 200, { cleared: before });
});

route('DELETE', '/api/telegram/routes/:agent', async (req, res, match, ctx) => {
  if (!authorize(ctx.orchestratorSecret, req)) return json(res, 401, { error: 'Unauthorized' });
  const agent = match.pathname.groups['agent']!;
  const cleared = clearTelegramRoute(agent);
  json(res, 200, { cleared, agent });
});

// ── Notify ──

/** An agent's notifications go to its own chat when it has one, otherwise to the oldest chat, which is the main one. */
function notifyDestinations(enabled: DestinationRecord[], agent: string | undefined): DestinationRecord[] {
  const telegram = enabled.filter((d) => d.type === 'telegram');
  const own = agent ? telegram.filter((d) => d.config['defaultAgent'] === agent) : [];
  return own.length > 0 ? own : telegram.slice(0, 1);
}

route('POST', '/api/notify', async (req, res, _match, ctx) => {
  const body = await readJson<{ agent?: string; message?: string; priority?: string; afterReply?: boolean; sentTo?: string }>(req);
  const agent = body.agent;
  const message = body.message;
  const priority = body.priority ?? 'normal';
  if (!message) return json(res, 400, { error: 'message required' });

  // `afterReply` means the same text was just posted to /api/dashboard/reply,
  // which already auto-forwarded it to the agent's active Telegram chat.
  // Sending it there again would deliver every message twice.
  const forwardedRoute = body.afterReply === true && agent ? getActiveTelegramRoute(agent) : null;

  // Generate a correlation id so log lines for this notification's destinations
  // can be threaded together. Returned in the response so callers can correlate
  // an upstream user action to a downstream Telegram drop. See brain backlog H1.
  const notifyId = randomUUID();

  const enabled = ctx.db.listDestinations().filter(d => d.enabled);
  const alreadyForwarded = forwardedRoute !== null && enabled.some((d) =>
    d.type === 'telegram' && d.name === forwardedRoute.destName && String(d.config['chatId']) === String(forwardedRoute.chatId));
  if (alreadyForwarded) {
    console.log(`[notify] notify_id=${notifyId} skipped dest=${forwardedRoute.destName} reason=already_forwarded_by_reply`);
  }
  // `sentTo` names the chat the caller just posted this text to itself.
  const alreadySent = enabled.some((d) => d.type === 'telegram' && d.name === body.sentTo);
  if (alreadySent) {
    console.log(`[notify] notify_id=${notifyId} skipped dest=${body.sentTo} reason=already_sent_by_caller`);
  }
  const destinations = alreadyForwarded || alreadySent ? [] : notifyDestinations(enabled, agent);
  console.log(`[notify] notify_id=${notifyId} agent=${agent ?? '<none>'} priority=${priority} destinations=${destinations.map((d) => d.name).join(',') || '<none>'} bytes=${message.length}`);

  let sent = 0;
  let attempted = 0;

  for (const dest of destinations) {
    const text = agent ? `[${agent}] ${message}` : message;
    try {
      const botToken = dest.config['botToken'] as string;
      const chatId = dest.config['chatId'] as string;
      attempted++;
      const ok = await ctx.telegramDispatcher.send(botToken, chatId, text, notifyId);
      if (ok) sent++;
    } catch (err) {
      // best-effort per destination; surface the failure for diagnosis instead
      // of swallowing silently the way the pre-H1 path did.
      console.error(`[notify] notify_id=${notifyId} destination_error dest=${dest.name} error=${(err as Error).message}`);
    }
  }

  console.log(`[notify] notify_id=${notifyId} summary attempted=${attempted} delivered=${sent} dropped=${attempted - sent}`);

  // Broadcast to dashboard for browser notifications.
  ctx.wss.broadcast(JSON.stringify({
    type: 'notification',
    agent: agent ?? null,
    message,
    priority,
    notifyId,
  }));

  json(res, 200, { ok: true, sent, attempted, notifyId });
});

  return routes;
}

// ── Rate Limiter ──

const RATE_LIMIT_WINDOW_MS = parseInt(process.env['RATE_LIMIT_WINDOW_MS'] ?? '60000', 10);   // 1 minute
const RATE_LIMIT_MAX = parseInt(process.env['RATE_LIMIT_MAX'] ?? '120', 10);                  // 120 requests/min for POST
const RATE_LIMIT_UPLOAD_MAX = parseInt(process.env['RATE_LIMIT_UPLOAD_MAX'] ?? '30', 10);     // 30 uploads/min

type RateBucket = { timestamps: number[]; };
const rateBuckets = new Map<string, RateBucket>();

// Clean up stale buckets every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
  for (const [key, bucket] of rateBuckets) {
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    if (bucket.timestamps.length === 0) rateBuckets.delete(key);
  }
}, 5 * 60_000).unref();

function checkRateLimit(ip: string, limit: number): boolean {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  let bucket = rateBuckets.get(ip);
  if (!bucket) {
    bucket = { timestamps: [] };
    rateBuckets.set(ip, bucket);
  }
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  if (bucket.timestamps.length >= limit) return false;
  bucket.timestamps.push(now);
  return true;
}

// ── Route Matcher ──

export const SLOW_REQUEST_MS = 1000;

/**
 * 401 for a route people reach by clicking a link. A browser gets a page that
 * says how to fix it (the dashboard re-sets the auth cookie when it loads);
 * anything that didn't ask for HTML keeps the JSON error.
 */
function unauthorizedLink(req: IncomingMessage, res: ServerResponse): void {
  if (!String(req.headers.accept ?? '').includes('text/html')) {
    json(res, 401, { error: 'Unauthorized' });
    return;
  }
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><title>Not signed in</title>'
    + '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">'
    + '<h1>Not signed in</h1><p>This page signs you in with a cookie that the dashboard sets. '
    + 'Open or reload the dashboard, then try this link again.</p>'
    + '<p><a href="/dashboard">Reload the dashboard</a></p></body>');
}

export type RouterOptions = {
  slowRequestMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

export function createRouter(ctx: RouteContext, opts: RouterOptions = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const routes = buildRoutes();
  const now = opts.now ?? Date.now;
  const slowMs = opts.slowRequestMs ?? SLOW_REQUEST_MS;

  return async (req, res) => {
    const startedAt = now();
    res.once('close', () => logIfSlow(req.method, req.url, startedAt, now(), slowMs, opts.log));
    const url = new URL(req.url!, `http://${req.headers.host}`);

    // Reads need the token too, except the few that must answer before the
    // dashboard has one: the health probe, the dashboard shell and its assets, the docs.
    if ((req.method === 'GET' || req.method === 'HEAD') && !isPublicRead(url.pathname)
        && !authorize(ctx.orchestratorSecret, req)) {
      unauthorizedLink(req, res);
      return;
    }

    // Auth: state-mutating methods require Bearer token
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      if (!authorize(ctx.orchestratorSecret, req)) {
        json(res, 401, { error: 'Unauthorized' });
        return;
      }

      // Rate limiting for POST/DELETE — applied after auth to avoid wasting
      // rate limit tokens on unauthenticated requests
      const clientIp = req.socket.remoteAddress ?? 'unknown';
      const isUpload = url.pathname === '/api/dashboard/upload';
      const limit = isUpload ? RATE_LIMIT_UPLOAD_MAX : RATE_LIMIT_MAX;
      const bucketKey = isUpload ? `upload:${clientIp}` : `post:${clientIp}`;
      if (!checkRateLimit(bucketKey, limit)) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)),
        });
        res.end(JSON.stringify({ error: 'Too many requests' }));
        return;
      }
    }

    for (const route of routes) {
      if (req.method !== route.method) continue;
      const match = route.pattern.exec(url);
      if (match) {
        try {
          await route.handler(req, res, match, ctx);
        } catch (err) {
          const message = (err as Error).message;
          if (!res.headersSent) {
            // Return 400 for client errors (invalid JSON, oversized body)
            if (message === 'Invalid JSON body' || message === 'Request body too large') {
              json(res, 400, { error: message });
            } else {
              console.error(`[route error] ${req.method} ${req.url}:`, err);
              json(res, 500, { error: 'Internal server error' });
            }
          }
        }
        return;
      }
    }

    json(res, 404, { error: 'Not found' });
  };
}

const PUBLIC_READ_PATHS = new Set(['/api/orchestrator/status', '/dashboard', '/dashboard/', '/docs']);

/** Read paths served without the token. Everything else needs Bearer or the dashboard cookie. */
export function isPublicRead(pathname: string): boolean {
  return PUBLIC_READ_PATHS.has(pathname)
    || pathname.startsWith('/dashboard/assets/')
    || pathname.startsWith('/docs/');
}

function authorize(secret: string | null, req: IncomingMessage): boolean {
  if (!secret) return true; // dev mode — no auth

  // Bearer header path — used by curl, agents, and dashboard fetch() calls.
  const header = req.headers['authorization'];
  if (typeof header === 'string') {
    const spaceIdx = header.indexOf(' ');
    if (spaceIdx !== -1) {
      const scheme = header.slice(0, spaceIdx);
      const token = header.slice(spaceIdx + 1);
      if (scheme === 'Bearer' && token.length === secret.length &&
          timingSafeEqual(Buffer.from(token), Buffer.from(secret))) {
        return true;
      }
    }
  }

  // Cookie fallback — used by browser-direct navigation (e.g. clicking a link
  // to /scratch or /pages from the dashboard, where the browser can't add a
  // bearer header). The dashboard sets `conductor_token` from its localStorage
  // copy of the secret; same value, same timing-safe comparison.
  const cookieHeader = req.headers['cookie'];
  if (typeof cookieHeader === 'string') {
    const cookieToken = parseCookieToken(cookieHeader);
    if (cookieToken && cookieToken.length === secret.length &&
        timingSafeEqual(Buffer.from(cookieToken), Buffer.from(secret))) {
      return true;
    }
  }

  return false;
}

/** Extract the `conductor_token` value from a Cookie header. Returns null if
 *  absent or malformed. Tolerates standard `k=v; k2=v2; ...` formatting. */
function parseCookieToken(cookieHeader: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === 'conductor_token') return part.slice(eq + 1).trim();
  }
  return null;
}

// ── Helpers ──

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 1_048_576; // 1 MB

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalLength = 0;
  for await (const chunk of req) {
    totalLength += (chunk as Buffer).length;
    if (totalLength > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf-8');
  if (!text) return {};
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function broadcastAgentUpdate(ctx: RouteContext, agentName: string): void {
  const agent = ctx.db.getAgent(agentName);
  if (agent) {
    ctx.wss.broadcast(JSON.stringify({ type: 'agent_update', agent }));
  }
}

/** Insert a lifecycle event as a system message in the agent's chat thread and broadcast it. */
function broadcastLifecycleEvent(ctx: RouteContext, agentName: string, label: string): void {
  const msg = ctx.db.addDashboardMessage(agentName, 'from_agent', `[system] ${label}`, {
    topic: 'lifecycle',
    sourceAgent: 'system',
  });
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg }));
}

function validateAgentName(name: string): string | null {
  if (typeof name !== 'string') return 'name must be a string';
  if (!NAME_RE.test(name)) return 'name must be 1-63 chars, start with alphanumeric, contain only [a-zA-Z0-9_-]';
  return null;
}

function replyHint(from: string, topic: string): string {
  return `reply with collab send ${from} --topic ${topic}`;
}

function buildReplyEnvelope(from: string, topic: string, message: string): string {
  return `[from: ${from}, ${replyHint(from, topic)}]: '${message}'`;
}

/**
 * Shared enqueue→link→broadcast→tryDeliver pipeline.
 *
 * Creates a dashboard message, enqueues a pending message, links them,
 * broadcasts both to the WebSocket, and fires async delivery.
 *
 * Returns the created dashboard message (with linked queueId/deliveryStatus)
 * and the pending queue entry so callers can reference their IDs.
 */
function enqueueAndDeliver(
  ctx: RouteContext,
  opts: {
    agentName: string;
    displayMessage: string;
    envelope: string;
    topic?: string;
    /** sourceAgent stored on the dashboard message (for display). */
    sourceAgent?: string | null;
    targetAgent?: string;
    /** sourceAgent stored on the queue entry. Defaults to opts.sourceAgent. */
    queueSourceAgent?: string | null;
    direction?: 'to_agent' | 'from_agent';
    /** Whether to broadcast the linked msg (with queueId/deliveryStatus) or the raw msg. Defaults to true. */
    broadcastLinked?: boolean;
    /** File IDs attached to this message. */
    fileIds?: string[];
  },
): { msg: DashboardMessage; pending: PendingMessage; linkedMsg: DashboardMessage & { queueId: number; deliveryStatus: string } } {
  const direction = opts.direction ?? 'to_agent';
  const deliverTo = opts.targetAgent ?? opts.agentName;

  const msg = ctx.db.addDashboardMessage(opts.agentName, direction, opts.displayMessage, {
    topic: opts.topic ?? undefined,
    sourceAgent: opts.sourceAgent ?? undefined,
    targetAgent: opts.targetAgent ?? undefined,
    fileIds: opts.fileIds,
  });

  const queueSource = opts.queueSourceAgent !== undefined ? opts.queueSourceAgent : (opts.sourceAgent ?? null);
  const pending = ctx.db.enqueueMessage({
    sourceAgent: queueSource,
    targetAgent: deliverTo,
    envelope: opts.envelope,
  });

  ctx.db.linkDashboardMessageToQueue(msg.id, pending.id);

  const linkedMsg = { ...msg, queueId: pending.id, deliveryStatus: 'pending' as const };
  const broadcastLinked = opts.broadcastLinked ?? true;
  ctx.wss.broadcast(JSON.stringify({ type: 'message', msg: broadcastLinked ? linkedMsg : msg }));
  ctx.wss.broadcast(JSON.stringify({ type: 'queue_update', message: pending }));

  ctx.messageDispatcher.tryDeliver(deliverTo).catch((err) => {
    console.error(`[routes] Delivery failed for ${deliverTo}:`, (err as Error).message);
  });

  return { msg, pending, linkedMsg };
}

function broadcastDecisionUpdate(ctx: RouteContext): void {
  ctx.wss.broadcast(JSON.stringify({ type: 'decision_update', decisions: ctx.db.listDecisions({ status: 'open' }), openDecisionsByAgent: ctx.db.countOpenDecisionsByAgent() }));
}

function broadcastUpdatesChange(ctx: RouteContext): void {
  ctx.wss.broadcast(JSON.stringify({ type: 'updates_change', updates: ctx.db.listUpdates({ status: 'open' }), unseenUpdates: ctx.db.countUnseenOpenUpdates() }));
}

function broadcastTodosChange(ctx: RouteContext): void {
  ctx.wss.broadcast(JSON.stringify({ type: 'todos_change', todos: ctx.db.listTodos({ status: 'open' }), openTodos: ctx.db.countOpenTodos() }));
}

function broadcastReminderUpdate(ctx: RouteContext): void {
  const reminders = ctx.db.listReminders();
  ctx.wss.broadcast(JSON.stringify({ type: 'reminder_update', reminders }));
}

function broadcastProxyUpdate(ctx: RouteContext): void {
  const proxies = enrichProxiesWithVersionMatch(ctx.db.listProxies());
  ctx.wss.broadcast(JSON.stringify({ type: 'proxy_update', proxies }));
}

function enrichProxiesWithVersionMatch(proxies: ProxyRegistration[]): ProxyRegistration[] {
  const orchestratorVersion = getVersion();
  return proxies.map(p => ({
    ...p,
    versionMatch: !!p.version && versionsMatch(p.version, orchestratorVersion),
  }));
}

/**
 * Factory for simple lifecycle route handlers that follow the pattern:
 * extract name → makeLifecycleCtx → call lifecycle fn → optionally broadcast → json 200/400.
 *
 * Keeps the handler inline noise to a single line per route.
 */
function lifecycleRoute(
  lifecycleFn: (ctx: LifecycleContext, name: string) => Promise<unknown>,
  opts?: { broadcast?: boolean | 'destroyed'; eventLabel?: string },
): RouteHandler {
  return async (_req, res, match, ctx) => {
    const name = match.pathname.groups['name']!;
    try {
      const lifecycleCtx = makeLifecycleCtx(ctx);
      await lifecycleFn(lifecycleCtx, name);
      if (opts?.broadcast === 'destroyed') {
        ctx.wss.broadcast(JSON.stringify({ type: 'agent_destroyed', name }));
      } else if (opts?.broadcast) {
        broadcastAgentUpdate(ctx, name);
      }
      if (opts?.eventLabel) {
        broadcastLifecycleEvent(ctx, name, opts.eventLabel);
      }
      json(res, 200, { ok: true });
    } catch (err) {
      json(res, 400, { error: (err as Error).message });
    }
  };
}

function makeLifecycleCtx(ctx: RouteContext): LifecycleContext {
  return {
    db: ctx.db,
    locks: ctx.locks,
    proxyDispatch: ctx.proxyDispatch,
    orchestratorHost: ctx.orchestratorHost,
    accountStore: ctx.accountStore,
  };
}

/**
 * Start Telegram long polling for a destination.
 * Routes inbound messages to agents via @agent-name prefix or to dashboard.
 * Exported for use in main.ts on startup.
 */
export function startTelegramPolling(ctx: RouteContext, dest: DestinationRecord): void {
  const botToken = dest.config['botToken'] as string;

  ctx.telegramDispatcher.startPolling(dest.name, botToken, (incomingChatId: string, text: string) => {
    routeTelegramMessage(ctx, dest, incomingChatId, text);
  }, (incomingChatId, caption, file) => routeTelegramFile(ctx, dest, incomingChatId, caption, file));
}

/** Anyone can write to a Telegram bot, and agents act on what they receive, so only the configured chat gets through. */
function isConfiguredTelegramChat(dest: DestinationRecord, incomingChatId: string, kind: 'message' | 'file'): boolean {
  if (incomingChatId === String(dest.config['chatId'])) return true;
  console.warn(`[telegram] Ignored a ${kind} from unknown chat ${incomingChatId}`);
  return false;
}

/**
 * Save a photo or file from Telegram where the addressed agents can read it, then deliver
 * the caption with the path like any other Telegram message. Every failure is reported
 * back to the chat: the sender cannot see that a photo was lost. A voice note is delivered
 * as text, and the chat gets the text that was heard so that mistakes show.
 */
export async function routeTelegramFile(
  ctx: RouteContext,
  dest: DestinationRecord,
  incomingChatId: string,
  caption: string,
  file: TelegramFile | null,
): Promise<void> {
  if (!isConfiguredTelegramChat(dest, incomingChatId, 'file')) return;
  const botToken = dest.config['botToken'] as string;
  const reply = async (text: string): Promise<void> => {
    await ctx.telegramDispatcher.send(botToken, incomingChatId, text).catch(() => false);
  };
  if (!file) return reply('Not delivered: I can only pass on text, photos, files and voice notes.');
  if (file.size > TELEGRAM_FILE_MAX_BYTES) return reply('Not delivered: the file is over 20 MB, the Telegram limit for bots.');

  const tags = caption.match(/^(?:@[a-zA-Z0-9_-]+(?:\s+|$))+/)?.[0] ?? '';
  const defaultAgent = dest.config['defaultAgent'];
  const names = tags
    ? [...new Set(tags.trim().split(/\s+/).map((t) => t.slice(1)))]
    : typeof defaultAgent === 'string' ? [defaultAgent] : [];
  if (names.length === 0) return reply('Not delivered: start the caption with an agent name, for example @tl.');
  const text = caption.slice(tags.length).trim();

  let content: Buffer;
  try {
    content = await ctx.telegramDispatcher.downloadFile(botToken, file.fileId);
  } catch (err) {
    console.error(`[telegram] Download of ${file.name} failed: ${(err as Error).message}`);
    return reply('Not delivered: I could not download it from Telegram. Please send it again.');
  }

  if (file.voice) {
    const heard = await transcribeVoice(ctx, names, content).catch((err: Error) => {
      console.error(`[telegram] Transcription of ${file.name} failed: ${err.message}`);
      return null;
    });
    if (heard === null) return reply('Not delivered: I could not turn the voice note into text. Please type it instead.');
    if (!heard) return reply('Not delivered: I heard no words in the voice note.');
    await reply(`I heard: ${heard.length > MAX_HEARD_CHARS ? `${heard.slice(0, MAX_HEARD_CHARS)}… (cut here, the agent gets all of it)` : heard}`);
    const note = `${text}${text ? '\n\n' : ''}${heard}\n\n(Voice note, turned into text by a computer. Names may be wrong.)`;
    routeTelegramMessage(ctx, dest, incomingChatId, `${names.map((n) => `@${n}`).join(' ')} ${note}`);
    return;
  }

  for (const name of names) {
    const agent = ctx.db.getAgent(name);
    if (!agent) {
      await reply(`Agent not found: ${name}`);
      continue;
    }
    try {
      const path = await saveForAgent(ctx, agent, file.name, content);
      routeTelegramMessage(ctx, dest, incomingChatId, `@${name} ${text}${text ? '\n\n' : ''}I sent a file via Telegram: ${path}`);
    } catch (err) {
      console.error(`[telegram] Saving ${file.name} for ${name} failed: ${(err as Error).message}`);
      await reply(`Not delivered to ${name}: I could not save it on the computer.`);
    }
  }
}

/** Telegram refuses messages over 4096 characters. */
const MAX_HEARD_CHARS = 3900;

/** Turn a voice note into text on the computer of the first addressed agent that has one. */
async function transcribeVoice(ctx: RouteContext, names: string[], content: Buffer): Promise<string> {
  const proxyId = names.map((n) => ctx.db.getAgent(n)?.proxyId).find(Boolean);
  const proxy = proxyId ? ctx.db.getProxy(proxyId) : ctx.db.listProxies()[0];
  if (!proxy) throw new Error('no proxy');
  const resp = await fetch(`http://${proxy.host}/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-proxy-token': proxy.token },
    body: new Uint8Array(content),
    signal: AbortSignal.timeout(180_000),
  });
  const result = await resp.json() as { ok: boolean; data?: { text?: string }; error?: string };
  if (!result.ok || typeof result.data?.text !== 'string') throw new Error(result.error ?? `proxy answered ${resp.status}`);
  return result.data.text;
}

/** Write a file through the agent's proxy: into <cwd>/scratch when that exists, else <cwd>. */
async function saveForAgent(ctx: RouteContext, agent: { cwd: string; proxyId: string | null }, filename: string, content: Buffer): Promise<string> {
  const proxy = agent.proxyId ? ctx.db.getProxy(agent.proxyId) : null;
  if (!proxy) throw new Error('agent has no proxy');
  let error = '';
  for (const cwd of [join(agent.cwd, 'scratch'), agent.cwd]) {
    const url = new URL('/upload', `http://${proxy.host}`);
    url.searchParams.set('cwd', cwd);
    url.searchParams.set('filename', filename);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-proxy-token': proxy.token },
      body: new Uint8Array(content),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await resp.json() as { ok: boolean; data?: { path?: string }; error?: string };
    if (result.ok && result.data?.path) return result.data.path;
    error = result.error ?? `proxy answered ${resp.status}`;
    // 400 is what the proxy says when the folder does not exist; anything else is a real failure.
    if (resp.status !== 400) break;
  }
  throw new Error(error);
}

/**
 * Route a single inbound Telegram message to the appropriate destination:
 * - One or more `@agent` prefixes → fan out to those agents
 * - No prefix, `defaultAgent` configured + valid → route to default agent
 * - No prefix, no default agent → virtual "telegram" dashboard thread (existing fallback)
 *
 * Exported separately from startTelegramPolling so unit tests can exercise the
 * routing logic without spinning up the long-polling loop.
 */
export function routeTelegramMessage(
  ctx: RouteContext,
  dest: DestinationRecord,
  incomingChatId: string,
  text: string,
): void {
  if (!isConfiguredTelegramChat(dest, incomingChatId, 'message')) return;
  const botToken = dest.config['botToken'] as string;
  console.log(`[telegram] Inbound from chat ${incomingChatId}: ${text.slice(0, 100)}`);

  // The explicit off switch, handled before anything else so it is never
  // delivered to an agent as a message and never arms a route. The phrase
  // matching below is a guess at wording and will always be one phrasing
  // behind; this is the spelling that is guaranteed to work.
  if (isQuietCommand(text)) {
    const cleared = clearAllTelegramRoutes();
    console.log(`[telegram] /quiet from chat ${incomingChatId}: cleared ${cleared} route(s)`);
    ctx.telegramDispatcher.send(
      botToken,
      incomingChatId,
      cleared > 0
        ? `Quiet. Stopped forwarding replies for ${cleared} agent(s). Message an agent from here to turn it back on.`
        : 'Quiet already - nothing was being forwarded.',
    ).catch(() => {});
    return;
  }

  // Comm-preference auto-clear: if this Telegram inbound is the operator
  // signalling "I'm at the dashboard now / stop notify", clear any active
  // routes AND skip creating a new route from THIS message. Without the
  // skip, the operator's "stop notify" Telegram would itself re-arm the
  // 30-min TTL. See telegram-routing.ts isCommPrefDirective.
  const commPrefMatched = isCommPrefDirective(text);
  if (commPrefMatched) {
    maybeAutoClearOnCommPref(text, `Telegram inbound from ${dest.name}`);
  }

  // Parse @agent-name prefixes — supports multiple: @agent1 @agent2 message
  const tagPattern = /^((?:@[a-zA-Z0-9_-]+\s+)+)([\s\S]+)$/;
  const tagMatch = text.match(tagPattern);
  const targetAgents: string[] = [];
  let messageText = text;

  if (tagMatch) {
    const tags = tagMatch[1]!.trim().split(/\s+/);
    for (const tag of tags) {
      if (tag.startsWith('@')) targetAgents.push(tag.slice(1));
    }
    messageText = tagMatch[2]!.trim();
  }

  if (targetAgents.length > 0) {
    const notFound: string[] = [];
    const delivered: string[] = [];

    for (const name of targetAgents) {
      const agent = ctx.db.getAgent(name);
      if (!agent) {
        notFound.push(name);
        continue;
      }

      enqueueAndDeliver(ctx, {
        agentName: name,
        displayMessage: messageText,
        envelope: messageText,
        topic: 'telegram',
        sourceAgent: `telegram:${dest.name}`,
      });
      // Record the route so agent → dashboard replies auto-forward back
      // to this Telegram chat for the TTL window. SKIPPED when the
      // operator's inbound is a comm-preference directive — otherwise
      // a "stop notify" Telegram itself would re-arm the TTL.
      if (!commPrefMatched) {
        recordTelegramInbound(name, dest.name, incomingChatId);
      }
      delivered.push(name);
    }

    if (delivered.length > 0) {
      console.log(`[telegram] Routed message to: ${delivered.join(', ')}`);
    }
    if (notFound.length > 0) {
      ctx.telegramDispatcher.send(botToken, incomingChatId, `Agent(s) not found: ${notFound.join(', ')}`).catch(() => {});
    }
  } else {
    // No agent prefix — fall back to the destination's `defaultAgent` config field
    // if present (e.g. a team-lead agent that is the implicit recipient for this
    // chat). Otherwise create a dashboard message visible under a virtual
    // "telegram" thread.
    const defaultAgent = typeof dest.config['defaultAgent'] === 'string'
      ? (dest.config['defaultAgent'] as string)
      : null;

    if (defaultAgent && ctx.db.getAgent(defaultAgent)) {
      enqueueAndDeliver(ctx, {
        agentName: defaultAgent,
        displayMessage: messageText,
        envelope: messageText,
        topic: 'telegram',
        sourceAgent: `telegram:${dest.name}`,
      });
      if (!commPrefMatched) {
        recordTelegramInbound(defaultAgent, dest.name, incomingChatId);
      }
      console.log(`[telegram] Routed unprefixed message to default agent: ${defaultAgent}`);
    } else {
      if (defaultAgent) {
        console.warn(`[telegram] defaultAgent "${defaultAgent}" not found — falling back to dashboard thread`);
      }
      const msg = ctx.db.addDashboardMessage('telegram', 'from_agent', messageText, {
        sourceAgent: `telegram:${dest.name}`,
      });
      ctx.wss.broadcast(JSON.stringify({ type: 'message', msg }));
      console.log('[telegram] Routed message to dashboard');
    }
  }
}
