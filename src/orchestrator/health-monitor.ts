/**
 * Health monitor: polls agents every 30s (read-only observation).
 *
 * Idle detection uses screen-diff: captures the last N lines of tmux pane
 * output each poll cycle and compares to the previous capture. If the output
 * is unchanged across consecutive polls, the agent is considered idle.
 * This is engine-agnostic — no regex prompt detection needed.
 *
 * Context % parsing prefers engine config contextPattern (from detection config)
 * over hardcoded adapter patterns. Falls back to adapters when no pattern is configured.
 * Context percentages are recorded to the DB for dashboard display but do NOT
 * trigger automatic compact or reload actions.
 *
 * Message delivery is entirely owned by MessageDispatcher (event-driven).
 * The health monitor does NOT participate in message delivery.
 */

import type { Database } from './database.ts';
import type { LockManager } from '../shared/lock.ts';
import type { ProxyCommand, ProxyResponse, AgentRecord, PendingMessage, DashboardMessage, IndicatorDefinition, ActiveIndicator, PipelineStep, DetectionConfig } from '../shared/types.ts';
import { sessionName, canSuspend } from '../shared/agent-entity.ts';
import { getAdapter } from './adapters/index.ts';
import { reloadAgent, recoverAgent, recycleAgent, suspendAgent, type LifecycleContext } from './lifecycle.ts';
import { personaAllowsAutoSuspend, personaRecycleLead } from './persona.ts';
import { resolveEffectiveConfig } from './engine-config-resolver.ts';
import { cliFailurePatterns, shellPromptPatterns } from './cli-failure-patterns.ts';
import { parseContextTokens, parseContextWindow } from '../shared/context-window.ts';
import { findSessionTranscript } from './session-transcript.ts';
import { findPaneApiErrors, stepApiErrorIncident, type ApiErrorIncident, type PaneApiErrors } from './api-error-watch.ts';
import { stepModelDrift, TranscriptTail, type DriftState } from './model-drift.ts';

type CompiledDetection = {
  json: string;
  config: DetectionConfig;
  idlePatterns: Array<{ re: RegExp; lines?: number }>;
  activePatterns: Array<{ re: RegExp; lines?: number }>;
  contextPattern: RegExp | null;
};

export type HealthMonitorOptions = {
  db: Database;
  locks: LockManager;
  proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  orchestratorHost: string;
  onAgentUpdate?: (agentName: string) => void;
  onQueueUpdate?: (message: PendingMessage) => void;
  onDashboardMessage?: (message: DashboardMessage) => void;
  onIndicatorUpdate?: (agentName: string, indicators: ActiveIndicator[]) => void;
  onIdleDetected?: (agentName: string) => void;
  /** Called after a system message is queued for an agent, so the dispatcher can deliver it. */
  onSystemMessageQueued?: (agentName: string) => void;
  pollIntervalMs?: number;
  /** Idle time before auto-suspend, in ms. Default AUTO_SUSPEND_IDLE_MINUTES; 0 = disabled. */
  autoSuspendIdleMs?: number;
  /** Minimum gap between auto-suspend attempts for one agent, in ms. */
  autoSuspendCooldownMs?: number;
  /** Suspend implementation; defaults to lifecycle.suspendAgent. Injectable for tests. */
  suspendAgentFn?: (ctx: LifecycleContext, name: string) => Promise<unknown>;
  /** Persona opt-out check; defaults to reading `auto_suspend:` from the persona file. */
  allowsAutoSuspend?: (agent: AgentRecord) => boolean;
  /** Who to tell when an agent is back from auto-recycle; defaults to the persona's `lead:` (else tl). */
  recycleLead?: (agent: AgentRecord) => string | null;
  /** Root of the Claude transcript tree; defaults to CLAUDE_PROJECTS_DIR. Unset turns the model-change check off. */
  projectsDir?: string;
};

const DEFAULT_POLL_MS = 30_000;

/**
 * Exponential backoff schedule for consecutive auto-recover failures of
 * the same agent. `failures` is the number of attempts already made (0
 * means no previous attempts → first attempt is immediate). Returns the
 * MIN milliseconds that must elapse since the last attempt before the
 * next is allowed.
 *
 * Curve:
 *   0 attempts: 0ms     (first failure — immediate retry, pre-backoff behaviour)
 *   1 attempt:  30s
 *   2 attempts: 2min
 *   3 attempts: 5min
 *   4+ attempts: 15min cap
 *
 * Designed to absorb genuinely-transient failures (Claude TUI crash on
 * busy load, MCP-server hiccup) with no delay, while throttling
 * persistent wedges (bad persona file, missing dependency) so they don't
 * burn through ~5 spawns/minute without operator intervention.
 *
 * Exported for unit testing — the policy itself is the entire surface.
 */
export function autoRecoverBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  if (failures === 1) return 30 * 1000;
  if (failures === 2) return 2 * 60 * 1000;
  if (failures === 3) return 5 * 60 * 1000;
  return 15 * 60 * 1000;
}

/** Minutes from AUTO_SUSPEND_IDLE_MINUTES; anything not a positive number disables auto-suspend. */
export function parseAutoSuspendMinutes(raw: string | undefined): number {
  const n = Number.parseFloat(raw ?? '');
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const SHELL_RE = /^-?(?:ba|z|da|fi|k|c|tc)?sh$/;
const CLAUDE_RE = /(?:^|\/)claude(?:\s|$)|claude-code/;
const MCP_RE = /mcp/i;

/**
 * Given `ps -axo pid=,ppid=,command=` output, return a description of the first
 * descendant of rootPid that is not claude, a shell or an MCP server (whose
 * whole subtree is tolerated: npx -> node chains), or null if there is none.
 * Descendants of shells are NOT tolerated, since that is where an agent's
 * dev server, jest or playwright run would sit.
 */
export function findBlockingDescendant(psOutput: string, rootPid: number): string | null {
  const children = new Map<number, Array<{ pid: number; command: string }>>();
  for (const line of psOutput.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const ppid = Number(m[2]);
    const list = children.get(ppid) ?? [];
    list.push({ pid: Number(m[1]), command: m[3]!.trim() });
    children.set(ppid, list);
  }
  const seen = new Set<number>([rootPid]);
  const stack = [...(children.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const proc = stack.pop()!;
    if (seen.has(proc.pid)) continue;
    seen.add(proc.pid);
    if (MCP_RE.test(proc.command)) continue; // MCP server and its subtree
    const argv0 = proc.command.split(/\s+/)[0]!;
    const base = argv0.slice(argv0.lastIndexOf('/') + 1);
    if (SHELL_RE.test(base) || CLAUDE_RE.test(proc.command)) {
      stack.push(...(children.get(proc.pid) ?? []));
      continue;
    }
    return `process ${proc.pid} under the pane: ${proc.command.slice(0, 120)}`;
  }
  return null;
}

export class HealthMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private fastTimer: ReturnType<typeof setInterval> | null = null;
  private readonly quickPollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Consecutive health check failure count per agent. */
  private readonly consecutiveFailures = new Map<string, number>();
  private static readonly FAILURE_THRESHOLD = 3; // failures before marking agent as failed
  /** Pane snapshot captured at the moment an agent was marked failed.
   *  Used to distinguish stale pane output from a genuinely revived CLI. */
  private readonly failureSnapshot = new Map<string, string>();
  /**
   * Session id per agent that a resume failure spared because its transcript
   * was on disk. Sparing the same id twice would re-open the PR #11 deadlock —
   * an unusable id kept forever, retried forever — so the second failure on
   * that id clears it like any other.
   */
  private readonly sparedSessionId = new Map<string, string>();
  /** Last tmux window_activity timestamp per agent. When unchanged between
   *  polls, the pane has received no output — agent is definitively idle
   *  without needing to capture and diff pane content. */
  private readonly lastActivityTs = new Map<string, number>();
  /**
   * Last captured pane snapshot (ANSI-stripped, last N lines) per agent.
   * Used for screen-diff idle detection.
   */
  private readonly lastPaneSnapshot = new Map<string, string>();
  /**
   * Count of consecutive polls where pane output was unchanged.
   * When >= IDLE_THRESHOLD, the agent is considered idle.
   */
  private readonly unchangedCount = new Map<string, number>();
  /**
   * Number of consecutive unchanged polls required before marking idle.
   * With 2s fast-poll, 2 consecutive (after baseline) = 6s to detect idle.
   */
  static readonly IDLE_THRESHOLD = 2;
  /**
   * Grace period (ms) after last detected activity before allowing idle transition.
   * Resets every time new output is detected, preventing active/idle blinking
   * when agents produce intermittent output.
   */
  static readonly ACTIVE_GRACE_MS = parseInt(process.env['ACTIVE_GRACE_MS'] ?? '10000', 10);
  /** Timestamp of last detected screen change per agent. */
  private readonly lastActivityDetected = new Map<string, number>();
  /** Number of trailing pane lines to capture for screen-diff. */
  static readonly SNAPSHOT_LINES = 30;
  /**
   * Last auto-recycle timestamp per agent. Used to enforce the cool-down so
   * an agent that just recycled doesn't immediately re-trigger if its new
   * session somehow lands back above the threshold (e.g. operator pastes a
   * huge prompt right after spawn).
   */
  private readonly lastAutoRecycleAt = new Map<string, number>();
  /** Last skip reason logged per agent, so an over-limit agent logs once per reason, not every poll. */
  private readonly recycleSkipReason = new Map<string, string>();
  /** Open API-error incident per agent, and the pane reading it came from (for polls that skip the capture). */
  private readonly apiErrorIncident = new Map<string, ApiErrorIncident>();
  private readonly apiErrorLastSeen = new Map<string, PaneApiErrors>();
  /** Which model last answered each agent, and the reader over its current transcript. */
  private readonly modelDrift = new Map<string, DriftState>();
  private readonly modelTail: TranscriptTail;
  /**
   * Context-percentage threshold that triggers an auto-recycle. Above this,
   * the agent is destroyed + respawned with a fresh SESSION_ID, with the
   * existing Q v1/v2 handoff snapshot preserving its last 30 tmux lines and
   * 10 dashboard messages for the new instance.
   *
   * Env-overridable for testing / dialing in.
   */
  static readonly AUTO_RECYCLE_THRESHOLD_PCT = parseInt(process.env['AUTO_RECYCLE_THRESHOLD_PCT'] ?? '92', 10);
  /**
   * Per-agent thresholds that replace the global one, e.g. `tl:25,sfcc:25`.
   * Used to trial an earlier recycle on a few agents without moving the rest.
   */
  static readonly AUTO_RECYCLE_THRESHOLD_OVERRIDES = parseRecycleThresholdOverrides(
    process.env['AUTO_RECYCLE_THRESHOLD_OVERRIDES'],
  );
  private recycleThresholdOverrides: ReadonlyMap<string, number> = HealthMonitor.AUTO_RECYCLE_THRESHOLD_OVERRIDES;
  /**
   * Optional token rule: recycle once used tokens reach the session's starting
   * size plus this budget (capped by the ceiling). Agents start at very
   * different sizes, so a flat percentage leaves a heavy-start agent far less
   * working room. 0 or unset disables it and only the percent rule applies.
   * An agent with a per-agent override keeps its percent rule.
   */
  static readonly AUTO_RECYCLE_BUDGET_TOKENS = parseTokenCount(process.env['AUTO_RECYCLE_BUDGET_TOKENS']);
  /** Hard cap on the token rule's trigger point; applies only when the budget is set. 0 or unset means no cap. */
  static readonly AUTO_RECYCLE_CEILING_TOKENS = parseTokenCount(process.env['AUTO_RECYCLE_CEILING_TOKENS']);
  private recycleBudgetTokens = HealthMonitor.AUTO_RECYCLE_BUDGET_TOKENS;
  private recycleCeilingTokens = HealthMonitor.AUTO_RECYCLE_CEILING_TOKENS;
  /**
   * Busy agents past their recycle threshold get one wrap-up message so they
   * go idle and the normal recycle can fire. '0' / 'false' disables it.
   */
  static readonly AUTO_RECYCLE_NUDGE = !['0', 'false'].includes((process.env['AUTO_RECYCLE_NUDGE'] ?? '').trim().toLowerCase());
  private recycleNudgeEnabled = HealthMonitor.AUTO_RECYCLE_NUDGE;
  /** Agents already nudged in their current threshold crossing. */
  private readonly recycleNudged = new Set<string>();
  /**
   * Agents back from an auto-recycle whose lead has not been told yet, with the
   * second-resolution UTC time the recycle finished. Checked on the first idle.
   */
  private readonly pendingRecycleNotice = new Map<string, string>();
  /** Agents with a ctx_parse_miss already logged this episode; cleared when a reading parses. */
  private readonly ctxParseMissLogged = new Set<string>();
  /**
   * Cool-down between auto-recycles for the same agent. Defense-in-depth so
   * a cold-start ctx spike right after spawn doesn't immediately re-trigger.
   * Default 30 min — set to 0 in tests.
   */
  static readonly AUTO_RECYCLE_COOLDOWN_MS = parseInt(process.env['AUTO_RECYCLE_COOLDOWN_MS'] ?? String(30 * 60 * 1000), 10);
  /**
   * Idle reset: recycle an agent that has sat idle this long with a large
   * conversation. The prompt cache lasts an hour, so after that the next wake
   * re-sends the whole conversation at the cache-write price anyway; a fresh
   * session re-sends far less. 0 disables it.
   */
  static readonly IDLE_RESET_AFTER_MS = parseInt(process.env['IDLE_RESET_AFTER_MS'] ?? String(60 * 60 * 1000), 10);
  /** Conversation size below which an idle reset is not worth a fresh start-up. */
  static readonly IDLE_RESET_MIN_TOKENS = parseInt(process.env['IDLE_RESET_MIN_TOKENS'] ?? '150000', 10);
  /** Activity this soon after an idle reset is the new session starting up, not work. */
  static readonly IDLE_RESET_STARTUP_MS = 10 * 60 * 1000;
  /** When each agent was first seen idle in its current idle spell. */
  private readonly idleSince = new Map<string, number>();
  /** Agents reset while idle, with the time; cleared once they do real work again. */
  private readonly idleResetAt = new Map<string, number>();
  private readonly db: Database;
  private readonly locks: LockManager;
  private readonly proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  private readonly orchestratorHost: string;
  private readonly pollIntervalMs: number;
  private readonly autoSuspendIdleMs: number;
  private readonly autoSuspendCooldownMs: number;
  private readonly suspendAgentFn: (ctx: LifecycleContext, name: string) => Promise<unknown>;
  private readonly allowsAutoSuspend: (agent: AgentRecord) => boolean;
  private readonly recycleLead: (agent: AgentRecord) => string | null;
  /** When each agent was first seen idle in its current idle spell (auto-suspend clock). */
  private readonly suspendIdleSince = new Map<string, number>();
  /** Last auto-suspend attempt per agent; enforces the cool-down. */
  private readonly lastAutoSuspendAttemptAt = new Map<string, number>();
  /** Agents with an auto-suspend check or suspend running. */
  private readonly autoSuspendInFlight = new Set<string>();
  /** Minutes an agent must sit idle before it is suspended. 0 or unset disables auto-suspend. */
  static readonly AUTO_SUSPEND_IDLE_MINUTES = parseAutoSuspendMinutes(process.env['AUTO_SUSPEND_IDLE_MINUTES']);
  /** Cool-down between auto-suspend attempts for the same agent. */
  static readonly AUTO_SUSPEND_COOLDOWN_MS = parseInt(process.env['AUTO_SUSPEND_COOLDOWN_MS'] ?? String(30 * 60 * 1000), 10);
  static readonly FAST_POLL_MS = 2_000;
  private readonly onAgentUpdate: (agentName: string) => void;
  private readonly onQueueUpdate: (message: PendingMessage) => void;
  private readonly onDashboardMessage: (message: DashboardMessage) => void;
  private readonly onIndicatorUpdate: (agentName: string, indicators: ActiveIndicator[]) => void;
  private readonly onIdleDetected: (agentName: string) => void;
  private readonly onSystemMessageQueued: (agentName: string) => void;
  private readonly activeIndicators = new Map<string, ActiveIndicator[]>();
  private readonly compiledIndicators = new Map<string, { json: string; entries: Array<{ def: IndicatorDefinition; re: RegExp }> }>();
  private readonly compiledDetection = new Map<string, CompiledDetection>();
  /** Timestamp when an agent was healed — used to suppress stale exit-message
   *  re-detection during the grace period after healing. */
  private readonly healedAt = new Map<string, number>();
  /** Per-agent consecutive auto-recover failure tracking — drives exponential
   *  backoff so a wedged agent (persistent bad config, missing file, etc.)
   *  doesn't burn through 8 spawn attempts in 2 minutes. Counter increments
   *  each time maybeAutoRecover fires; resets to 0 on successful recover. */
  private readonly recoverFailures = new Map<string, { count: number; lastAttemptAt: number }>();

  constructor(opts: HealthMonitorOptions) {
    this.db = opts.db;
    this.locks = opts.locks;
    this.proxyDispatch = opts.proxyDispatch;
    this.orchestratorHost = opts.orchestratorHost;
    this.onAgentUpdate = opts.onAgentUpdate ?? (() => {});
    this.onQueueUpdate = opts.onQueueUpdate ?? (() => {});
    this.onDashboardMessage = opts.onDashboardMessage ?? (() => {});
    this.onIndicatorUpdate = opts.onIndicatorUpdate ?? (() => {});
    this.onIdleDetected = opts.onIdleDetected ?? (() => {});
    this.onSystemMessageQueued = opts.onSystemMessageQueued ?? (() => {});
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.autoSuspendIdleMs = opts.autoSuspendIdleMs ?? HealthMonitor.AUTO_SUSPEND_IDLE_MINUTES * 60_000;
    this.autoSuspendCooldownMs = opts.autoSuspendCooldownMs ?? HealthMonitor.AUTO_SUSPEND_COOLDOWN_MS;
    this.suspendAgentFn = opts.suspendAgentFn ?? ((ctx, name) => suspendAgent(ctx, name));
    this.allowsAutoSuspend = opts.allowsAutoSuspend ?? ((a) => personaAllowsAutoSuspend(a.name, a.persona));
    this.recycleLead = opts.recycleLead ?? ((a) => personaRecycleLead(a.name, a.persona));
    this.modelTail = new TranscriptTail(opts.projectsDir ?? process.env['CLAUDE_PROJECTS_DIR']);
  }

  /**
   * Strip ANSI escape sequences from a string.
   * Handles CSI sequences (colors, cursor), OSC sequences (hyperlinks, titles),
   * and single-character escapes.
   */
  /** Merge engine config defaults into agent record for indicator/detection resolution. */
  private resolveAgent(agent: AgentRecord): AgentRecord {
    const engineConfig = this.db.getEngineConfig(agent.engine);
    return resolveEffectiveConfig(agent, engineConfig);
  }

  static stripAnsi(text: string): string {
    // CSI: \x1b[ ... final byte (letter)
    // OSC: \x1b] ... ST (\x1b\\ or \x07)
    // Single-char: \x1b followed by a non-[ non-] byte
    return text.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[\]]/g, '');
  }

  /**
   * Take a snapshot of the last N lines of pane output for screen-diff.
   * Strips ANSI codes and trailing whitespace for stable comparison.
   */
  static takeSnapshot(paneOutput: string, lines: number = HealthMonitor.SNAPSHOT_LINES): string {
    const stripped = HealthMonitor.stripAnsi(paneOutput);
    const allLines = stripped.split('\n');
    return allLines
      .slice(-lines)
      .map(l => l.trimEnd())
      .join('\n');
  }

  /**
   * Resolve and cache compiled detection config for an agent's engine.
   * Returns null if the engine has no detection config.
   */
  private getDetection(agent: AgentRecord): CompiledDetection | null {
    const engineConfig = this.db.getEngineConfig(agent.engine);
    const detectionJson = engineConfig?.detection ?? null;
    if (!detectionJson) {
      this.compiledDetection.delete(agent.engine);
      return null;
    }

    const cached = this.compiledDetection.get(agent.engine);
    if (cached && cached.json === detectionJson) return cached;

    try {
      const config: DetectionConfig = JSON.parse(detectionJson);
      const idlePatterns: Array<{ re: RegExp; lines?: number }> = [];
      const activePatterns: Array<{ re: RegExp; lines?: number }> = [];
      for (const p of config.idlePatterns ?? []) {
        const raw = typeof p === 'string' ? p : p.pattern;
        const lines = typeof p === 'object' ? p.lines : undefined;
        try { idlePatterns.push({ re: new RegExp(raw), lines }); } catch { /* skip invalid */ }
      }
      for (const p of config.activePatterns ?? []) {
        const raw = typeof p === 'string' ? p : p.pattern;
        const lines = typeof p === 'object' ? p.lines : undefined;
        try { activePatterns.push({ re: new RegExp(raw), lines }); } catch { /* skip invalid */ }
      }
      let contextPattern: RegExp | null = null;
      if (config.contextPattern) {
        try { contextPattern = new RegExp(config.contextPattern); } catch { /* skip */ }
      }
      const compiled: CompiledDetection = { json: detectionJson, config, idlePatterns, activePatterns, contextPattern };
      this.compiledDetection.set(agent.engine, compiled);
      return compiled;
    } catch {
      return null;
    }
  }

  /**
   * Screen-diff idle detection, augmented by engine detection patterns.
   * Pattern match takes priority: idle pattern match → idle, active pattern match → active.
   * Falls back to screen-diff when no patterns match.
   * Returns true if the agent appears idle.
   */
  private checkScreenDiff(agent: AgentRecord, paneOutput: string): boolean {
    const detection = this.getDetection(agent);
    const snapshotLines = detection?.config.snapshotLines ?? HealthMonitor.SNAPSHOT_LINES;
    const idleThreshold = detection?.config.idleThreshold ?? HealthMonitor.IDLE_THRESHOLD;

    const snapshot = HealthMonitor.takeSnapshot(paneOutput, snapshotLines);
    const prev = this.lastPaneSnapshot.get(agent.name);
    this.lastPaneSnapshot.set(agent.name, snapshot);

    // Pattern-based detection takes priority over screen-diff
    if (detection && (detection.idlePatterns.length > 0 || detection.activePatterns.length > 0)) {
      const fullStripped = HealthMonitor.stripAnsi(paneOutput);
      const allLines = fullStripped.split('\n');
      // Helper: get the text to match — either last N lines or full output
      const textForPattern = (lines?: number) => {
        if (lines && lines < allLines.length) return allLines.slice(-lines).join('\n');
        return fullStripped;
      };
      // Check active patterns first — if something indicates work, it's active
      for (const { re, lines } of detection.activePatterns) {
        if (re.test(textForPattern(lines))) {
          this.unchangedCount.set(agent.name, 0);
          this.lastActivityDetected.set(agent.name, Date.now());
          return false;
        }
      }
      // Check idle patterns — if something indicates waiting, it's idle
      for (const { re, lines } of detection.idlePatterns) {
        if (re.test(textForPattern(lines))) {
          const count = (this.unchangedCount.get(agent.name) ?? 0) + 1;
          this.unchangedCount.set(agent.name, count);
          return count >= idleThreshold;
        }
      }
    }

    // Fallback: screen-diff
    if (prev === undefined) {
      this.unchangedCount.set(agent.name, 0);
      return false;
    }

    if (snapshot === prev) {
      const count = (this.unchangedCount.get(agent.name) ?? 0) + 1;
      this.unchangedCount.set(agent.name, count);
      return count >= idleThreshold;
    } else {
      this.unchangedCount.set(agent.name, 0);
      this.lastActivityDetected.set(agent.name, Date.now());
      return false;
    }
  }

  start(): void {
    if (this.timer) return;
    console.log(`[health] Starting monitor (poll every ${this.pollIntervalMs}ms, fast-poll every ${HealthMonitor.FAST_POLL_MS}ms for active agents)`);
    console.log(`[health] ${this.describeRecycleConfig()}`);
    console.log(`[health] ${this.describeSuspendConfig()}`);
    this.timer = setInterval(() => {
      this.pollAll().catch((err) => {
        console.error('[health] Poll error:', err);
      });
    }, this.pollIntervalMs);
    this.fastTimer = setInterval(() => {
      this.pollActiveAgents().catch((err) => {
        console.error('[health] Fast poll error:', err);
      });
    }, HealthMonitor.FAST_POLL_MS);
  }

  stop(): void {
    if (this.fastTimer) {
      clearInterval(this.fastTimer);
      this.fastTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log('[health] Monitor stopped');
    }
    for (const timer of this.quickPollTimers.values()) {
      clearTimeout(timer);
    }
    this.quickPollTimers.clear();
  }

  /**
   * Schedule a one-shot poll for a specific agent ~1s from now.
   * Used after message delivery to catch the idle→active transition quickly.
   * Deduplicates: only one quick poll per agent at a time.
   */
  scheduleQuickPoll(agentName: string): void {
    if (this.quickPollTimers.has(agentName)) return;
    const timer = setTimeout(() => {
      this.quickPollTimers.delete(agentName);
      const agent = this.db.getAgent(agentName);
      if (agent && agent.proxyId) {
        this.pollAgent(agent).catch((err) => {
          console.error(`[health] Quick poll error for ${agentName}:`, err);
        });
      }
    }, 1000);
    this.quickPollTimers.set(agentName, timer);
  }

  /**
   * Fast-poll only active agents (every 5s) for near real-time state detection.
   * Uses screen-diff: captures last N lines of pane, compares to previous capture.
   * Unchanged across IDLE_THRESHOLD consecutive polls → idle.
   */
  async pollActiveAgents(): Promise<void> {
    const agents = this.db.listAgents().filter(
      (a) => a.state === 'active' && a.proxyId,
    );
    for (const agent of agents) {
      try {
        // Fast path: check window_activity before expensive capture
        const activityResult = await this.proxyDispatch(agent.proxyId!, {
          action: 'pane_activity',
          sessionName: sessionName(agent),
        } as ProxyCommand);
        const resolved = this.resolveAgent(agent);
        const hasDetectionPatterns = this.getDetection(resolved) !== null;

        if (activityResult.ok) {
          const currentTs = activityResult.data as number;
          const prevTs = this.lastActivityTs.get(agent.name);
          this.lastActivityTs.set(agent.name, currentTs);
          if (prevTs !== undefined && currentTs === prevTs && !hasDetectionPatterns) {
            // Pane unchanged and no detection patterns — definitively idle, skip capture
            this.handleIdleTransitions(agent, true);
            continue;
          }
        }

        // Capture pane output for detection patterns and/or screen-diff
        const paneOutput = await this.capturePaneOutput(agent);
        if (paneOutput === null) continue;
        this.evaluateIndicators(resolved, paneOutput);
        const isIdle = this.checkScreenDiff(resolved, paneOutput);
        this.handleIdleTransitions(agent, isIdle);
      } catch (err) {
        console.error(`[health] Fast poll error for ${agent.name}:`, err);
      }
    }
  }

  /**
   * Poll all active/idle agents.
   */
  async pollAll(): Promise<void> {
    const allAgents = this.db.listAgents();

    // Poll active/idle agents for health, idle detection, indicators
    const liveAgents = allAgents.filter(a => canSuspend(a) && a.proxyId);
    for (const agent of liveAgents) {
      try {
        await this.pollAgent(agent);
      } catch (err) {
        console.error(`[health] Error polling ${agent.name}:`, err);
      }
    }

    // Poll failed agents for recovery — CLI may have been resumed via tmux injection
    const failedAgents = allAgents.filter(a => a.state === 'failed' && a.proxyId && a.tmuxSession);
    for (const agent of failedAgents) {
      try {
        await this.pollFailedAgent(agent);
      } catch (err) {
        console.error(`[health] Error polling failed ${agent.name}:`, err);
      }
    }
  }

  /**
   * Poll a single agent. Read-only observation + idle detection.
   */
  async pollAgent(agentSnapshot: AgentRecord): Promise<void> {
    const agent = this.db.getAgent(agentSnapshot.name);
    if (!agent || !agent.proxyId || !canSuspend(agent)) return;

    const resolved = this.resolveAgent(agent);
    const hasDetectionPatterns = this.getDetection(resolved) !== null;

    // Fast path: check tmux window_activity timestamp before expensive capture.
    const activityResult = await this.proxyDispatch(agent.proxyId, {
      action: 'pane_activity',
      sessionName: sessionName(agent),
    } as ProxyCommand);
    if (activityResult.ok) {
      const currentTs = activityResult.data as number;
      const prevTs = this.lastActivityTs.get(agent.name);
      this.lastActivityTs.set(agent.name, currentTs);
      if (prevTs !== undefined && currentTs === prevTs && !hasDetectionPatterns) {
        // Pane unchanged and no detection patterns — definitively idle
        this.handleIdleTransitions(agent, true);
        this.checkIdleSuspendTimeout(agent.name);
        // An error left on an unchanged screen still has to age into an alert.
        this.checkApiErrors(agent, this.apiErrorLastSeen.get(agent.name) ?? null);
        return;
      }
    }

    const paneOutput = await this.capturePaneOutput(agent);
    if (paneOutput === null) return;

    // Check if the CLI exited back to a bare shell prompt (e.g. session not found)
    if (this.detectCliExit(agent, paneOutput)) {
      this.maybeAutoRecover(agent);
      return;
    }

    this.recordContextPercent(agent, paneOutput);
    this.evaluateIndicators(resolved, paneOutput);
    this.checkApiErrors(agent, findPaneApiErrors(paneOutput));
    this.checkModelDrift(agent);

    const isIdle = this.checkScreenDiff(resolved, paneOutput);
    this.handleIdleTransitions(agent, isIdle);

    this.checkIdleSuspendTimeout(agent.name);

    if (isIdle) {
      await this.handleQueuedReload(agent.name);
    }

    // Update lastActivity on every successful poll so dashboard timestamps stay fresh.
    // Done last to avoid version conflicts with other state updates above.
    const latest = this.db.getAgent(agent.name);
    if (latest) {
      this.db.updateAgentState(agent.name, latest.state, latest.version, {
        lastActivity: new Date().toISOString(),
      });
    }
  }

  /**
   * Capture pane output for an agent. Returns null if capture failed
   * (agent marked as failed as a side-effect, unless the proxy was unreachable).
   */
  private async capturePaneOutput(agent: AgentRecord): Promise<string | null> {
    const captureResult = await this.proxyDispatch(agent.proxyId!, {
      action: 'capture',
      sessionName: sessionName(agent),
      lines: 50,
    });

    if (!captureResult.ok && captureResult.unreachable) {
      // No answer from the proxy says nothing about the agent, and counting it
      // fails every agent on a slow proxy at once. A proxy that has really gone
      // is failed by the heartbeat reaper (proxy-liveness.ts).
      console.warn(`[health] Cannot reach proxy for ${agent.name}, leaving state unchanged: ${captureResult.error}`);
      return null;
    }

    if (!captureResult.ok) {
      const failures = (this.consecutiveFailures.get(agent.name) ?? 0) + 1;
      this.consecutiveFailures.set(agent.name, failures);
      console.warn(`[health] Cannot capture ${agent.name} (${failures}/${HealthMonitor.FAILURE_THRESHOLD}): ${captureResult.error}`);

      if (failures >= HealthMonitor.FAILURE_THRESHOLD) {
        // No pane output available (capture failed) — store last known snapshot
        const lastKnown = this.lastPaneSnapshot.get(agent.name) ?? '';
        this.failureSnapshot.set(agent.name, lastKnown);
        const reason = `Health check failed ${failures}x: ${captureResult.error}`;
        const now = new Date().toISOString();
        this.db.updateAgentState(agent.name, 'failed', agent.version, {
          failedAt: now,
          failureReason: reason,
          lastFailedAt: now,
          lastFailureReason: reason,
        });
        this.db.logEvent(agent.name, 'health_check_failed', undefined, {
          reason: captureResult.error,
          consecutiveFailures: failures,
        });
        this.emitSystemMessage(agent.name, `Failed — health check failed ${failures}x`);
        this.onAgentUpdate(agent.name);
        this.consecutiveFailures.delete(agent.name);
      }
      return null;
    }

    // Reset failure counter on success
    this.consecutiveFailures.delete(agent.name);
    return (captureResult.data as string) ?? '';
  }

  /**
   * Parse context % from pane output and record to DB (read-only — no actions taken).
   * Prefers engine config's contextPattern over hardcoded adapter patterns.
   */
  private recordContextPercent(agent: AgentRecord, paneOutput: string): void {
    let contextPct: number | null = null;

    // Try engine config contextPattern first
    const detection = this.getDetection(agent);
    if (detection?.contextPattern) {
      const lines = paneOutput.split('\n');
      // Search bottom-up through last 20 lines (status bar region)
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) {
        const match = lines[i]?.match(detection.contextPattern);
        if (match?.[1]) {
          const rawValue = parseInt(match[1].replace(/,/g, ''), 10);
          // Determine if value is a percentage or token count:
          // If the matched text contains '%', treat as direct percentage.
          // Otherwise assume token count and convert (200k context window).
          if (match[0].includes('%')) {
            // Already a percentage against the model's real window — use directly.
            contextPct = Math.min(100, rawValue);
          } else {
            // Token count: needs a known window. When it is unknown we leave
            // contextPct null so nothing is recorded and no recycle fires —
            // guessing small would over-report and destroy a healthy agent
            // (see shared/context-window.ts).
            const maxTokens = parseContextWindow(paneOutput);
            if (maxTokens !== null) {
              contextPct = Math.min(100, Math.round((rawValue / maxTokens) * 100));
            }
          }
          break;
        }
      }
    }

    // Fall back to adapter if contextPattern didn't match
    if (contextPct === null) {
      const adapter = getAdapter(agent.engine);
      const contextResult = adapter.parseContextPercent(paneOutput);
      contextPct = contextResult.contextPct;
    }

    if (contextPct === null) {
      this.logContextParseMiss(agent.name, paneOutput);
      return;
    }
    this.ctxParseMissLogged.delete(agent.name);

    // Re-read the agent to avoid stale version conflicts from the poll snapshot
    const latest = this.db.getAgent(agent.name);
    if (!latest || (latest.state !== 'active' && latest.state !== 'idle')) return;
    const tokens = contextTokens(paneOutput, contextPct);
    // The first non-zero reading of a session is its starting size. It is
    // stored on the row, never held in memory, so a restart mid-session keeps
    // it instead of re-capturing a larger one.
    let baselineTokens = latest.baselineTokens;
    let capturedBaseline: number | undefined;
    if (baselineTokens === null && tokens !== null && tokens > 0) {
      capturedBaseline = tokens;
      baselineTokens = capturedBaseline;
    }
    try {
      this.db.updateAgentState(agent.name, latest.state, latest.version, {
        lastContextPct: contextPct,
        lastActivity: new Date().toISOString(),
        ...(capturedBaseline !== undefined ? { baselineTokens: capturedBaseline } : {}),
      });
    } catch { /* version conflict — another operation changed the agent, skip this update */ }
    this.onAgentUpdate(agent.name);

    // Auto-recycle (item Z): when ctx breaches the threshold and the agent is
    // idle, destroy + respawn with a fresh SESSION_ID, leaning on the existing
    // Q v1/v2 handoff snapshot to preserve last-state for the new instance.
    // Gated on:
    //   - latest.state === 'idle' (don't interrupt active work)
    //   - cool-down since the last auto-recycle for this agent
    // Fires async (no await) so the poll loop doesn't block. The lifecycle
    // already has its own three-phase locking — concurrent invocations are
    // safe (subsequent calls just see state ≠ idle and skip).
    this.maybeTriggerAutoRecycle({ ...latest, baselineTokens }, contextPct, tokens);
    this.maybeTriggerIdleReset(latest, contextPct, tokens);
  }

  /**
   * Log a ctx_parse_miss event when the pane shows a standalone occupancy-looking line
   * that no parser read, so a status-line format change is visible instead of silent.
   * Once per episode per agent; a successful parse re-arms it. No occupancy-looking
   * line means no event, since an absent reading is then expected.
   * candidateLines are raw status-bar text: do not export them outside the events table.
   */
  private logContextParseMiss(agentName: string, paneOutput: string): void {
    if (this.ctxParseMissLogged.has(agentName)) return;
    const candidateLines = HealthMonitor.occupancyCandidateLines(paneOutput);
    if (candidateLines.length === 0) return;
    this.ctxParseMissLogged.add(agentName);
    this.db.logEvent(agentName, 'ctx_parse_miss', undefined, { candidateLines });
  }

  /**
   * Lines in the status-bar region that look like an occupancy indicator: a % that opens
   * or closes the line with occupancy wording. Prose that mentions a % mid-sentence
   * (e.g. "my context is at 99% now") does not qualify. Deliberately broader than the
   * parsers, so a changed format still matches.
   */
  private static occupancyCandidateLines(paneOutput: string): string[] {
    const lines = paneOutput.split('\n');
    return lines
      .slice(Math.max(0, lines.length - 20))
      .map(l => l.trim().replace(/^[^\w%]+/, ''))
      .filter(t => {
        if (!/\d\s*%/.test(t)) return false;
        if (!/context|ctx|auto-?compact|until|window|remaining|left|used|full/i.test(t)) return false;
        const starts = /^(?:context\b|ctx\b|\d+\s*%)/i.test(t) || /\bctx:?\s*\d+\s*%/i.test(t); // banner may prefix the model name
        const ends = /(?:\d\s*%|\b(?:full|left|remaining|used|compact|context)|\d(?:\.\d+)?\s*[kKmM]?)$/i.test(t);
        return starts && ends;
      })
      .slice(0, 6);
  }

  /**
   * Recycle an agent that has been idle for IDLE_RESET_AFTER_MS with at least
   * IDLE_RESET_MIN_TOKENS of conversation. An unknown token count does nothing:
   * a guess could recycle a healthy agent. After a reset it stays disarmed until
   * the agent does real work, so a quiet agent is reset once, not every hour.
   */
  maybeTriggerIdleReset(agent: AgentRecord, contextPct: number, tokens: number | null, now: number = Date.now()): void {
    if (HealthMonitor.IDLE_RESET_AFTER_MS <= 0) return;
    if (agent.state !== 'idle') return;
    if (!this.idleSince.has(agent.name)) this.idleSince.set(agent.name, now);
    if (this.idleResetAt.has(agent.name)) return;
    if (tokens === null || tokens < HealthMonitor.IDLE_RESET_MIN_TOKENS) return;
    const idleMs = now - this.idleSince.get(agent.name)!;
    if (idleMs < HealthMonitor.IDLE_RESET_AFTER_MS) return;
    if (now - (this.lastAutoRecycleAt.get(agent.name) ?? 0) < HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS) return;

    this.idleResetAt.set(agent.name, now);
    this.idleSince.delete(agent.name);
    this.lastAutoRecycleAt.set(agent.name, now);
    console.log(
      `[health] ${agent.name}: idle reset triggered (idle ${Math.round(idleMs / 60_000)}min, ~${Math.round(tokens / 1000)}k tokens)`,
    );
    this.db.logEvent(agent.name, 'idle_reset_triggered', undefined, { contextPct, idleMinutes: Math.round(idleMs / 60_000) });
    void this.runAutoRecycle(agent.name);
  }

  /** Record that an agent became active: ends its idle spell, and re-arms idle reset once it is real work. */
  noteActive(agentName: string, now: number = Date.now()): void {
    this.idleSince.delete(agentName);
    const resetAt = this.idleResetAt.get(agentName);
    if (resetAt !== undefined && now - resetAt >= HealthMonitor.IDLE_RESET_STARTUP_MS) {
      this.idleResetAt.delete(agentName);
    }
  }

  /**
   * Background trigger for ctx-threshold auto-recycle. Idempotent + safe to
   * call from the poll hot path (no awaits, no DB writes from this thread —
   * the actual recycle happens off-thread via recycleAgent).
   *
   * NOTE: kept package-private (no `_` prefix) so tests can drive the
   * threshold transitions directly without simulating a full poll cycle.
   */
  /** The recycle settings actually in force, so a missing or mistyped env var shows in the log. */
  describeRecycleConfig(): string {
    const overrides = [...this.recycleThresholdOverrides].map(([name, pct]) => `${name}=${pct}%`).join(', ');
    const budget = this.recycleBudgetTokens > 0
      ? `start+${formatTokensK(this.recycleBudgetTokens)}${this.recycleCeilingTokens > 0 ? ` (cap ${formatTokensK(this.recycleCeilingTokens)})` : ''} when idle, else `
      : '';
    return `auto-recycle at ${budget}${HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT}% when idle, cooldown ${Math.round(HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS / 60_000)}min, wrap-up nudge ${this.recycleNudgeEnabled ? 'on' : 'off'}, overrides: ${overrides || 'none'}`;
  }

  /** The auto-suspend settings actually in force, so a missing or mistyped env var shows in the log. */
  describeSuspendConfig(): string {
    if (this.autoSuspendIdleMs <= 0) return 'auto-suspend disabled (AUTO_SUSPEND_IDLE_MINUTES unset or 0)';
    return `auto-suspend after ${Math.round(this.autoSuspendIdleMs / 60_000)}min idle, cooldown ${Math.round(this.autoSuspendCooldownMs / 60_000)}min`;
  }

  maybeTriggerAutoRecycle(agent: AgentRecord, contextPct: number, tokens: number | null = null): void {
    // Token rule: needs the budget on, no per-agent override, a stored
    // baseline and a token reading. Anything missing falls back to percent.
    const tokenLimit = this.tokenRecycleLimit(agent);
    let threshold = this.recycleThresholdOverrides.get(agent.name) ?? HealthMonitor.AUTO_RECYCLE_THRESHOLD_PCT;
    let reached = contextPct >= threshold;
    let thresholdLabel = `${threshold}%`;
    if (tokenLimit !== null && tokens !== null && tokens > 0) {
      reached = tokens >= tokenLimit;
      // The same limit on the pane's own percent scale, for the wrap-up nudge.
      threshold = Math.round((tokenLimit / tokens) * contextPct);
      thresholdLabel = `${formatTokensK(tokenLimit)} tokens`;
    }
    if (!reached) {
      this.recycleNudged.delete(agent.name);
      this.recycleSkipReason.delete(agent.name);
      return;
    }
    const lastAt = this.lastAutoRecycleAt.get(agent.name) ?? 0;
    const sinceLast = Date.now() - lastAt;
    if (agent.state !== 'idle') {
      // Active work — defer to next poll, but ask the agent to wrap up.
      if (agent.state === 'active' && sinceLast >= HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS) {
        this.maybeSendRecycleNudge(agent.name, contextPct, threshold);
      }
      const changed = this.lastActivityDetected.get(agent.name);
      const seen = changed === undefined ? 'no screen change seen since restart' : `last screen change ${formatAgo(Date.now() - changed)} ago`;
      this.logRecycleSkip(agent.name, `state=${agent.state}`, `ctx=${contextPct}% ≥ ${thresholdLabel}, ${seen}`);
      return;
    }
    if (sinceLast < HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS) {
      // Don't spam — cool-down still active
      const left = HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS - sinceLast;
      this.logRecycleSkip(agent.name, 'cooldown', `ctx=${contextPct}% ≥ ${thresholdLabel}, ${formatAgo(left)} of cooldown left`);
      return;
    }
    this.lastAutoRecycleAt.set(agent.name, Date.now());
    this.recycleNudged.delete(agent.name);
    this.recycleSkipReason.delete(agent.name);
    console.log(
      `[health] ${agent.name}: auto-recycle triggered (ctx=${contextPct}% ≥ ${thresholdLabel}, state=idle)`,
    );
    this.db.logEvent(agent.name, 'auto_recycle_triggered', undefined, { contextPct });
    // Fire-and-forget; recycleAgent handles its own locking + failure paths.
    void this.runAutoRecycle(agent.name);
  }

  /**
   * Log why an agent over its restart point was not recycled. The poll runs
   * every few seconds, so a line is printed only when the reason changes.
   */
  private logRecycleSkip(agentName: string, reason: string, detail: string): void {
    if (this.recycleSkipReason.get(agentName) === reason) return;
    this.recycleSkipReason.set(agentName, reason);
    console.log(`[health] ${agentName}: over restart point but not recycled (${reason}): ${detail}`);
  }

  /** Token count at which the token rule fires, or null when that rule does not apply to this agent. */
  private tokenRecycleLimit(agent: AgentRecord): number | null {
    if (this.recycleBudgetTokens <= 0) return null;
    if (this.recycleThresholdOverrides.has(agent.name)) return null;
    if (agent.baselineTokens === null) return null;
    const target = agent.baselineTokens + this.recycleBudgetTokens;
    return this.recycleCeilingTokens > 0 ? Math.min(target, this.recycleCeilingTokens) : target;
  }

  /** Queue the wrap-up message once per threshold crossing, through the normal message queue. */
  private maybeSendRecycleNudge(agentName: string, contextPct: number, threshold: number): void {
    if (!this.recycleNudgeEnabled || this.recycleNudged.has(agentName)) return;
    this.recycleNudged.add(agentName);
    const text =
      `[system] Your context is at ${contextPct}%, past the ${threshold}% recycle point. ` +
      'Finish the step you are on and do not start new work. Conductor recycles you automatically once you are idle, ' +
      'and the new session picks up from a handoff snapshot (your last 30 tmux lines and last 10 dashboard messages). ' +
      'So end with a short plain-text summary of in-flight state (what is done, what is next, key paths), save anything ' +
      'else worth keeping to your scratch dir or memory, then stop and wait.';
    const dashMsg = this.db.addDashboardMessage(agentName, 'to_agent', text, {
      topic: 'recycle-nudge',
      sourceAgent: 'system',
      targetAgent: agentName,
    });
    const msg = this.db.enqueueMessage({ sourceAgent: null, targetAgent: agentName, envelope: text });
    this.db.linkDashboardMessageToQueue(dashMsg.id, msg.id);
    this.onDashboardMessage(dashMsg);
    this.onQueueUpdate(msg);
    console.log(`[health] recycle nudge sent to ${agentName} at ${contextPct}%`);
    this.db.logEvent(agentName, 'recycle_nudge_sent', undefined, { contextPct });
    this.onSystemMessageQueued(agentName);
  }

  /**
   * Tell the agent's lead it came back from a recycle and went idle without sending
   * anything, so parked work gets re-sent rather than waiting unseen. Skips a lead
   * that is not a registered agent.
   */
  notifyLeadOfRecycle(agent: AgentRecord): void {
    const lead = this.recycleLead(agent);
    if (!lead || !this.db.getAgent(lead)) return;
    const text =
      `[system] ${agent.name} is back after an automatic recycle and went idle without sending anything. ` +
      'If you left it anything to pick up, re-send the brief.';
    const dashMsg = this.db.addDashboardMessage(lead, 'to_agent', text, {
      topic: 'recycle-ready',
      sourceAgent: 'system',
      targetAgent: lead,
    });
    const msg = this.db.enqueueMessage({ sourceAgent: null, targetAgent: lead, envelope: text });
    this.db.linkDashboardMessageToQueue(dashMsg.id, msg.id);
    this.onDashboardMessage(dashMsg);
    this.onQueueUpdate(msg);
    console.log(`[health] told ${lead} that ${agent.name} is back from recycle`);
    this.db.logEvent(agent.name, 'recycle_lead_notified', undefined, { lead });
    this.onSystemMessageQueued(lead);
  }

  /**
   * Alert once per incident when an agent is stuck on API errors, and recycle it
   * when the error is a content-filter refusal: the refused content is in the
   * conversation, so only a fresh session clears it.
   */
  checkApiErrors(agent: AgentRecord, seen: PaneApiErrors | null, now: number = Date.now()): void {
    if (seen) this.apiErrorLastSeen.set(agent.name, seen);
    else this.apiErrorLastSeen.delete(agent.name);
    const { next, action } = stepApiErrorIncident(this.apiErrorIncident.get(agent.name), seen, now);
    if (next) this.apiErrorIncident.set(agent.name, next);
    else this.apiErrorIncident.delete(agent.name);
    if (action === 'none' || !seen) return;

    let recycle = false;
    let outcome = 'It needs a recycle or a look.';
    if (action === 'alert_and_recycle') {
      const last = this.lastAutoRecycleAt.get(agent.name);
      if (last !== undefined && now - last < HealthMonitor.AUTO_RECYCLE_COOLDOWN_MS) {
        outcome = 'It was recycled less than 30 minutes ago and the refusal came back, so it was NOT recycled again. It needs a look.';
      } else {
        recycle = true;
        outcome = 'Recycling it now so it starts a fresh conversation. Re-send anything it was working on.';
      }
    }
    const since = new Date(next!.firstSeen).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const text =
      `[system] ${agent.name} is stuck on an API error since ${since}: "${seen.signature}". ` +
      `Requests it receives fail without an answer. ${outcome}`;
    this.emitSystemMessage(agent.name, text.replace(/^\[system\] /, ''));
    const lead = this.recycleLead(agent);
    if (lead && this.db.getAgent(lead)) {
      const dashMsg = this.db.addDashboardMessage(lead, 'to_agent', text, {
        topic: 'api-error',
        sourceAgent: 'system',
        targetAgent: lead,
      });
      const msg = this.db.enqueueMessage({ sourceAgent: null, targetAgent: lead, envelope: text });
      this.db.linkDashboardMessageToQueue(dashMsg.id, msg.id);
      this.onDashboardMessage(dashMsg);
      this.onQueueUpdate(msg);
      this.onSystemMessageQueued(lead);
    }
    console.log(`[health] ${agent.name}: stuck on API error (${seen.signature}); ${recycle ? 'recycling' : 'alerted'}`);
    this.db.logEvent(agent.name, 'api_error_stuck', undefined, { signature: seen.signature, kind: seen.kind, recycle, lead });
    if (recycle) {
      // The incident stays open: until the new session replaces the pane, polls
      // still see the old error and must not count it as the refusal coming back.
      this.lastAutoRecycleAt.set(agent.name, now);
      void this.runAutoRecycle(agent.name);
    }
  }

  /**
   * Tell the agent's thread and its lead when the model answering it changes.
   * The last model seen is kept in the event log so a change made while the
   * orchestrator was down is still caught on the next read.
   */
  checkModelDrift(agent: AgentRecord, now: number = Date.now()): void {
    if (agent.engine !== 'claude' || !agent.currentSessionId) return;
    const calls = this.modelTail.read(agent.name, agent.currentSessionId);
    if (!calls || calls.length === 0) return;

    let state = this.modelDrift.get(agent.name);
    if (!state) {
      const last = this.db.getLastEvent(agent.name, ['model_baseline', 'model_changed']);
      const model = last?.meta ? (JSON.parse(last.meta) as { model?: string; to?: string }) : null;
      const known = model?.to ?? model?.model;
      if (known) state = { model: known, provider: null, lastAlertAt: null };
    }
    const hadState = state !== undefined;
    const { state: next, changes } = stepModelDrift(state, calls, now);
    if (!next) return;
    this.modelDrift.set(agent.name, next);
    if (!hadState) {
      this.db.logEvent(agent.name, 'model_baseline', undefined, { model: calls[0]!.model, provider: calls[0]!.provider });
    }

    for (const c of changes) {
      this.db.logEvent(agent.name, 'model_changed', undefined, { from: c.from, to: c.to, provider: c.provider, at: c.at, alerted: c.alert });
      console.log(`[health] ${agent.name}: model changed ${c.from} -> ${c.to}${c.alert ? '' : ' (inside quiet period, not announced)'}`);
      if (!c.alert) continue;
      const servedBy = c.provider ? `, served by ${c.provider}` : '';
      const text =
        `[system] ${agent.name}'s model changed from ${c.from} to ${c.to} (first answer at ${c.at || 'unknown time'}${servedBy}). ` +
        'If nobody changed its model or route on purpose, check them.';
      this.emitSystemMessage(agent.name, text.replace(/^\[system\] /, ''));
      const lead = this.recycleLead(agent);
      if (lead && this.db.getAgent(lead)) {
        const dashMsg = this.db.addDashboardMessage(lead, 'to_agent', text, {
          topic: 'model-change',
          sourceAgent: 'system',
          targetAgent: lead,
        });
        const msg = this.db.enqueueMessage({ sourceAgent: null, targetAgent: lead, envelope: text });
        this.db.linkDashboardMessageToQueue(dashMsg.id, msg.id);
        this.onDashboardMessage(dashMsg);
        this.onQueueUpdate(msg);
        this.onSystemMessageQueued(lead);
      }
    }
  }

  /**
   * On the first idle after an auto-recycle, tell the lead only if the agent sent
   * nothing since it came back. An agent that reported in has already told the lead
   * it is back; one that went quiet may have dropped its restart steps.
   */
  settleRecycleNotice(agentName: string): void {
    const since = this.pendingRecycleNotice.get(agentName);
    if (since === undefined) return;
    this.pendingRecycleNotice.delete(agentName);
    if (this.db.agentSentMessageSince(agentName, since)) {
      this.db.logEvent(agentName, 'recycle_lead_notice_skipped', undefined, { since });
      return;
    }
    // A stuck agent also sends nothing, and the lead already has the stuck alert.
    // "It is back, re-send the brief" would contradict that alert.
    const stuck = this.db.getLastEvent(agentName, ['api_error_stuck']);
    if (stuck && stuck.createdAt >= since) {
      this.db.logEvent(agentName, 'recycle_lead_notice_skipped', undefined, { since, reason: 'api_error_stuck' });
      return;
    }
    const agent = this.db.getAgent(agentName);
    if (agent) this.notifyLeadOfRecycle(agent);
  }

  private async runAutoRecycle(agentName: string): Promise<void> {
    try {
      const lifecycleCtx = this.makeLifecycleCtx();
      const recycled = await recycleAgent(lifecycleCtx, agentName);
      this.recycleNudged.delete(agentName);
      this.onAgentUpdate(agentName);
      // recycleAgent returns without throwing when the recycle was interrupted.
      if (recycled.state === 'active') {
        this.pendingRecycleNotice.set(agentName, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
      }
    } catch (err) {
      console.warn(
        `[health] ${agentName}: auto-recycle failed: ${(err as Error).message}`,
      );
      // Clear the cool-down marker so we can retry on next poll if the agent
      // is still above threshold (recycleAgent might have failed for a
      // transient reason like a brief tmux race).
      this.lastAutoRecycleAt.delete(agentName);
    }
  }

  /**
   * Idle transitions — augmented by engine detection config when available.
   *
   * - active → idle: screen unchanged / idle pattern matched
   * - idle → active: screen changed / active pattern matched
   */
  private handleIdleTransitions(agent: AgentRecord, isIdle: boolean): void {
    if (agent.state === 'active' && isIdle) {
      // Enforce grace period — don't transition to idle if recent activity was detected
      const detection = this.compiledDetection.get(agent.engine);
      const graceMs = detection?.config.activeGraceMs ?? HealthMonitor.ACTIVE_GRACE_MS;
      // `lastActivityDetected` is in-memory and empty after an orchestrator
      // restart, so "never observed" must stay distinct from a timestamp.
      // Defaulting it to 0 made the sentinel arithmetic as a 1970 date and
      // logged `grace elapsed=1787067671828ms` (~56,000 years) on the first
      // pass after every boot — alarming, and it hid the real meaning: there is
      // no observed activity to hold the agent active against.
      const lastActivity = this.lastActivityDetected.get(agent.name);
      if (lastActivity !== undefined && Date.now() - lastActivity < graceMs) {
        return; // Still within grace period, stay active
      }
      const current = this.db.getAgent(agent.name);
      if (current && current.state === 'active') {
        const graceNote = lastActivity === undefined
          ? 'no activity observed since restart'
          : `grace elapsed=${Date.now() - lastActivity}ms`;
        console.log(`[health] ${agent.name}: active → idle (unchanged=${this.unchangedCount.get(agent.name) ?? 0}, ${graceNote})`);
        this.db.updateAgentState(agent.name, 'idle', current.version, {
          lastActivity: new Date().toISOString(),
        });
        this.db.logEvent(agent.name, 'idle_detected');
        this.onAgentUpdate(agent.name);
        this.onIdleDetected(agent.name);
        this.settleRecycleNotice(agent.name);
      }
    } else if (agent.state === 'idle' && !isIdle) {
      const current = this.db.getAgent(agent.name);
      if (current && current.state === 'idle') {
        console.log(`[health] ${agent.name}: idle → active (screen changed)`);
        this.noteActive(agent.name);
        this.db.updateAgentState(agent.name, 'active', current.version, {
          lastActivity: new Date().toISOString(),
        });
        this.db.logEvent(agent.name, 'activity_detected');
        this.onAgentUpdate(agent.name);
      }
    }
  }

  /**
   * Check if an idle agent has exceeded the suspend timeout.
   * Currently logs only — auto-suspend is not implemented yet.
   */
  /**
   * Detect if the CLI has exited back to a bare shell prompt.
   * This happens when `claude --resume <id>` fails (e.g. "No conversation found")
   * or the CLI crashes. The tmux session stays alive but shows a bash prompt.
   *
   * Uses two complementary signals for cross-platform reliability:
   * 1. Shell prompt patterns (bash $, zsh %, fish >, root #)
   * 2. Known CLI exit messages in the pane output
   *
   * Requires 2 consecutive detections to avoid false positives during spawn.
   * Returns true if exit was detected (agent marked as failed), false otherwise.
   */
  private detectCliExit(agent: AgentRecord, paneOutput: string): boolean {
    const key = `shell_${agent.name}`;
    const lines = paneOutput.split('\n');

    // Grace period after healing: stale error text may linger in the scrollback
    // for a few poll cycles. Suppress exit detection for 60s after a heal event.
    const healed = this.healedAt.get(agent.name);
    if (healed !== undefined && Date.now() - healed < 60_000) {
      this.consecutiveFailures.delete(key);
      return false;
    }

    // Find the last non-empty line
    let lastLine = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]!.trim();
      if (trimmed) { lastLine = trimmed; break; }
    }

    // Signal 1: Known CLI exit messages in RECENT output only (last 8 lines).
    // Only scanning recent lines prevents stale error text in tmux scrollback
    // from re-triggering false positives after an agent heals and restarts.
    // Patterns are shared with lifecycle.ts so the capture step strips the same
    // failure lines before extracting a UUID — see cli-failure-patterns.ts.
    const recentLines = lines.slice(-8).join('\n');
    const hasExitMessage = cliFailurePatterns.some(re => re.test(recentLines));

    // Signal 2: Bare shell prompt at the bottom of the pane.
    // Patterns shared with routes.recoverFailedAgents via
    // cli-failure-patterns.ts so the same "bare zsh / bash" detection
    // is used to (a) catch exits during normal polling and (b) refuse
    // to self-heal an agent whose pane was recreated externally
    // without restarting the CLI inside it.
    const isShellPrompt = shellPromptPatterns.some(re => re.test(lastLine));

    // Need at least one signal
    if (!isShellPrompt && !hasExitMessage) {
      this.consecutiveFailures.delete(key);
      return false;
    }

    const count = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.set(key, count);

    if (count < 2) return false; // need 2 consecutive to confirm

    // Determine reason from recent pane context
    let reason = 'CLI exited to shell prompt';
    if (/No conversation found/i.test(recentLines)) {
      reason = 'CLI session not found — resume failed';
    } else if (/command not found/i.test(recentLines)) {
      reason = 'CLI binary not found';
    } else if (hasExitMessage) {
      reason = 'CLI exited unexpectedly';
    }

    console.warn(`[health] ${agent.name}: ${reason}`);
    // Snapshot pane at failure time so heal detection can distinguish stale output
    this.failureSnapshot.set(agent.name, paneOutput);

    // On confirmed resume failure, clear the dead session id so the next
    // recovery falls through to the `start` hook instead of looping on the
    // same dead UUID (PR #11). resolveResumeOrStartHook picks the resume hook
    // whenever currentSessionId OR capturedVars.SESSION_ID is set, so both must
    // be cleared.
    //
    // But clearing is destructive: it discards the only pointer to a transcript
    // that may still be on disk. Two failures look identical in the pane and
    // need opposite handling — an id that never existed (clear it) versus one
    // whose transcript IS on disk and failed to resume for some other reason
    // (keep it; clearing would throw away recoverable context). Disk presence
    // is the discriminator; 'unknown' keeps the old clear-it behaviour so a
    // deployment without CLAUDE_PROJECTS_DIR is unchanged. Sparing is granted
    // once per id — see sparedSessionId.
    const isResumeFailure = reason === 'CLI session not found — resume failed';
    const failedSessionId = agent.currentSessionId ?? agent.capturedVars?.['SESSION_ID'] ?? null;
    const alreadySpared = failedSessionId !== null
      && this.sparedSessionId.get(agent.name) === failedSessionId;
    const recoverable = isResumeFailure
      && !alreadySpared
      && (findSessionTranscript(agent.currentSessionId) === 'present'
        || findSessionTranscript(agent.capturedVars?.['SESSION_ID']) === 'present');
    const clearSessionId = isResumeFailure && !recoverable;
    const now = new Date().toISOString();
    this.db.updateAgentState(agent.name, 'failed', agent.version, {
      failedAt: now,
      failureReason: reason,
      lastFailedAt: now,
      lastFailureReason: reason,
      ...(clearSessionId ? { currentSessionId: null } : {}),
    });
    if (clearSessionId) {
      this.db.updateAgentCapturedVar(agent.name, 'SESSION_ID', null);
      // Name the loss explicitly, but only when there was something to lose —
      // an agent with no session id on the row discards nothing. Without this
      // the next recovery fresh-spawns and the discarded context is invisible.
      this.sparedSessionId.delete(agent.name);
      if (failedSessionId) {
        const why = alreadySpared ? 'transcript on disk but resume failed twice' : 'no transcript on disk';
        console.warn(`[health] ${agent.name}: CONTEXT-LOST — discarding session ${failedSessionId} (${why})`);
        this.db.logEvent(agent.name, 'context_lost', undefined, {
          reason,
          why,
          discardedSessionId: agent.currentSessionId,
          discardedCapturedSessionId: agent.capturedVars?.['SESSION_ID'] ?? null,
        });
      }
    } else if (recoverable && failedSessionId) {
      this.sparedSessionId.set(agent.name, failedSessionId);
      console.warn(`[health] ${agent.name}: resume failed but a transcript exists on disk — keeping session ${failedSessionId} for one retry`);
    }
    this.db.logEvent(agent.name, 'cli_exit_detected', undefined, { reason, lastLine });
    this.emitSystemMessage(agent.name, `Failed — ${reason}`);
    this.onAgentUpdate(agent.name);
    this.cleanupAgent(agent.name);
    return true;
  }

  /**
   * Poll a failed agent to see if its CLI has been manually revived in tmux.
   * Only captures pane output and checks for healing — no idle detection or indicators.
   */
  private async pollFailedAgent(agentSnapshot: AgentRecord): Promise<void> {
    const agent = this.db.getAgent(agentSnapshot.name);
    if (!agent || agent.state !== 'failed' || !agent.proxyId) return;

    const captureResult = await this.proxyDispatch(agent.proxyId, {
      action: 'capture',
      sessionName: sessionName(agent),
      lines: 50,
    });

    if (!captureResult.ok) return; // can't reach pane — still failed

    const paneOutput = (captureResult.data as string) ?? '';
    this.detectCliHealed(agent, paneOutput);
  }

  /**
   * Detect if a failed agent's CLI has been revived (e.g. manual tmux injection).
   * Mirrors detectCliExit() structure: checks for CLI-alive signals, requires 2
   * consecutive detections to avoid false positives during pane transitions.
   *
   * CLI-alive signals (any one sufficient):
   * - Claude Code status bar text: "bypass permissions", "tokens", "current:"
   * - Active input prompt (❯) without a shell prompt at bottom
   * - Known CLI UI patterns in the pane output
   *
   * Counter-signal (blocks healing):
   * - Shell prompt patterns at the bottom of the pane (same as detectCliExit)
   */
  private detectCliHealed(agent: AgentRecord, paneOutput: string): boolean {
    const key = `heal_${agent.name}`;
    const lines = paneOutput.split('\n');

    // Find the last non-empty line
    let lastLine = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]!.trim();
      if (trimmed) { lastLine = trimmed; break; }
    }

    // Shell prompt at bottom means CLI is NOT alive — patterns shared with
    // detectCliExit + routes.recoverFailedAgents via cli-failure-patterns.ts.
    if (shellPromptPatterns.some(re => re.test(lastLine))) {
      this.consecutiveFailures.delete(key);
      return false;
    }

    // Require a failure snapshot to exist — if we didn't witness the failure
    // (e.g. after orchestrator restart), we can't distinguish stale from revived.
    const failSnap = this.failureSnapshot.get(agent.name);
    if (failSnap === undefined) {
      // First poll of this failed agent since (re)start — capture baseline snapshot
      // but don't heal. Next poll can compare against this baseline.
      this.failureSnapshot.set(agent.name, paneOutput);
      this.consecutiveFailures.delete(key);
      return false;
    }
    // Pane must differ from failure snapshot — stale output can't trigger healing
    if (paneOutput === failSnap) {
      this.consecutiveFailures.delete(key);
      return false;
    }

    // CLI-alive signals anywhere in the pane output
    const cliAlivePatterns = [
      /bypass permissions/i,           // Claude Code permission mode
      /\btokens?$/m,                   // status bar token count
      /current:\s*\d+(\.\d+)?/,       // context usage display
      /\bcontext\s+\d+%/i,            // context percentage
      /❯/,                             // Claude Code input prompt
      /^>\s+/m,                        // Claude Code continuation prompt
    ];
    const hasCliSignal = cliAlivePatterns.some(re => re.test(paneOutput));

    if (!hasCliSignal) {
      this.consecutiveFailures.delete(key);
      return false;
    }

    // Require 2 consecutive detections (same pattern as detectCliExit)
    const count = (this.consecutiveFailures.get(key) ?? 0) + 1;
    this.consecutiveFailures.set(key, count);

    if (count < 2) return false;

    this.consecutiveFailures.delete(key);
    this.failureSnapshot.delete(agent.name);
    this.healedAt.set(agent.name, Date.now());
    console.log(`[health] ${agent.name}: CLI detected alive in tmux — healing`);

    // Clear tmux scrollback so stale error messages don't re-trigger detectCliExit().
    if (agent.proxyId) {
      this.proxyDispatch(agent.proxyId, {
        action: 'clear_history',
        sessionName: sessionName(agent),
      }).catch(() => { /* best-effort — non-fatal if pane is gone */ });
    }

    this.db.updateAgentState(agent.name, 'active', agent.version, {
      failedAt: null,
      failureReason: null,
    });
    this.db.logEvent(agent.name, 'cli_healed', undefined, {
      reason: 'CLI detected alive in tmux pane',
      lastLine,
    });
    this.emitSystemMessage(agent.name, 'Healed — CLI detected alive');
    this.onAgentUpdate(agent.name);
    return true;
  }

  /**
   * Clean up all per-agent tracking maps to prevent memory leaks
   * when an agent is removed or transitions to a terminal state.
   */
  cleanupAgent(name: string): void {
    this.lastPaneSnapshot.delete(name);
    this.unchangedCount.delete(name);
    this.consecutiveFailures.delete(name);
    this.consecutiveFailures.delete(`shell_${name}`);
    this.consecutiveFailures.delete(`heal_${name}`);
    this.lastActivityTs.delete(name);
    this.healedAt.delete(name);
    this.activeIndicators.delete(name);
    this.compiledIndicators.delete(name);
    // Note: failureSnapshot intentionally NOT deleted here — it's needed
    // by detectCliHealed() after the agent transitions to failed state.
  }

  /**
   * Suspend an agent that has been idle past the threshold. Disabled when the
   * threshold is 0. The clock is the monitor's own first-seen-idle time: the
   * DB lastActivity is refreshed on every poll, so it cannot measure idleness.
   */
  checkIdleSuspendTimeout(agentName: string, now: number = Date.now()): void {
    const agent = this.db.getAgent(agentName);
    if (!agent || agent.state !== 'idle') {
      this.suspendIdleSince.delete(agentName);
      return;
    }
    if (this.autoSuspendIdleMs <= 0) return;
    if (!this.suspendIdleSince.has(agentName)) this.suspendIdleSince.set(agentName, now);
    const idleMs = now - this.suspendIdleSince.get(agentName)!;
    if (idleMs <= this.autoSuspendIdleMs) return;
    if (this.autoSuspendInFlight.has(agentName)) return;
    if (now - (this.lastAutoSuspendAttemptAt.get(agentName) ?? 0) < this.autoSuspendCooldownMs) return;
    this.autoSuspendInFlight.add(agentName);
    void this.runAutoSuspend(agent, idleMs, now);
  }

  /** Guards, then suspend. Any doubt (lock, queue, unreadable process list) means do not suspend. */
  async runAutoSuspend(agent: AgentRecord, idleMs: number, now: number = Date.now()): Promise<void> {
    const name = agent.name;
    this.autoSuspendInFlight.add(name);
    try {
      if (!this.allowsAutoSuspend(agent)) return; // persona opted out
      if (this.db.hasPendingMessages(name)) return;
      if (this.locks.isLocked(name)) return; // lifecycle op in flight

      this.lastAutoSuspendAttemptAt.set(name, now);
      const blocker = await this.findBlockingProcess(agent);
      if (blocker !== null) {
        console.log(`[health] ${name}: auto-suspend skipped, ${blocker}`);
        this.db.logEvent(name, 'auto_suspend_skipped', undefined, { reason: blocker });
        return;
      }

      // Re-check: the process scan awaited, so state may have moved.
      const latest = this.db.getAgent(name);
      if (!latest || latest.state !== 'idle') return;
      if (this.db.hasPendingMessages(name) || this.locks.isLocked(name)) return;

      console.log(`[health] ${name}: auto-suspend triggered (idle ${Math.round(idleMs / 60_000)}min)`);
      this.db.logEvent(name, 'auto_suspend_triggered', undefined, { idleMinutes: Math.round(idleMs / 60_000) });
      this.suspendIdleSince.delete(name);
      await this.suspendAgentFn(this.makeLifecycleCtx(), name);
      this.onAgentUpdate(name);
    } catch (err) {
      console.warn(`[health] ${name}: auto-suspend failed: ${(err as Error).message}`);
    } finally {
      this.autoSuspendInFlight.delete(name);
    }
  }

  /**
   * Describe the first process under the agent's pane that suspending would
   * kill, or null when only claude, shells and MCP servers are there. Returns
   * a reason string on any query failure too, so an unknown tree never suspends.
   * Runs through the proxy because the orchestrator is in Docker and the
   * processes are on the host. Uses the existing display_message and exec
   * actions, so the proxy needs no change.
   */
  private async findBlockingProcess(agent: AgentRecord): Promise<string | null> {
    const proxyId = agent.proxyId;
    if (!proxyId) return 'no proxy';
    try {
      const pidRes = await this.proxyDispatch(proxyId, {
        action: 'display_message',
        sessionName: sessionName(agent),
        format: '#{pane_pid}',
      } as ProxyCommand);
      const panePid = Number.parseInt(String(pidRes.data ?? ''), 10);
      if (!pidRes.ok || !Number.isInteger(panePid) || panePid <= 0) return 'could not read pane pid';
      const psRes = await this.proxyDispatch(proxyId, {
        action: 'exec',
        command: 'ps -axo pid=,ppid=,command=',
        timeoutMs: 5_000,
      } as ProxyCommand);
      if (!psRes.ok || typeof psRes.data !== 'string') return 'could not list processes';
      return findBlockingDescendant(psRes.data, panePid);
    } catch (err) {
      return `process scan failed: ${(err as Error).message}`;
    }
  }

  /**
   * Handle a queued reload when the agent is waiting for input.
   */
  private async handleQueuedReload(agentName: string): Promise<void> {
    const latest = this.db.getAgent(agentName);
    if (latest && latest.reloadQueued) {
      await this.handleReload(latest);
    }
  }

  private async handleReload(agent: AgentRecord): Promise<void> {
    try {
      const lifecycleCtx = this.makeLifecycleCtx();
      await reloadAgent(lifecycleCtx, agent.name, {
        immediate: true,
        task: agent.reloadTask ?? undefined,
      });
      this.onAgentUpdate(agent.name);
    } catch (err) {
      console.error(`[health] Reload failed for ${agent.name}:`, err);
      this.onAgentUpdate(agent.name);
    }
  }

  /**
   * Check if an agent that just failed should be auto-recovered.
   * Reads the engine's detection config for the autoRecover flag.
   * Fires asynchronously — does not block the poll cycle.
   *
   * Exponential backoff on consecutive failures: prevents a persistently
   * wedged agent (bad persona, missing file, broken host config) from
   * burning through retry attempts in seconds. Without throttling, a
   * single bad spawn loops with spawnCount climbing ~5 per minute until
   * the operator intervenes. Schedule below — failure 1 retries
   * immediately (matches pre-backoff behaviour); failures 2-4 escalate;
   * failure 5+ caps at 15 minutes so the agent never gets entirely
   * abandoned. Counter resets on successful recovery.
   */
  private maybeAutoRecover(agent: AgentRecord): void {
    const resolved = this.resolveAgent(agent);
    const detection = this.getDetection(resolved);
    if (!detection?.config.autoRecover) return;

    const now = Date.now();
    const tracked = this.recoverFailures.get(agent.name) ?? { count: 0, lastAttemptAt: 0 };
    const minDelayMs = autoRecoverBackoffMs(tracked.count);
    const sinceLast = now - tracked.lastAttemptAt;
    if (tracked.count > 0 && sinceLast < minDelayMs) {
      const remainingMs = minDelayMs - sinceLast;
      console.log(`[health] ${agent.name}: autoRecover throttled — ${tracked.count} consecutive failures, ${Math.ceil(remainingMs / 1000)}s remaining before next attempt`);
      this.db.logEvent(agent.name, 'auto_recover_throttled', undefined, {
        consecutiveFailures: tracked.count,
        remainingMs,
      });
      return;
    }

    console.log(`[health] ${agent.name}: autoRecover enabled — scheduling recovery (attempt ${tracked.count + 1})`);
    this.db.logEvent(agent.name, 'auto_recover_triggered', undefined, {
      consecutiveFailures: tracked.count,
    });
    this.emitSystemMessage(agent.name, 'Auto-recovering...');
    this.recoverFailures.set(agent.name, { count: tracked.count + 1, lastAttemptAt: now });

    // Fire-and-forget — recovery is a full lifecycle operation
    const lifecycleCtx = this.makeLifecycleCtx();
    recoverAgent(lifecycleCtx, agent.name).then(() => {
      console.log(`[health] ${agent.name}: auto-recovery completed`);
      // Success — clear the failure counter so the next failure (if any)
      // gets an immediate retry rather than starting backed-off.
      this.recoverFailures.delete(agent.name);
      this.onAgentUpdate(agent.name);
    }).catch((err) => {
      console.error(`[health] ${agent.name}: auto-recovery failed:`, err);
      this.onAgentUpdate(agent.name);
    });
  }

  /** Emit a lifecycle event as a system message in the agent's chat thread. */
  private emitSystemMessage(agentName: string, label: string): void {
    const msg = this.db.addDashboardMessage(agentName, 'from_agent', `[system] ${label}`, {
      topic: 'lifecycle',
      sourceAgent: 'system',
    });
    this.onDashboardMessage(msg);
  }

  /** Get currently active indicators for an agent. */
  getActiveIndicators(agentName: string): ActiveIndicator[] {
    return this.activeIndicators.get(agentName) ?? [];
  }

  /**
   * Evaluate indicator definitions against pane output.
   * Compiles regexes once and caches them, invalidating when the indicators JSON changes.
   * Only fires the onIndicatorUpdate callback when the set of matched indicators changes.
   */
  private evaluateIndicators(agent: AgentRecord, paneOutput: string): void {
    if (!agent.indicators) {
      if (this.activeIndicators.has(agent.name)) {
        this.activeIndicators.delete(agent.name);
        this.compiledIndicators.delete(agent.name);
        this.onIndicatorUpdate(agent.name, []);
      }
      return;
    }

    // Compile regexes once, invalidate if indicators JSON changed
    const cached = this.compiledIndicators.get(agent.name);
    if (!cached || cached.json !== agent.indicators) {
      try {
        const defs: IndicatorDefinition[] = JSON.parse(agent.indicators);
        const entries: Array<{ def: IndicatorDefinition; re: RegExp }> = [];
        for (const d of defs) {
          try {
            entries.push({ def: d, re: new RegExp(d.regex) });
          } catch { /* skip invalid regex */ }
        }
        this.compiledIndicators.set(agent.name, { json: agent.indicators, entries });
      } catch { return; }
    }

    const compiled = this.compiledIndicators.get(agent.name);
    if (!compiled) return;

    const stripped = HealthMonitor.stripAnsi(paneOutput);
    const allLines = stripped.split('\n');
    const active: ActiveIndicator[] = [];

    for (const { def, re } of compiled.entries) {
      // Indicators with a `lines: N` constraint evaluate only against the last
      // N lines of the pane — prevents stale-scrollback false-persistence
      // (spinner-line text staying matched after agent goes idle). Without
      // the constraint, regex matches against the full pane snapshot.
      const haystack = def.lines && def.lines < allLines.length
        ? allLines.slice(-def.lines).join('\n')
        : stripped;
      const match = re.exec(haystack);
      if (match) {
        // Interpolate $N capture group references in actions and badge
        const interpolated = def.actions ? interpolateIndicatorActions(def.actions, match) : undefined;
        const badge = interpolateCaptureGroups(def.badge, match);
        active.push({ id: def.id, badge, style: def.style, ...(interpolated ? { actions: interpolated } : {}) });
      }
    }

    const prev = this.activeIndicators.get(agent.name) ?? [];
    const fingerprint = (list: ActiveIndicator[]) => list.map(i =>
      i.id + ':' + (i.actions ? Object.keys(i.actions).join('+') : '')
    ).join(',');

    this.activeIndicators.set(agent.name, active);
    if (fingerprint(prev) !== fingerprint(active)) {
      this.onIndicatorUpdate(agent.name, active);
    }
  }

  private makeLifecycleCtx(): LifecycleContext {
    return {
      db: this.db,
      locks: this.locks,
      proxyDispatch: this.proxyDispatch,
      orchestratorHost: this.orchestratorHost,
    };
  }
}

// ── Indicator capture group interpolation ──

/** Replace $1, $2, etc. in a string with regex match capture groups. */
function interpolateCaptureGroups(text: string | undefined, match: RegExpExecArray): string {
  if (!text) return '';
  return text.replace(/\$(\d+)/g, (_m, idx) => {
    const i = parseInt(idx, 10);
    return match[i] ?? '';
  });
}

/** Interpolate $N references in pipeline steps. */
function interpolateStepGroups(steps: PipelineStep[], match: RegExpExecArray): PipelineStep[] {
  return steps.map(step => {
    if (step.type === 'keystroke') {
      return { ...step, key: interpolateCaptureGroups(step.key, match) };
    }
    if (step.type === 'shell') {
      return { ...step, command: interpolateCaptureGroups(step.command, match) };
    }
    return step;
  });
}

/** Interpolate $N in both action keys and pipeline step values. */
function interpolateIndicatorActions(
  actions: Record<string, PipelineStep[]>,
  match: RegExpExecArray,
): Record<string, PipelineStep[]> {
  const result: Record<string, PipelineStep[]> = {};
  for (const [key, steps] of Object.entries(actions)) {
    const interpolatedKey = interpolateCaptureGroups(key, match);
    result[interpolatedKey] = interpolateStepGroups(steps, match);
  }
  return result;
}

/** Non-negative integer token count from an env value; anything else (unset, junk, negative) is 0, meaning off. */
export function parseTokenCount(raw: string | undefined): number {
  const n = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatTokensK(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

/** Whole minutes for a duration, or seconds under a minute. */
export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.round(s / 60)}min`;
}

/**
 * Parses `name:pct` pairs separated by commas. An entry that is malformed or
 * outside 1-100 is skipped with a warning, so the agent keeps the global
 * threshold rather than recycling at a value nobody meant.
 */
export function parseRecycleThresholdOverrides(raw: string | undefined): Map<string, number> {
  const overrides = new Map<string, number>();
  if (!raw) return overrides;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const match = /^([A-Za-z0-9_-]+):(\d{1,3})$/.exec(trimmed);
    const pct = match ? Number(match[2]) : NaN;
    if (!match || pct < 1 || pct > 100) {
      console.warn(`[health] ignoring AUTO_RECYCLE_THRESHOLD_OVERRIDES entry "${trimmed}" (expected name:1-100)`);
      continue;
    }
    overrides.set(match[1]!, pct);
  }
  return overrides;
}

/**
 * Tokens in context: the count the status line prints when it has one,
 * otherwise percent x model window. The printed percent is of the auto-compact
 * window, not the model window, so the fallback overstates usage on panes that
 * print no count; it is kept so older status lines still get a reading.
 */
export function contextTokens(paneOutput: string, contextPct: number): number | null {
  const printed = parseContextTokens(paneOutput);
  if (printed !== null) return printed;
  const windowTokens = parseContextWindow(paneOutput);
  return windowTokens === null ? null : Math.round((contextPct / 100) * windowTokens);
}
