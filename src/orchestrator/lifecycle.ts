/**
 * Agent lifecycle operations: spawn, resume, suspend, destroy, reload.
 * Integrates with engine adapters, tmux proxy, and persistence.
 *
 * Long-running operations (spawn, suspend, resume, reload) use a three-phase
 * locking pattern to avoid holding locks across slow proxy calls and sleeps:
 *
 *   Phase 1 (lock): validate → transition to intermediate state → release
 *   Phase 2 (no lock): slow work (proxy calls, sleeps)
 *   Phase 3 (lock): re-read → validate intermediate state → finalize
 *
 * Intermediate states ('spawning', 'suspending', 'resuming') act as claims —
 * concurrent callers see the agent is in transition and back off.
 * Watchdog timers mark agents 'failed' if operations hang.
 *
 * Short operations (interrupt, compact, kill, deliver) use single-phase locks.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from './database.ts';
import type { DashboardMessage } from '../shared/types.ts';
import type { LockManager } from '../shared/lock.ts';
import type { ProxyCommand, ProxyResponse, AgentRecord, PipelineStep } from '../shared/types.ts';
import { sessionName, requireProxy, canSuspend, canResume } from '../shared/agent-entity.ts';
import { shellQuote, sleep } from '../shared/utils.ts';
import { applyRoute, isOverlayRoute, routeLaunchEnv } from './gateway-route.ts';
import { getAdapter } from './adapters/index.ts';
import { resolvePersonaPath, loadPersona, composeSystemPrompt, getPersonasDir, toHostPath, parseFrontmatter } from './persona.ts';
import { resolveHook, startHookCarriesTask } from './hook-resolver.ts';
import type { HookResult, TemplateVars } from './hook-resolver.ts';
import type { AccountStore } from './accounts.ts';
import { resolveEffectiveConfig } from './engine-config-resolver.ts';
import { stripCliFailureLines } from './cli-failure-patterns.ts';
import { findSessionTranscript } from './session-transcript.ts';

export type LifecycleContext = {
  db: Database;
  locks: LockManager;
  proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  orchestratorHost: string;
  accountStore?: AccountStore;
  /**
   * Callback to signal that a lifecycle operation completed for an agent.
   * Used to coordinate cool-down periods with the message dispatcher (Race 2 fix).
   */
  onLifecycleOp?: (agentName: string) => void;
};

// Timeouts and delays — configurable via env vars for tuning in different environments
const SPAWN_TIMEOUT_MS = parseInt(process.env['SPAWN_TIMEOUT_MS'] ?? '30000', 10);
const SUSPEND_TIMEOUT_MS = parseInt(process.env['SUSPEND_TIMEOUT_MS'] ?? '60000', 10);
const RESUME_TIMEOUT_MS = parseInt(process.env['RESUME_TIMEOUT_MS'] ?? '60000', 10);
const RELOAD_TIMEOUT_MS = parseInt(process.env['RELOAD_TIMEOUT_MS'] ?? '90000', 10);
const RENAME_DELAY_MS = parseInt(process.env['RENAME_DELAY_MS'] ?? '3000', 10);
const EXIT_WAIT_MS = parseInt(process.env['EXIT_WAIT_MS'] ?? '10000', 10);
const POST_SPAWN_ACTIVE_DELAY_MS = parseInt(process.env['POST_SPAWN_ACTIVE_DELAY_MS'] ?? '2000', 10);
const POST_RENAME_TASK_DELAY_MS = parseInt(process.env['POST_RENAME_TASK_DELAY_MS'] ?? '1000', 10);
const TASK_SUBMIT_CHECK_DELAY_MS = parseInt(process.env['TASK_SUBMIT_CHECK_DELAY_MS'] ?? '2000', 10);
const TASK_SUBMIT_RETRIES = 2;
const INPUT_BOX_READY_TIMEOUT_MS = parseInt(process.env['INPUT_BOX_READY_TIMEOUT_MS'] ?? '10000', 10);
const INPUT_BOX_POLL_MS = parseInt(process.env['INPUT_BOX_POLL_MS'] ?? '500', 10);
const INTERRUPT_KEY_DELAY_MS = parseInt(process.env['INTERRUPT_KEY_DELAY_MS'] ?? '300', 10);
const PASTE_INGEST_DELAY_MAX_MS = parseInt(process.env['PASTE_INGEST_DELAY_MAX_MS'] ?? '12000', 10);

/** Wait between a paste and its Enter: ~1 ms per character, at least 100 ms, at most the cap. */
export function pasteIngestDelayMs(textLength: number, maxMs: number = PASTE_INGEST_DELAY_MAX_MS): number {
  return Math.min(Math.max(100, textLength), maxMs);
}

function prependExports(cmd: string, entries: Array<[string, string]>): string {
  const assignments = entries.map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ');
  return `export ${assignments} && ${cmd}`;
}

/**
 * Load the per-agent LiteLLM virtual-key map from
 * `$AGENTIC_COLLAB_CONFIG_DIR/litellm-keys.json` (default /config/agentic-collab).
 * Returns an empty object if the file is missing or unparseable — that is a
 * normal/expected state when LiteLLM is not in use.
 *
 * Cached per orchestrator process. Re-read by recycling the orchestrator (or
 * adding the file to a watch list if we ever need hot-reload — not needed for
 * Phase 1; key rotation is a planned-event flow).
 */
let _litellmKeysCache: Record<string, string> | null = null;
function loadLitellmKeys(): Record<string, string> {
  if (_litellmKeysCache !== null) return _litellmKeysCache;
  const configDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'] ?? '/config/agentic-collab';
  const path = join(configDir, 'litellm-keys.json');
  if (!existsSync(path)) { _litellmKeysCache = {}; return _litellmKeysCache; }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [agent, key] of Object.entries(parsed)) {
      if (typeof key === 'string' && key.length > 0) out[agent] = key;
    }
    _litellmKeysCache = out;
    return out;
  } catch (err) {
    console.warn(`[lifecycle] failed to parse ${path}: ${(err as Error).message}`);
    _litellmKeysCache = {};
    return _litellmKeysCache;
  }
}

/** Wrap a launch command with base exports plus persona-defined launch env.
 *  Exported for test access only — production callers use it via the wrapping
 *  helpers below. */
export function withLaunchEnv(agent: AgentRecord, cmd: string, personaFile: string, accountHome?: string): string {
  const baseEntries: Array<[string, string]> = [
    ['COLLAB_AGENT', agent.name],
    ['COLLAB_PERSONA_FILE', personaFile],
  ];
  // Inject HOME override for account-based credential isolation
  if (accountHome) {
    baseEntries.push(['HOME', accountHome]);
  }
  // LiteLLM proxy injection (Phase 1, /pages/brain-litellm-pilot). Two-gate
  // opt-in: LITELLM_PROXY_ENABLED=true AND the agent has a provisioned virtual
  // key in litellm-keys.json. Both must hold or we pass through to direct
  // upstream (SSO or per-agent ANTHROPIC_API_KEY from launchEnv). Currently
  // claude-engine only — codex personas use OpenAI not Anthropic.
  if (process.env['LITELLM_PROXY_ENABLED'] === 'true' && agent.engine === 'claude') {
    const virtualKey = loadLitellmKeys()[agent.name];
    if (virtualKey) {
      const proxyUrl = process.env['LITELLM_PROXY_URL'] ?? 'http://litellm-proxy:8080';
      baseEntries.push(['ANTHROPIC_BASE_URL', proxyUrl]);
      baseEntries.push(['ANTHROPIC_API_KEY', virtualKey]);
    }
  }
  const reservedKeys = new Set(baseEntries.map(([key]) => key));
  const launchEntries = Object.entries(agent.launchEnv ?? {})
    .filter(([key]) => !reservedKeys.has(key));
  // Persona env wins over the route's defaults.
  const routeEntries = routeLaunchEnv(agent)
    .filter(([key]) => !reservedKeys.has(key) && !(key in (agent.launchEnv ?? {})));
  return prependExports(applyRoute(agent, cmd), [...baseEntries, ...routeEntries, ...launchEntries]);
}

/**
 * Test-only: reset the cached LiteLLM keys map so a unit test can flip the
 * keys-file contents and re-read without recycling the process. Not exported
 * via the public surface; tests reach in via direct module import.
 */
export function _resetLitellmKeysCacheForTesting(): void { _litellmKeysCache = null; }

/** Wrap the first shell step in a pipeline with agent env vars (same as withLaunchEnv for paste mode). */
function wrapFirstShellStep(steps: PipelineStep[], agent: AgentRecord, personaFile: string, accountHome?: string): PipelineStep[] {
  const idx = steps.findIndex(s => s.type === 'shell');
  if (idx === -1) return steps;
  const step = steps[idx] as { type: 'shell'; command: string };
  const wrapped = [...steps];
  wrapped[idx] = { type: 'shell', command: withLaunchEnv(agent, step.command, personaFile, accountHome) };
  return wrapped;
}

/** Wrap a resolved hook result with agent env vars for launch operations (spawn/resume/reload). */
function wrapLaunchResult(result: HookResult, agent: AgentRecord, personaFile: string, accountHome?: string): HookResult {
  if (result.mode === 'paste') {
    return { mode: 'paste', text: withLaunchEnv(agent, result.text, personaFile, accountHome) };
  }
  if (result.mode === 'pipeline') {
    return { ...result, steps: wrapFirstShellStep(result.steps, agent, personaFile, accountHome) };
  }
  return result;
}

/**
 * The Claude Code `/status` Settings screen. Anything typed while it is open goes into
 * the modal and is lost, so launch and delivery both check for it before moving on.
 */
// The screen's tab row, e.g. "   Settings  Status   Config   Usage   Stats" (Claude Code 2.1.x).
// It sits above a diagnostics list of variable length, so the whole capture is checked;
// once dismissed, nothing of the screen stays in the pane.
const STATUS_SCREEN_RE = /^\s*Settings\s+Status\s+Config\b/m;
const SESSION_ID_FLAG_RE = /--session-id[ =]+'?"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

function isStatusScreenOpen(pane: string): boolean {
  return STATUS_SCREEN_RE.test(pane);
}

/**
 * Close the `/status` screen if a pane capture confirms it is open. One Escape per
 * confirmed sighting, never blind: a second Escape on a clear prompt can open the
 * rewind menu. Returns true when the pane is clear afterwards.
 */
async function dismissStatusScreen(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  retries: number,
  settleMs: number,
): Promise<boolean> {
  for (let i = 0; i <= retries; i++) {
    const cap = await ctx.proxyDispatch(proxyId, { action: 'capture', sessionName: tmuxSession, lines: 80 });
    if (!cap.ok || typeof cap.data !== 'string') return true;
    if (!isStatusScreenOpen(cap.data)) return true;
    if (i === retries) break;
    await ctx.proxyDispatch(proxyId, { action: 'send_keys', sessionName: tmuxSession, keys: 'Escape' });
    await sleep(settleMs);
  }
  return false;
}

async function capturePane(ctx: LifecycleContext, proxyId: string, tmuxSession: string): Promise<string | null> {
  const cap = await ctx.proxyDispatch(proxyId, { action: 'capture', sessionName: tmuxSession, lines: 80 });
  return cap.ok && typeof cap.data === 'string' ? cap.data : null;
}

const BOX_RULE = /^\s*─{10,}/;

/** Index of Claude Code's input line: a `❯` directly under a rule, and not a menu option. */
function inputBoxLine(lines: string[]): number {
  for (let i = lines.length - 1; i > 0; i--) {
    if (/^\s*❯(?!\s*\d+\.)/.test(lines[i]!) && BOX_RULE.test(lines[i - 1]!)) return i;
  }
  return -1;
}

/**
 * True when a Claude Code menu has replaced the input box, so typed text would be lost.
 * A pane that only quotes menu text still shows the box, and reads as clear.
 */
export function isMenuOpen(pane: string): boolean {
  const lines = pane.trimEnd().split('\n').slice(-40);
  if (inputBoxLine(lines) !== -1) return false;
  return /Enter to (select|confirm)|Esc to (cancel|exit)|Do you want to proceed\?/i.test(lines.slice(-15).join('\n'));
}

/**
 * True when a delivered message sits unsent in the input box of an idle agent. A busy agent
 * shows a queued message in the same place and submits it by itself, so busy is never stuck.
 */
export function isDeliveryUnsent(pane: string): boolean {
  const lines = pane.trimEnd().split('\n');
  const at = inputBoxLine(lines);
  if (at === -1) return false;
  const typed = lines[at]!.replace(/^\s*❯\s*/, '');
  if (!typed.startsWith(DELIVERY_TYPED_PREFIX.slice(0, 30))) return false;
  const footer = lines.slice(at + 1);
  const idleFooter = footer.some((l) => l.includes('⏵⏵')) && !footer.some((l) => l.includes('esc to interrupt'));
  const spinner = lines.slice(Math.max(0, at - 8), at).some((l) => /^\s*[·✢✳✶✻✽*] \S+…/.test(l));
  return idleFooter && !spinner;
}

const SUBMIT_CHECK_DELAYS_MS = [700, 1000, 1500];

/** Check that a delivery left the input box, pressing Enter again while it has not. */
async function confirmSubmitted(ctx: LifecycleContext, proxyId: string, tmuxSession: string): Promise<boolean> {
  for (const [i, delay] of SUBMIT_CHECK_DELAYS_MS.entries()) {
    await sleep(delay);
    const pane = await capturePane(ctx, proxyId, tmuxSession);
    if (pane === null || !isDeliveryUnsent(pane)) return true;
    if (i < SUBMIT_CHECK_DELAYS_MS.length - 1) {
      await ctx.proxyDispatch(proxyId, { action: 'send_keys', sessionName: tmuxSession, keys: 'Enter' });
    }
  }
  return false;
}

/** How many times a capture step reads the pane before giving up, and the gap between reads. */
export const CAPTURE_DEFAULT_ATTEMPTS = 10;
export const CAPTURE_DEFAULT_INTERVAL_MS = 500;

/**
 * Normalize pipeline steps loaded from JSON (DB indicators, engine configs,
 * custom buttons) to the canonical PipelineStep shape.
 *
 * The canonical keystroke step is `{ type: 'keystroke', key: 'Enter' }`
 * (shared/types.ts), but the default indicator actions and the archived v2
 * dashboard wrote `{ type: 'keystroke', keystroke: 'Enter' }`. Both spellings
 * exist in seeded DB rows, so the executor accepts both: when `key` is absent
 * the legacy `keystroke` field is copied into `key`.
 *
 * Adapted from upstream sammons/agentic-collab@41fec81 (T1).
 */
export function normalizePipelineSteps(steps: PipelineStep[]): PipelineStep[] {
  return steps.map(step => {
    if (step && typeof step === 'object' && step.type === 'keystroke' && typeof (step as { key?: unknown }).key !== 'string') {
      const legacy = (step as { keystroke?: unknown }).keystroke;
      if (typeof legacy === 'string') {
        return { ...step, key: legacy };
      }
    }
    return step;
  });
}

/**
 * Dispatch a resolved hook result to the proxy.
 * Handles paste, keys, send sequences, pipelines, and skip modes uniformly.
 *
 * When agentName is provided and the pipeline contains capture steps,
 * captured variables are stored in the agent's captured_vars column.
 *
 * Returns the variables captured during THIS dispatch. Callers use it to learn
 * the session id the CLI actually chose, which is only knowable after the hook
 * has run. Reading captured_vars back from the DB instead would not distinguish
 * a value captured now from a stale one left by an earlier launch.
 */
async function dispatchHookResult(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  result: HookResult,
  opts?: { pressEnter?: boolean; keyDelay?: number; agentName?: string; typedPrefix?: string },
): Promise<Record<string, string>> {
  const capturedNow: Record<string, string> = {};
  if (result.mode === 'skip') return capturedNow;

  if (result.mode === 'keys') {
    for (const key of result.keys) {
      await ctx.proxyDispatch(proxyId, {
        action: 'send_keys',
        sessionName: tmuxSession,
        keys: key,
      });
      if (opts?.keyDelay) await sleep(opts.keyDelay);
    }
    return capturedNow;
  }

  if (result.mode === 'send') {
    for (const action of result.actions) {
      if ('keystroke' in action) {
        await ctx.proxyDispatch(proxyId, {
          action: 'send_keys',
          sessionName: tmuxSession,
          keys: action.keystroke,
        });
      } else if ('text' in action) {
        await ctx.proxyDispatch(proxyId, {
          action: 'send_keys',
          sessionName: tmuxSession,
          keys: action.text,
        });
      } else if ('paste' in action) {
        await ctx.proxyDispatch(proxyId, {
          action: 'paste',
          sessionName: tmuxSession,
          text: action.paste,
          pressEnter: false,
        });
      }
      const waitMs = action.post_wait_ms;
      if (waitMs && waitMs > 0) await sleep(waitMs);
    }
    return capturedNow;
  }

  if (result.mode === 'pipeline') {
    // Session id the launch line already fixed via --session-id, and the /status
    // screen state, so the scrape can be skipped or its dismissal verified.
    let launchSessionId: string | null = null;
    let statusOpened = false;
    let skipStatusScrape = false;
    const pipelineSteps = normalizePipelineSteps(result.steps);
    for (let idx = 0; idx < pipelineSteps.length; idx++) {
      const step = pipelineSteps[idx]!;
      if (skipStatusScrape) {
        // Drop the waits, the capture and the Escape that belonged to a skipped /status.
        if (step.type === 'wait') continue;
        if (step.type === 'capture' && step.var === 'SESSION_ID') continue;
        if (step.type === 'keystroke' && step.key === 'Escape') { skipStatusScrape = false; continue; }
        skipStatusScrape = false;
      }
      if (step.type === 'shell' && step.command.trim() === '/status' && launchSessionId && opts?.agentName) {
        const rest = pipelineSteps.slice(idx + 1);
        const nextReal = rest.find(s2 => s2.type !== 'wait');
        if (nextReal && nextReal.type === 'capture' && nextReal.var === 'SESSION_ID') {
          // The id is already known: scraping it would only open a screen to close again.
          capturedNow['SESSION_ID'] = launchSessionId;
          ctx.db.updateAgentCapturedVar(opts.agentName, 'SESSION_ID', launchSessionId);
          console.log(`[lifecycle] ${opts.agentName}: $SESSION_ID = ${launchSessionId} from --session-id, skipping /status scrape`);
          skipStatusScrape = true;
          continue;
        }
      }
      if (step.type === 'shell') {
        const flag = SESSION_ID_FLAG_RE.exec(step.command);
        if (flag) launchSessionId = flag[1]!;
        statusOpened = step.command.trim() === '/status';
      }
      if (step.type === 'keystrokes') {
        Object.assign(capturedNow, await dispatchHookResult(ctx, proxyId, tmuxSession, { mode: 'send', actions: step.actions }, opts));
      } else if (step.type === 'keystroke') {
        if (typeof step.key !== 'string') {
          // Malformed step (neither `key` nor `keystroke`) — skip instead of
          // dispatching `keys: undefined` to the proxy.
          console.warn(`[lifecycle] skipping malformed keystroke step (no key/keystroke field): ${JSON.stringify(step)}`);
          continue;
        }
        await ctx.proxyDispatch(proxyId, {
          action: 'send_keys',
          sessionName: tmuxSession,
          keys: step.key,
        });
        // Brief delay after keystrokes to let terminal process them before
        // the next step — prevents Escape from eating the first character of
        // a subsequent paste (e.g. "/exit" → "xit")
        await sleep(100);
        if (step.key === 'Escape' && statusOpened) {
          statusOpened = false;
          if (!await dismissStatusScreen(ctx, proxyId, tmuxSession, 2, 500)) {
            console.warn(`[lifecycle] ${opts?.agentName ?? tmuxSession}: /status screen still open after Escape`);
          }
        }
      } else if (step.type === 'shell') {
        // Split paste and Enter into separate dispatches so the terminal
        // ingestion delay happens orchestrator-side, not inside the HTTP
        // request to the proxy. Fixes timeout for large pastes (GH #2).
        const shouldEnter = opts?.pressEnter ?? true;
        await ctx.proxyDispatch(proxyId, {
          action: 'paste',
          sessionName: tmuxSession,
          text: step.command,
          pressEnter: false,
        });
        if (shouldEnter) {
          const delay = pasteIngestDelayMs(step.command.length);
          await sleep(delay);
          await ctx.proxyDispatch(proxyId, {
            action: 'send_keys',
            sessionName: tmuxSession,
            keys: 'Enter',
          });
        }
      } else if (step.type === 'capture') {
        // Polled, because the screen being read is usually opened by the step just
        // before it and one read can land before it has rendered. A miss there
        // costs more than the id: the Escape that follows reaches the CLI before
        // the screen opens, the screen opens anyway, and it swallows the next
        // message pasted into the pane while the queue reports it delivered.
        const attempts = Math.max(1, step.attempts ?? CAPTURE_DEFAULT_ATTEMPTS);
        const intervalMs = Math.max(0, step.intervalMs ?? CAPTURE_DEFAULT_INTERVAL_MS);
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const captureResult = await ctx.proxyDispatch(proxyId, {
            action: 'capture',
            sessionName: tmuxSession,
            lines: step.lines,
          });
          if (!opts?.agentName) break;
          if (captureResult.ok && typeof captureResult.data === 'string') {
            let re: RegExp;
            try {
              re = new RegExp(step.regex === 'uuid'
                ? '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'
                : step.regex);
            } catch (err) {
              console.warn(`[lifecycle] ${opts.agentName}: capture regex failed for $${step.var}:`, (err as Error).message);
              break;
            }
            // Strip CLI-failure lines first so a UUID inside an error message
            // ("No conversation found with session ID: <uuid>") cannot be
            // captured and re-written to the DB as the live session id.
            // Without this filter, a stale-resume produces an infinite recovery
            // loop on the dead UUID (see scratch/brain/lifecycle-resume-bug.md).
            let sanitised = stripCliFailureLines(captureResult.data);
            // After /status only the screen's own "Session ID:" line counts. The launch
            // line is still in the pane and carries the same uuid, so matching it
            // returns before the screen has rendered and the Escape then lands too early.
            if (statusOpened && step.regex === 'uuid') {
              sanitised = sanitised.split('\n').filter(l => /session id/i.test(l)).join('\n');
            }
            const match = re.exec(sanitised);
            if (match && match[1]) {
              const captured = match[1].trim();
              capturedNow[step.var] = captured;
              ctx.db.updateAgentCapturedVar(opts.agentName, step.var, captured);
              console.log(`[lifecycle] ${opts.agentName}: captured $${step.var} = ${captured}`);
              // When capturing SESSION_ID, also update currentSessionId for legacy resume flow
              if (step.var === 'SESSION_ID') {
                const latest = ctx.db.getAgent(opts.agentName!);
                if (latest) {
                  ctx.db.updateAgentState(opts.agentName!, latest.state, latest.version, {
                    currentSessionId: captured,
                  });
                }
              }
              break;
            }
          }
          if (attempt < attempts) {
            await sleep(intervalMs);
            continue;
          }
          // A miss leaves whatever the previous launch stored, which then reads
          // as this launch's id. Silence made that indistinguishable from
          // success: the only trace was a missing log line, and absence is not
          // something anyone reads for.
          const stale = ctx.db.getAgent(opts.agentName)?.capturedVars?.[step.var] ?? null;
          console.warn(
            `[lifecycle] ${opts.agentName}: capture for $${step.var} matched nothing in ${step.lines} lines`
            + ` after ${attempts} attempts — retaining previous value ${stale ?? 'none'}, which may now be stale`,
          );
          ctx.db.logEvent(opts.agentName, 'capture_miss', undefined, {
            var: step.var,
            lines: step.lines,
            attempts,
            retainedValue: stale,
          });
        }
      } else if (step.type === 'wait') {
        await sleep(step.ms);
      }
    }
    return capturedNow;
  }

  // mode === 'paste' — split paste and Enter so the delay happens
  // orchestrator-side, not inside the proxy HTTP request (GH #2).
  const shouldEnter = opts?.pressEnter ?? true;
  await ctx.proxyDispatch(proxyId, {
    action: 'paste',
    sessionName: tmuxSession,
    text: result.text,
    pressEnter: false,
    ...(opts?.typedPrefix ? { typedPrefix: opts.typedPrefix } : {}),
  });
  if (shouldEnter) {
    // Short texts (messages) need minimal delay; large texts (personas/prompts)
    // need proportional delay for terminal ingestion.
    const delay = pasteIngestDelayMs(result.text.length);
    await sleep(delay);
    await ctx.proxyDispatch(proxyId, {
      action: 'send_keys',
      sessionName: tmuxSession,
      keys: 'Enter',
    });
  }
  return capturedNow;
}

/**
 * Pick the session id to persist after a launch hook has run.
 *
 * The orchestrator generates a UUID up front, but a persona whose custom
 * `start` hook omits `--session-id` leaves the CLI free to choose its own. In
 * that case the generated id names no transcript, and persisting it makes every
 * later resume fail — so a session id captured during this launch always wins.
 */
function reconcileSessionId(
  agentName: string,
  generated: string | null,
  capturedNow: Record<string, string>,
): string | null {
  const captured = capturedNow['SESSION_ID'];
  if (!captured || captured === generated) return generated;
  console.log(
    `[lifecycle] ${agentName}: CLI chose session ${captured} (generated ${generated ?? 'none'} was not adopted) — persisting the CLI's id`,
  );
  return captured;
}

/**
 * Pick which stored session id to resume from.
 *
 * Rows written before the reconcile fix can hold a `currentSessionId` that
 * names no transcript while `capturedVars.SESSION_ID` holds the real one.
 * Prefer the captured id only when disk positively contradicts the stored one:
 * 'unknown' (no CLAUDE_PROJECTS_DIR, or the tree is unreadable) must never be
 * read as 'absent', or an unmounted deployment would swap ids on every resume.
 */
function preferOnDiskSessionId(
  agentName: string,
  stored: string | null,
  captured: string | undefined,
): string | null {
  if (!stored || !captured || stored === captured) return stored;
  if (findSessionTranscript(stored) !== 'absent') return stored;
  if (findSessionTranscript(captured) !== 'present') return stored;
  console.warn(
    `[lifecycle] ${agentName}: stored session ${stored} has no transcript; resuming captured session ${captured} instead`,
  );
  return captured;
}

// ── Shared launch-sequence helpers ──
// Extracted from spawn/resume/reload to reduce duplication.

/**
 * Claude Code fills an empty input box with a dim suggestion such as `Try "refactor x.ts"`,
 * and capture-pane keeps it as plain text.
 */
export function boxLooksEmpty(box: string): boolean {
  return box === '' || /^Try "/.test(box);
}

/** The input box text, null when no box is drawn, undefined when the capture itself failed. */
async function captureInputBox(ctx: LifecycleContext, proxyId: string, tmuxSession: string): Promise<string | null | undefined> {
  const cap = await ctx.proxyDispatch(proxyId, { action: 'capture', sessionName: tmuxSession, lines: 30 });
  if (!cap.ok || typeof cap.data !== 'string') return undefined;
  return inputBoxText(cap.data);
}

/** Poll until the input box is drawn. Returns its text, or null if it never appeared in time. */
export async function waitForInputBox(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  timeoutMs: number = INPUT_BOX_READY_TIMEOUT_MS,
  pollMs: number = INPUT_BOX_POLL_MS,
): Promise<string | null> {
  const attempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, pollMs)) + 1);
  for (let i = 0; i < attempts; i++) {
    const box = await captureInputBox(ctx, proxyId, tmuxSession);
    if (typeof box === 'string') return box;
    if (i < attempts - 1) await sleep(pollMs);
  }
  return null;
}

/**
 * Two Escapes clear a non-empty Claude Code input box. Only for a freshly launched, idle session:
 * on a working agent Escape interrupts the turn, and on an empty box the second one opens the rewind menu.
 */
async function clearInputBox(ctx: LifecycleContext, proxyId: string, tmuxSession: string, keyDelayMs: number): Promise<void> {
  await ctx.proxyDispatch(proxyId, { action: 'send_keys', sessionName: tmuxSession, keys: 'Escape' });
  await sleep(keyDelayMs);
  await ctx.proxyDispatch(proxyId, { action: 'send_keys', sessionName: tmuxSession, keys: 'Escape' });
  await sleep(keyDelayMs);
}

/**
 * Wait for the input box, then inject the engine's /rename command (if any).
 * An unsent rename must not stay in the box: the next paste (task or queued message)
 * would be appended to it and the whole box submitted as the session name, so the agent
 * receives neither. If Enter does not take, the box is cleared and the rename typed again once.
 */
export async function injectRename(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  adapter: Pick<ReturnType<typeof getAdapter>, 'buildRenameCommand'>,
  name: string,
  delayMs: number = RENAME_DELAY_MS,
  submitCheckMs: number = TASK_SUBMIT_CHECK_DELAY_MS,
  readyTimeoutMs: number = INPUT_BOX_READY_TIMEOUT_MS,
  pollMs: number = INPUT_BOX_POLL_MS,
): Promise<void> {
  await sleep(delayMs);
  const renameCmd = adapter.buildRenameCommand(name);
  if (!renameCmd) return;
  if ((await waitForInputBox(ctx, proxyId, tmuxSession, readyTimeoutMs, pollMs)) === null) {
    console.warn(`[lifecycle] ${tmuxSession}: no input box after ${readyTimeoutMs}ms; typing ${renameCmd} anyway`);
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    await ctx.proxyDispatch(proxyId, { action: 'paste', sessionName: tmuxSession, text: renameCmd, pressEnter: true });
    await submitTaskIfStillTyped(ctx, proxyId, tmuxSession, renameCmd, TASK_SUBMIT_RETRIES, submitCheckMs);
    const box = await captureInputBox(ctx, proxyId, tmuxSession);
    if (typeof box !== 'string' || !box.startsWith(renameCmd)) return;
    console.warn(`[lifecycle] ${tmuxSession}: ${renameCmd} still unsent after Enter retries (attempt ${attempt}), clearing the box: ${box.slice(0, 120)}`);
    await clearInputBox(ctx, proxyId, tmuxSession, pollMs);
  }
  console.error(`[lifecycle] ${tmuxSession}: ${renameCmd} never submitted; box cleared so the next paste is not swallowed`);
}

/**
 * Type the task into the new session when the start hook launched without it.
 * Only the adapter preset puts the task on the launch line; every custom hook drops it.
 */
export async function pasteTaskIfHookDroppedIt(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  hookStart: AgentRecord['hookStart'],
  task: string | undefined,
): Promise<void> {
  if (!task || startHookCarriesTask(hookStart)) return;
  await sleep(POST_RENAME_TASK_DELAY_MS);
  // Pasted onto a leftover command, the task would be submitted as that command's argument.
  const box = await captureInputBox(ctx, proxyId, tmuxSession);
  if (typeof box === 'string' && !boxLooksEmpty(box) && box.startsWith('/')) {
    console.warn(`[lifecycle] ${tmuxSession}: clearing leftover input before the task: ${box.slice(0, 120)}`);
    await clearInputBox(ctx, proxyId, tmuxSession, INPUT_BOX_POLL_MS);
  }
  await ctx.proxyDispatch(proxyId, { action: 'paste', sessionName: tmuxSession, text: task, pressEnter: true });
  await submitTaskIfStillTyped(ctx, proxyId, tmuxSession, task, TASK_SUBMIT_RETRIES, TASK_SUBMIT_CHECK_DELAY_MS);
}

/** The text in Claude Code's input box: the last pane line that starts with the ❯ prompt. */
export function inputBoxText(pane: string): string | null {
  const lines = pane.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trimStart();
    if (line.startsWith('❯')) return line.slice(1).trim();
  }
  return null;
}

/**
 * True when the task is still sitting in the input box unsent. Claude Code shows a long
 * multi-line paste as a "[Pasted text #N ...]" placeholder rather than the text itself.
 */
export function taskStillTyped(pane: string, task: string): boolean {
  const box = inputBoxText(pane);
  if (!box) return false;
  if (/^\[Pasted text #\d+/.test(box)) return true;
  const head = task.trimStart().slice(0, 20);
  return head.length > 0 && box.startsWith(head);
}

/**
 * The paste's Enter is sometimes lost while a fresh session is still settling, leaving the
 * task typed but unsent. Press Enter again only when a capture shows the task itself in the
 * input box; anything else there is logged, not submitted, since it may be a half-typed command.
 */
export async function submitTaskIfStillTyped(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  task: string,
  retries: number,
  settleMs: number,
): Promise<void> {
  for (let i = 0; i < retries; i++) {
    await sleep(settleMs);
    const cap = await ctx.proxyDispatch(proxyId, { action: 'capture', sessionName: tmuxSession, lines: 30 });
    if (!cap.ok || typeof cap.data !== 'string') return;
    if (!taskStillTyped(cap.data, task)) {
      const box = inputBoxText(cap.data);
      if (box === null) console.warn(`[lifecycle] ${tmuxSession}: no input box visible after paste of "${task.slice(0, 20)}"`);
      else if (!boxLooksEmpty(box)) console.warn(`[lifecycle] ${tmuxSession}: input box not empty after paste of "${task.slice(0, 20)}": ${box.slice(0, 120)}`);
      return;
    }
    console.warn(`[lifecycle] ${tmuxSession}: "${task.slice(0, 20)}" still unsent after paste, pressing Enter (attempt ${i + 1})`);
    await ctx.proxyDispatch(proxyId, { action: 'send_keys', sessionName: tmuxSession, keys: 'Enter' });
  }
}

/**
 * Create a tmux session and write a config profile for engines that use one (e.g. Codex).
 *
 * Idempotent: if a tmux session with the requested name already exists (for
 * example because a previous exit hook intentionally preserved the pane for
 * inspection — see the "session still alive after exit — preserving for
 * inspection" branch of the suspend pipeline), kill it before creating a
 * fresh one. The previous behaviour silently let tmux's `new-session` collide
 * with the preserved pane and the next spawn's paste landed in a dirty zsh
 * prompt; long persona bodies with backticks and single quotes then dropped
 * the shell into quote-continuation mode mid-paste and zombied the agent
 * (Sammons/agentic-collab#5).
 *
 * `has_session` and `kill_session` failures are tolerated — if the proxy can't
 * answer, we still attempt `create_session` and surface its real error.
 */
async function createSessionAndWriteProfile(
  ctx: LifecycleContext,
  proxyId: string,
  tmuxSession: string,
  cwd: string,
  adapter: ReturnType<typeof getAdapter>,
  name: string,
  systemPrompt: string | null,
  persona?: string | null,
): Promise<ProxyResponse> {
  const cpuPriority = resolveCpuPriorityOverride(name, persona);
  const hasResult = await ctx
    .proxyDispatch(proxyId, { action: 'has_session', sessionName: tmuxSession })
    .catch(() => ({ ok: false, data: false }) as ProxyResponse);
  if (hasResult.ok && hasResult.data === true) {
    console.log(
      `[lifecycle] ${name}: tmux session "${tmuxSession}" exists at spawn — killing before fresh create (Sammons#5)`,
    );
    await ctx
      .proxyDispatch(proxyId, { action: 'kill_session', sessionName: tmuxSession })
      .catch((err: unknown) => {
        console.warn(
          `[lifecycle] best-effort kill_session before create failed for ${name}: ${(err as Error).message}`,
        );
        return { ok: false } as ProxyResponse;
      });
  }

  const createResult = await ctx.proxyDispatch(proxyId, {
    action: 'create_session',
    sessionName: tmuxSession,
    cwd,
    ...(cpuPriority !== undefined ? { cpuPriority } : {}),
  });
  if (createResult.ok && adapter.usesConfigProfile && systemPrompt) {
    await ctx.proxyDispatch(proxyId, {
      action: 'write_codex_profile',
      profileName: name,
      developerInstructions: systemPrompt,
    });
  }
  return createResult;
}

/**
 * Re-lock the agent, verify it is still in the expected intermediate state,
 * and transition to 'active'. Returns the updated record, or the current
 * record unchanged if the state was altered concurrently.
 */
async function finalizeToActive(
  ctx: LifecycleContext,
  name: string,
  intermediateState: string,
  interruptedEventName: string,
  updateExtra: Record<string, unknown>,
  eventName: string,
  eventMeta?: Record<string, unknown>,
  operationLabel?: string,
): Promise<AgentRecord> {
  const label = operationLabel ?? intermediateState;
  return await ctx.locks.withLock(name, async () => {
    const latest = ctx.db.getAgent(name);
    if (!latest) throw new Error(`Agent "${name}" disappeared during ${label}`);
    if (latest.state !== intermediateState) {
      ctx.db.logEvent(name, interruptedEventName, undefined, { finalState: latest.state });
      return latest;
    }
    // Every transition to `active` clears prior failure stigmata. Without
    // this, an agent that fails then auto-recovers leaves stale `failed_at`
    // / `failure_reason` fields populated; the dashboard renders the agent
    // card with a red "Failed" badge based on those fields even though
    // state has moved to active. Spread updateExtra last so explicit
    // call-site values win (none currently set these — the spread order is
    // forward-compatible for an unusual case where a caller wants to
    // preserve a failure note across a re-spawn).
    const updated = ctx.db.updateAgentState(name, 'active', latest.version, {
      failedAt: null,
      failureReason: null,
      ...updateExtra,
    });
    ctx.db.logEvent(name, eventName, undefined, eventMeta);
    return updated;
  });
}

/**
 * Read the persona's `mcps:` allowlist from its frontmatter, if present.
 * Returns the string array (possibly empty) when defined, or undefined when
 * the persona doesn't declare the field. Caller distinguishes:
 *   undefined → fall back to default MCP resolution (no --mcp-config flag)
 *   [] / non-empty → materialise the file and pass --mcp-config + --strict-mcp-config
 *
 * Reads the persona file RAW (via fs.readFileSync) rather than via
 * loadPersona() — the latter applies the default-persona inheritance prepend
 * and returns body-only (no `---` delimiters), which would defeat
 * parseFrontmatter.
 */
function resolveMcpAllowlist(agentName: string, persona?: string | null): string[] | undefined {
  const explicitPath = persona && (persona.includes('/') || persona.endsWith('.md')) ? persona : null;
  const personaPath = resolvePersonaPath(agentName, explicitPath);
  if (!personaPath) return undefined;
  let raw: string;
  try {
    raw = readFileSync(personaPath, 'utf-8');
  } catch {
    return undefined;
  }
  const { frontmatter } = parseFrontmatter(raw);
  const mcps = frontmatter['mcps'];
  if (mcps === undefined) return undefined;
  if (Array.isArray(mcps) && mcps.every((m) => typeof m === 'string')) {
    return mcps as string[];
  }
  return undefined;
}

/**
 * Read the persona's `cpu_priority:` (`utility` | `normal`) from its frontmatter.
 * Returns undefined when absent or unrecognised, so the proxy's AGENT_CPU_PRIORITY
 * default applies. Reads the raw file for the same reason as resolveMcpAllowlist.
 */
export function resolveCpuPriorityOverride(agentName: string, persona?: string | null): 'utility' | 'normal' | undefined {
  const explicitPath = persona && (persona.includes('/') || persona.endsWith('.md')) ? persona : null;
  const personaPath = resolvePersonaPath(agentName, explicitPath, getPersonasDir());
  if (!personaPath) return undefined;
  let raw: string;
  try {
    raw = readFileSync(personaPath, 'utf-8');
  } catch {
    return undefined;
  }
  const value = parseFrontmatter(raw).frontmatter['cpu_priority'];
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  return v === 'utility' || v === 'normal' ? v : undefined;
}

/**
 * Build the shell-fragment string that pipeline-hook personas can embed via
 * `$MCP_CONFIG_FLAGS`. Returns the empty string when no MCP config materialised
 * so the placeholder vanishes cleanly from the shell command.
 */
function mcpConfigFlagsFor(mcpConfigPath: string | undefined): string {
  if (!mcpConfigPath) return '';
  return `--mcp-config ${shellQuote(mcpConfigPath)} --strict-mcp-config`;
}

/**
 * Build `--add-dir <path>` flags from the `CLAUDE_ADD_DIRS` env var
 * (comma-separated absolute paths). Each non-empty entry becomes a
 * separate `--add-dir` argument, shell-quoted. Returns empty string
 * when the env var is unset or contains no paths.
 *
 * Solves the per-worktree "Trust this directory?" prompt that Claude
 * Code 2.1.140+ shows whenever an agent's cwd (or a parent worktree
 * dir) hasn't been seen before. Operator pre-registers the parent
 * dirs in docker-compose.override.yml; every spawn/resume thereafter
 * lists them as trusted at session start.
 */
export function claudeAddDirFlags(): string {
  const raw = process.env['CLAUDE_ADD_DIRS'];
  if (!raw) return '';
  return raw
    .split(',')
    .map(p => p.trim())
    .filter(p => p.length > 0)
    .map(p => `--add-dir ${shellQuote(p)}`)
    .join(' ');
}

/**
 * Write the composed system prompt to a file the host shell can read, and
 * return the **host path** for use in claude's `--append-system-prompt-file`
 * flag. Item N — solves the wedge that happens when long persona bodies
 * with apostrophes/backticks are inlined into the shell via
 * `--append-system-prompt $PERSONA_PROMPT`. The wedge mode: tmux send-keys
 * pastes the multi-KB shell-quoted string into zsh; tmux's send-keys
 * buffer can split mid-`'\''` escape sequence, leaving zsh stuck in
 * `cmdand quote>` continuation prompt and the pane unresponsive
 * (Sammons/agentic-collab#5; captured live on a specialist agent that
 * vanished 2026-05-25).
 *
 * Switching to a file-based path eliminates all shell quoting entirely —
 * claude reads the file directly, byte-exact. No tmux send-keys buffer
 * boundary to worry about.
 *
 * Writes to `<config-dir>/persona-prompts/<agent>.txt`. The orchestrator
 * config dir is bind-mounted between container (`/config/agentic-collab`)
 * and host (`~/.config/agentic-collab`); `toHostPath` translates the
 * container path to the host equivalent for the template var. File is
 * overwritten on every spawn/resume/reload/recover/recycle — last-spawn
 * content wins.
 */
function writeComposedPromptFile(agentName: string, systemPrompt: string): string {
  // Two-path setup:
  //   containerBaseDir — where the orchestrator writes the file (its own POV)
  //   hostBaseDir      — what the orchestrator emits to the template var, so the
  //                      host shell can read the file after the bind-mount
  //                      maps container→host
  //
  // In-container: AGENTIC_COLLAB_CONFIG_DIR=/config/agentic-collab (the bind-
  // mount target; the host side is whatever the host's HOME/.config/agentic-
  // collab is). We pass HOST_HOME via env so the lifecycle code can construct
  // the host-side path without guessing.
  //
  // Tests / direct host execution: when AGENTIC_COLLAB_CONFIG_DIR is unset,
  // we're on the host already — container path == host path == ~/.config/
  // agentic-collab.
  const containerBaseDir = process.env['AGENTIC_COLLAB_CONFIG_DIR']
    ?? join(process.env['HOME'] ?? '/tmp', '.config', 'agentic-collab');
  const dir = join(containerBaseDir, 'persona-prompts');
  mkdirSync(dir, { recursive: true });
  const containerPath = join(dir, `${agentName}.txt`);
  writeFileSync(containerPath, systemPrompt, 'utf-8');

  // Translate to host path. If running inside the container, HOST_HOME tells
  // us the operator's host home dir; the path under .config/agentic-collab
  // maps via the docker-compose bind mount. If running on host (HOST_HOME
  // unset, or pointing at the same HOME as the process), no translation
  // needed.
  const hostHome = process.env['HOST_HOME'];
  if (hostHome && containerBaseDir.startsWith('/config/agentic-collab')) {
    return join(
      hostHome,
      '.config',
      'agentic-collab',
      'persona-prompts',
      `${agentName}.txt`,
    );
  }
  return containerPath;
}

/**
 * Ask the proxy to materialise a per-agent MCP config file on the host.
 * Returns the host path to feed into `claude --mcp-config`, or undefined
 * if the proxy call failed (allowlist couldn't be materialised — skip the
 * flag and fall back to default behaviour rather than blocking the spawn).
 */
async function materialiseMcpConfigForAgent(
  ctx: LifecycleContext,
  proxyId: string,
  agentName: string,
  cwd: string,
  allowlist: string[],
): Promise<string | undefined> {
  try {
    const response = await ctx.proxyDispatch(proxyId, {
      action: 'materialise_mcp_config',
      agentName,
      allowlist,
      cwd,
    });
    if (!response.ok) {
      console.warn(`[lifecycle] ${agentName}: materialise_mcp_config failed: ${response.error}`);
      return undefined;
    }
    const data = response.data as { path: string | null; missing?: string[] } | undefined;
    if (!data || typeof data.path !== 'string') return undefined;
    if (data.missing && data.missing.length > 0) {
      console.warn(`[lifecycle] ${agentName}: MCP allowlist entries not found in host config: ${data.missing.join(', ')}`);
    }
    return data.path;
  } catch (err) {
    console.warn(`[lifecycle] ${agentName}: materialise_mcp_config threw: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * Resolve whether to use the resume hook (existing session) or start hook (fresh spawn).
 * Shared by resumeAgent and reloadAgent.
 *
 * When sessionId is non-null, uses hookResume with resumeTask.
 * Otherwise generates a new UUID (for Claude) and uses hookStart with startTask.
 *
 * Mutates templateVars.SESSION_ID in the fresh-spawn branch.
 * Returns the hook result and the (possibly new) sessionId.
 */
function resolveResumeOrStartHook(params: {
  adapter: ReturnType<typeof getAdapter>;
  hookResume: AgentRecord['hookResume'];
  hookStart: AgentRecord['hookStart'];
  agentRecord: AgentRecord;
  sessionId: string | null;
  name: string;
  cwd: string;
  resumeTask: string | undefined;
  startTask: string | undefined;
  systemPrompt: string | null;
  permissions: string | null;
  templateVars: TemplateVars;
  /** Host path to the materialised per-agent MCP config, when the persona declares `mcps:`. */
  mcpConfigPath?: string;
}): { result: HookResult; sessionId: string | null } {
  const mcpOpts = params.mcpConfigPath !== undefined ? { mcpConfigPath: params.mcpConfigPath } : {};
  if (params.sessionId) {
    const result = resolveHook('resume', params.hookResume, params.agentRecord, {
      resumeOpts: {
        name: params.name,
        sessionId: params.sessionId,
        cwd: params.cwd,
        task: params.resumeTask,
        appendSystemPrompt: params.systemPrompt,
        ...mcpOpts,
      },
      templateVars: params.templateVars,
    });
    return { result, sessionId: params.sessionId };
  }
  // No stored session — spawn fresh. Only Claude uses --session-id.
  const newSessionId = params.adapter.engine === 'claude' ? randomUUID() : null;
  params.templateVars.SESSION_ID = newSessionId ?? undefined;
  const result = resolveHook('start', params.hookStart, params.agentRecord, {
    spawnOpts: {
      name: params.name,
      cwd: params.cwd,
      task: params.startTask,
      appendSystemPrompt: params.systemPrompt,
      dangerouslySkipPermissions: params.permissions === 'skip',
      sessionId: newSessionId,
      ...mcpOpts,
    },
    templateVars: params.templateVars,
  });
  return { result, sessionId: newSessionId };
}

// ── Watchdog helper ──

/**
 * Start a watchdog timer that marks an agent 'failed' if it's still in
 * the given intermediate state after timeoutMs.
 */
export function startWatchdog(
  ctx: LifecycleContext,
  name: string,
  intermediateState: string,
  timeoutMs: number,
  proxyId?: string,
  tmuxSession?: string,
): ReturnType<typeof setTimeout> {
  return setTimeout(async () => {
    try {
      await ctx.locks.withLock(name, async () => {
        const latest = ctx.db.getAgent(name);
        if (latest && latest.state === intermediateState) {
          const reason = `${intermediateState} timeout (${timeoutMs / 1000}s)`;
          const now = new Date().toISOString();
          ctx.db.updateAgentState(name, 'failed', latest.version, {
            failedAt: now,
            failureReason: reason,
            lastFailedAt: now,
            lastFailureReason: reason,
          });
          ctx.db.logEvent(name, `${intermediateState}_timeout`, undefined, { timeoutMs });

          // Best-effort kill tmux session
          if (proxyId && tmuxSession) {
            await ctx.proxyDispatch(proxyId, {
              action: 'kill_session',
              sessionName: tmuxSession,
            }).catch((err) => {
              console.warn(`[watchdog] Best-effort kill_session failed for ${name}:`, (err as Error).message);
            });
          }
        }
      });
    } catch (err) {
      console.warn(`[watchdog] Failed for ${name}:`, (err as Error).message);
    }
  }, timeoutMs);
}

/**
 * Spawn a new agent: create tmux session, paste spawn command.
 *
 * Phase 1: validate + transition to 'spawning'
 * Phase 2: create tmux session, paste spawn command, rename, wait
 * Phase 3: validate still 'spawning' + transition to 'active'
 */
export async function spawnAgent(
  ctx: LifecycleContext,
  opts: {
    name: string;
    engine: string;
    model?: string;
    thinking?: string;
    cwd: string;
    persona?: string;
    proxyId: string;
    task?: string;
  },
): Promise<AgentRecord> {
  if (!opts.proxyId) throw new Error(`Agent "${opts.name}" has no proxy assigned`);

  const peers = computePeers(ctx, opts.name);

  // ── Phase 1: validate + transition to 'spawning' ──
  const phase1 = await ctx.locks.withLock(opts.name, async () => {
    const agent = ctx.db.getAgent(opts.name);
    if (!agent) throw new Error(`Agent "${opts.name}" not found in registry`);
    if (agent.state !== 'void' && agent.state !== 'failed') {
      throw new Error(`Agent "${opts.name}" is in state "${agent.state}", expected void or failed`);
    }

    const tmuxSession = `agent-${opts.name}`;
    const current = ctx.db.updateAgentState(opts.name, 'spawning', agent.version, {
      tmuxSession,
      proxyId: opts.proxyId,
      lastActivity: new Date().toISOString(),
    });

    return { current, tmuxSession, engine: agent.engine, spawnCount: agent.spawnCount, permissions: agent.permissions, hookStart: agent.hookStart };
  });

  const { tmuxSession, spawnCount } = phase1;

  // Resolve engine config defaults beneath agent-level fields
  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const engine = effectiveCurrent.engine;
  const permissions = effectiveCurrent.permissions;
  const hookStart = effectiveCurrent.hookStart;

  const watchdog = startWatchdog(ctx, opts.name, 'spawning', SPAWN_TIMEOUT_MS, opts.proxyId, tmuxSession);

  try {
    // ── Phase 2: slow proxy work (no lock) ──
    const adapter = getAdapter(engine);

    // 1. Compose system prompt with persona (no proxy dependency)
    const systemPrompt = buildSystemPrompt(ctx, opts.name, peers, opts.persona);

    // 2. Create tmux session + write config profile
    const createResult = await createSessionAndWriteProfile(
      ctx, opts.proxyId, tmuxSession, opts.cwd, adapter, opts.name, systemPrompt, opts.persona,
    );
    if (!createResult.ok) {
      // Re-acquire lock to mark failed
      await ctx.locks.withLock(opts.name, async () => {
        const latest = ctx.db.getAgent(opts.name);
        if (latest && latest.state === 'spawning') {
          const reason = `Failed to create tmux session: ${createResult.error}`;
          const now = new Date().toISOString();
          ctx.db.updateAgentState(opts.name, 'failed', latest.version, {
            failedAt: now,
            failureReason: reason,
            lastFailedAt: now,
            lastFailureReason: reason,
          });
          ctx.db.logEvent(opts.name, 'spawn_failed', undefined, { reason: createResult.error });
        }
      });
      throw new Error(`Spawn failed: ${createResult.error}`);
    }

    // 3. Generate session ID for engines that support it (Claude --session-id)
    const generatedSessionId = randomUUID();

    // 4. Build and paste spawn command via hook resolver
    const personaFile = resolvePersonaFilePath(opts.name, opts.persona);

    // 4a. If the persona declares an `mcps:` allowlist, ask the proxy to
    // materialise a per-agent MCP config file on the host filesystem. The
    // returned path is passed to claude via --mcp-config + --strict-mcp-config.
    const mcpAllowlist = resolveMcpAllowlist(opts.name, opts.persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, opts.proxyId, opts.name, opts.cwd, mcpAllowlist)
      : undefined;

    const templateVars: TemplateVars = {
      AGENT_NAME: opts.name,
      AGENT_CWD: opts.cwd,
      SESSION_ID: generatedSessionId,
      PERSONA_PROMPT: systemPrompt,
      PERSONA_PROMPT_FILEPATH: writeComposedPromptFile(opts.name, systemPrompt),
      MCP_CONFIG_FLAGS: mcpConfigFlagsFor(mcpConfigPath),
      ADD_DIR_FLAGS: claudeAddDirFlags(),
      capturedVars: phase1.current.capturedVars ?? undefined,
    };
    const startResult = resolveHook('start', hookStart, effectiveCurrent, {
      spawnOpts: {
        name: opts.name,
        cwd: opts.cwd,
        model: opts.model,
        thinking: opts.thinking,
        task: opts.task,
        appendSystemPrompt: systemPrompt,
        dangerouslySkipPermissions: permissions === 'skip',
        sessionId: generatedSessionId,
        ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      },
      templateVars,
    });

    // Scaffold isolated HOME if agent has an account configured
    let accountHome: string | undefined;
    if (phase1.current.account && ctx.accountStore) {
      const home = ctx.accountStore.scaffoldAgentHome(opts.name, phase1.current.account);
      if (home) {
        accountHome = home;
        console.log(`[lifecycle] ${opts.name}: using account "${phase1.current.account}" (HOME=${home})`);
      } else {
        console.warn(`[lifecycle] ${opts.name}: account "${phase1.current.account}" not found or missing credentials`);
      }
    }

    // Wrap launch command with agent env vars
    const wrappedStart = wrapLaunchResult(startResult, effectiveCurrent, personaFile, accountHome);

    const capturedNow = await dispatchHookResult(ctx, opts.proxyId, tmuxSession, wrappedStart, { agentName: opts.name });
    const sessionId = reconcileSessionId(opts.name, generatedSessionId, capturedNow);

    // 5. Wait for CLI init, then inject /rename, then the task if the start hook left it off the launch line
    await injectRename(ctx, opts.proxyId, tmuxSession, adapter, opts.name);
    await pasteTaskIfHookDroppedIt(ctx, opts.proxyId, tmuxSession, hookStart, opts.task);

    // Let the CLI fully initialize before finalizing state
    await sleep(POST_SPAWN_ACTIVE_DELAY_MS);

    // ── Phase 3: finalize (lock) ──
    return await finalizeToActive(ctx, opts.name, 'spawning', 'spawn_interrupted', {
      lastActivity: new Date().toISOString(),
      spawnCount: spawnCount + 1,
      lastContextPct: 0,
      baselineTokens: null,
      currentSessionId: sessionId,
    }, 'spawned', {
      engine,
      model: opts.model,
      sessionId,
    }, 'spawn');
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Resume a suspended agent.
 *
 * Phase 1: validate + transition to 'resuming'
 * Phase 2: create tmux session, paste resume command, rename, optional task
 * Phase 3: validate still 'resuming' + transition to 'active'
 */
export async function resumeAgent(
  ctx: LifecycleContext,
  name: string,
  opts?: { task?: string },
): Promise<AgentRecord> {
  const peers = computePeers(ctx, name);

  // ── Phase 1: validate + transition to 'resuming' ──
  const phase1 = await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    if (!canResume(agent)) {
      throw new Error(`Agent "${name}" is in state "${agent.state}", expected suspended or failed`);
    }
    const proxyId = requireProxy(agent);
    const tmuxSession = sessionName(agent);

    const current = ctx.db.updateAgentState(name, 'resuming', agent.version, {
      lastActivity: new Date().toISOString(),
    });

    return {
      current,
      proxyId,
      tmuxSession,
      engine: agent.engine,
      cwd: agent.cwd,
      persona: agent.persona,
      permissions: agent.permissions,
      currentSessionId: agent.currentSessionId,
      hookStart: agent.hookStart,
      hookResume: agent.hookResume,
    };
  });

  const { proxyId, tmuxSession, cwd, persona, currentSessionId } = phase1;

  // Resolve engine config defaults beneath agent-level fields
  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const engine = effectiveCurrent.engine;
  const permissions = effectiveCurrent.permissions;
  const hookStart = effectiveCurrent.hookStart;
  const hookResume = effectiveCurrent.hookResume;

  const watchdog = startWatchdog(ctx, name, 'resuming', RESUME_TIMEOUT_MS, proxyId, tmuxSession);

  try {
    // ── Phase 2: slow proxy work (no lock) ──
    const adapter = getAdapter(engine);

    // 1. Compose system prompt (no proxy dependency)
    const systemPrompt = buildSystemPrompt(ctx, name, peers, persona);

    // 2. Reuse existing tmux session if it survived suspend (preserves Watch-tab
    //    attachments and any manual operator tweaks). Only create fresh if gone.
    const hasResult = await ctx.proxyDispatch(proxyId, {
      action: 'has_session',
      sessionName: tmuxSession,
    }).catch(() => ({ ok: false, data: false }));
    const sessionExists = hasResult.ok && hasResult.data === true;

    if (!sessionExists) {
      const createResult = await createSessionAndWriteProfile(ctx, proxyId, tmuxSession, cwd, adapter, name, systemPrompt, persona);
      if (!createResult.ok) {
        await ctx.locks.withLock(name, async () => {
          const latest = ctx.db.getAgent(name);
          if (latest && latest.state === 'resuming') {
            const reason = `Failed to create tmux session: ${createResult.error ?? 'unknown'}`;
            const now = new Date().toISOString();
            ctx.db.updateAgentState(name, 'failed', latest.version, {
              failedAt: now,
              failureReason: reason,
              lastFailedAt: now,
              lastFailureReason: reason,
            });
            ctx.db.logEvent(name, 'resume_failed', undefined, { reason: createResult.error });
          }
        });
        throw new Error(`Resume failed: could not create tmux session for "${name}": ${createResult.error ?? 'unknown'}`);
      }
    } else {
      // Session alive — write updated config profile if needed
      const personaAdapter = getAdapter(engine);
      if (personaAdapter.usesConfigProfile && systemPrompt) {
        await ctx.proxyDispatch(proxyId, {
          action: 'write_codex_profile',
          profileName: name,
          developerInstructions: systemPrompt,
        }).catch(() => {});
      }
    }

    // 4. Build and paste resume command (or spawn with new session ID if none)
    //    Use hook resolver: hookResume for existing session, hookStart for fresh spawn.
    const personaFile = resolvePersonaFilePath(name, persona);

    // 4a. Per-persona MCP allowlist (CC). Same flow as spawnAgent — re-materialise
    // on resume so persona-file edits between sessions are honoured.
    const mcpAllowlist = resolveMcpAllowlist(name, persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, proxyId, name, cwd, mcpAllowlist)
      : undefined;

    // SESSION_ID resolution: DB currentSessionId → capturedVars.SESSION_ID → null (fresh spawn).
    // A stored id that disk contradicts loses to a captured id disk confirms.
    const storedSessionId = preferOnDiskSessionId(
      name,
      currentSessionId,
      phase1.current.capturedVars?.['SESSION_ID'],
    );
    const resolvedSessionId = storedSessionId
      ?? phase1.current.capturedVars?.['SESSION_ID']
      ?? null;
    const resumeTemplateVars: TemplateVars = {
      AGENT_NAME: name,
      AGENT_CWD: cwd,
      SESSION_ID: resolvedSessionId ?? undefined,
      PERSONA_PROMPT: systemPrompt,
      PERSONA_PROMPT_FILEPATH: writeComposedPromptFile(name, systemPrompt),
      MCP_CONFIG_FLAGS: mcpConfigFlagsFor(mcpConfigPath),
      ADD_DIR_FLAGS: claudeAddDirFlags(),
      capturedVars: phase1.current.capturedVars ?? undefined,
    };

    if (!storedSessionId) {
      console.log(`[lifecycle] ${name}: no stored session ID, will spawn fresh via hookStart`);
    }

    const { result: resumeResult, sessionId: resumeSessionId } = resolveResumeOrStartHook({
      adapter,
      hookResume,
      hookStart,
      agentRecord: effectiveCurrent,
      sessionId: storedSessionId,
      name,
      cwd,
      resumeTask: adapter.supportsResumePrompt ? opts?.task : undefined,
      startTask: opts?.task,
      systemPrompt,
      permissions,
      templateVars: resumeTemplateVars,
      ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
    });

    // Scaffold isolated HOME if agent has an account configured
    let accountHome: string | undefined;
    if (phase1.current.account && ctx.accountStore) {
      const home = ctx.accountStore.scaffoldAgentHome(name, phase1.current.account);
      if (home) accountHome = home;
    }

    // Wrap launch command with agent env vars
    const wrappedResume = wrapLaunchResult(resumeResult, effectiveCurrent, personaFile, accountHome);

    const capturedNow = await dispatchHookResult(ctx, proxyId, tmuxSession, wrappedResume, { agentName: name });
    const sessionId = reconcileSessionId(name, resumeSessionId, capturedNow);

    // 5. /rename injection
    await injectRename(ctx, proxyId, tmuxSession, adapter, name);

    // 6. Paste task if provided (and resuming existing session).
    // Skip if the engine consumed the task inline via buildResumeCommand.
    if (opts?.task && storedSessionId && !adapter.supportsResumePrompt) {
      await sleep(POST_RENAME_TASK_DELAY_MS);
      await ctx.proxyDispatch(proxyId, {
        action: 'paste',
        sessionName: tmuxSession,
        text: opts.task,
        pressEnter: true,
      });
    }

    // ── Phase 3: finalize (lock) ──
    return await finalizeToActive(ctx, name, 'resuming', 'resume_interrupted', {
      tmuxSession,
      lastActivity: new Date().toISOString(),
      stateBeforeShutdown: null,
      lastContextPct: 0,
      baselineTokens: null,
      currentSessionId: sessionId,
    }, 'resumed', { sessionId }, 'resume');
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Suspend an agent: send exit command, wait, mark as suspended.
 *
 * Phase 1: validate + transition to 'suspending'
 * Phase 2: paste exit, wait, verify session gone, optional kill
 * Phase 3: validate still 'suspending' + transition to 'suspended'
 */
export async function suspendAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<AgentRecord> {
  // ── Phase 1: validate + transition to 'suspending' ──
  const phase1 = await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    if (!canSuspend(agent)) {
      throw new Error(`Agent "${name}" is in state "${agent.state}", expected active or idle`);
    }
    const proxyId = requireProxy(agent);

    const current = ctx.db.updateAgentState(name, 'suspending', agent.version, {
      lastActivity: new Date().toISOString(),
    });

    return { current, proxyId, engine: agent.engine, hookExit: agent.hookExit, tmuxSession: sessionName(agent) };
  });

  const { proxyId, tmuxSession } = phase1;

  // Resolve engine config defaults beneath agent-level fields
  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const hookExit = effectiveCurrent.hookExit;

  const watchdog = startWatchdog(ctx, name, 'suspending', SUSPEND_TIMEOUT_MS, proxyId, tmuxSession);

  try {
    // ── Phase 2: slow proxy work (no lock) ──

    // Send exit command via hook resolver
    const exitResult = resolveHook('exit', hookExit, effectiveCurrent);
    await dispatchHookResult(ctx, proxyId, tmuxSession, exitResult, { agentName: name });

    // Wait for process to exit, then verify
    await sleep(EXIT_WAIT_MS);

    // Session ID capture is now handled by capture steps in the exit pipeline.
    // If the exit hook included a capture step with var=SESSION_ID, it's already
    // stored in captured_vars and currentSessionId by dispatchHookResult.

    // Check if session is still alive — but don't kill it.
    // Preserve the tmux session so the user can inspect final state via Watch tab.
    // The session will be cleaned up on next spawn or destroy.
    const sessionGone = await ctx.proxyDispatch(proxyId, {
      action: 'has_session',
      sessionName: tmuxSession,
    });
    const exited = !sessionGone.ok || sessionGone.data !== true;
    if (!exited) {
      console.log(`[lifecycle] ${name}: session still alive after exit — preserving for inspection`);
    }

    // ── Phase 3: finalize (lock) ──
    return await ctx.locks.withLock(name, async () => {
      const latest = ctx.db.getAgent(name);
      if (!latest) throw new Error(`Agent "${name}" disappeared during suspend`);

      if (latest.state !== 'suspending') {
        ctx.db.logEvent(name, 'suspend_interrupted', undefined, { finalState: latest.state });
        return latest;
      }

      const updated = ctx.db.updateAgentState(name, 'suspended', latest.version, {
        lastActivity: new Date().toISOString(),
      });
      ctx.db.logEvent(name, 'suspended');
      return updated;
    });
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Resolve the "master" persona name for a possibly-scaled-up agent.
 *
 * Resolution order:
 *   1. Explicit `derived_from: <master>` field in the agent's persona
 *      frontmatter (preferred — `scripts/scale-up.sh` writes this when
 *      cloning a base persona).
 *   2. Name-pattern stripping: `pwa-a` → `pwa` if `pwa.md` exists. Used
 *      as a fallback for older scaled personas that pre-date the
 *      `derived_from` field.
 *   3. Self-master: singletons (`tl`, `brain`, hyphenated-but-unique
 *      names like `Tridion-expert`) where nothing else matches.
 *
 * In every case, the returned name must correspond to an existing persona
 * file under `getPersonasDir()` — a `derived_from` pointing at a missing
 * persona is ignored so we don't write to a dangling memory dir.
 */
function resolveMasterPersona(name: string): string {
  const personasDir = getPersonasDir();

  // 1. Frontmatter `derived_from` (preferred path).
  const ownPath = join(personasDir, `${name}.md`);
  if (existsSync(ownPath)) {
    try {
      const raw = readFileSync(ownPath, 'utf-8');
      const { frontmatter } = parseFrontmatter(raw);
      const derived = frontmatter['derived_from'];
      if (typeof derived === 'string' && derived.length > 0 && derived !== name) {
        const derivedPath = join(personasDir, `${derived}.md`);
        if (existsSync(derivedPath)) return derived;
        console.warn(`[handoff] ${name}: derived_from='${derived}' but ${derivedPath} not found — falling back`);
      }
    } catch {
      // Frontmatter read failures are non-fatal here — fall through to step 2.
    }
  }

  // 2. Name-pattern stripping (legacy fallback for personas without derived_from).
  const dashIdx = name.lastIndexOf('-');
  if (dashIdx > 0) {
    const candidate = name.slice(0, dashIdx);
    const candidatePath = join(personasDir, `${candidate}.md`);
    if (existsSync(candidatePath)) return candidate;
  }

  // 3. Self-master.
  return name;
}

/**
 * Map a host-side project directory (e.g. `/Users/<user>/dev/project-a`)
 * to the Claude Code projects slug convention used by `~/.claude/projects/`:
 * a leading `-` followed by the absolute path with each `/` AND each `.`
 * replaced by `-`. The `.` mapping is what turns a username containing a dot
 * (e.g. `first.last`) into `first-last` in the slug.
 *
 * `/Users/<user>/dev/conductor` → `-Users-<user>-dev-conductor`
 *
 * Returns null if the input is not an absolute path.
 */
function projectMemorySlug(cwd: string): string | null {
  if (!cwd.startsWith('/')) return null;
  return cwd.replace(/[/.]/g, '-');
}

/**
 * First message a recycled session receives. The orchestrator stopped writing MEMORY.md
 * pointers to handoff files, so the agent must list the folder itself. Ticket state lives
 * in one shared file per ticket (persona _default.md section 4a), so the agent reads that
 * before resuming.
 */
export function buildRecycleTask(name: string, cwd: string): string {
  const slug = projectMemorySlug(cwd);
  const memoryDir = slug ? `~/.claude/projects/${slug}/memory` : "your project's memory folder";
  return [
    'Your previous instance was recycled to reset context. Reconstruct from durable state:',
    '1. Your persona is reloaded (system prompt + body) — re-read it.',
    '2. Recent activity: `git log --oneline -10`',
    '3. Peer status: `collab agents`',
    '4. Your last messages: `collab queue --limit 20`',
    `5. Handoff snapshot from the previous instance: the newest \`handoff_${name}_*.md\` in \`${memoryDir}\` (\`ls -1 ${memoryDir}/handoff_${name}_*.md | LC_ALL=C sort | tail -1\`). Read it to recover context.`,
    `6. Notes your previous instance wrote for this session: any \`handoff*.md\` in \`${cwd}/scratch/\` from the last day.`,
    '7. If the handoff, your notes, your messages or your branch name point at a ticket, read its state file before anything else: `~/dev/conductor/scratch/tickets/phx-XXXX.md` (or `pr-<repo>-<number>.md`). It may not exist yet. If a startup-context block above already shows that ticket\'s `## Now`, open the file only for what it does not show.',
    `8. Do the owed work FIRST, before going idle: every \`## Owed\` line that names you (${name}) as who does it, and every item those notes leave for "the fresh session" or "after recycle". Reading them is not enough; work left for this session is waiting on you. List your owed lines across all tickets with one command, and do not read or grep every ticket file instead: ${owedCommand(name)}`,
    'Then resume your work; notify the operator if anything needs attention.',
  ].join('\n');
}

/**
 * One command that prints only the `## Owed` lines naming the agent, across
 * every ticket file. Reading whole ticket files to find them cost up to 7k
 * tokens per restart; this prints a few lines.
 */
function owedCommand(name: string): string {
  // Owner-only: the name ends the line ("... tl.") or follows "Owner:" / "Who:",
  // so an item that merely mentions the agent is not listed.
  const awk =
    `/^## /{o=($0=="## Owed"); next} ` +
    `o && NF && ($0 ~ ("(^|[^A-Za-z0-9-])" n "[.)]*[[:space:]]*$") || $0 ~ ("[OoWw](wner|ho):?[[:space:]]+" n "([^A-Za-z0-9-]|$)")) ` +
    `{f=FILENAME; sub(/.*\\//,"",f); print f": "$0}`;
  return `\`awk -v n='${name}' '${awk}' ~/dev/conductor/scratch/tickets/*.md\``;
}

/** Longest message body a handoff quotes in full; the rest is one lookup away. */
export const HANDOFF_MESSAGE_MAX_CHARS = 800;

/**
 * Best-effort mirror of the destroy handoff snapshot into the master's
 * project memory directory, where it can be picked up by future Claude
 * Code sessions of the master persona via that project's `MEMORY.md` index.
 *
 * Writes ONE file:
 *   - `<CLAUDE_PROJECTS_DIR>/<projectSlug>/memory/handoff_<name>_<ts>.md`
 *
 * It deliberately does NOT index that file in `MEMORY.md` — see the comment at the write site.
 * The index is created once, with a hint on how to list snapshots, if it does not exist yet.
 *
 * Silently no-ops when:
 *   - `CLAUDE_PROJECTS_DIR` env is unset (test mode / operators who haven't
 *     opted in to the bind-mount)
 *   - the master persona has no resolvable cwd
 *   - the cwd is not an absolute host path
 */
function mirrorHandoffToProjectMemory(
  master: string,
  destroyedName: string,
  timestamp: string,
  body: string,
): void {
  const projectsDir = process.env['CLAUDE_PROJECTS_DIR'];
  if (!projectsDir) return;

  try {
    const masterPath = join(getPersonasDir(), `${master}.md`);
    if (!existsSync(masterPath)) return;
    const { frontmatter } = parseFrontmatter(readFileSync(masterPath, 'utf-8'));
    const cwd = frontmatter['cwd'];
    if (typeof cwd !== 'string' || cwd.length === 0) return;

    const slug = projectMemorySlug(cwd);
    if (!slug) return;

    const memoryDir = join(projectsDir, slug, 'memory');
    mkdirSync(memoryDir, { recursive: true });

    const filename = `handoff_${destroyedName}_${timestamp}.md`;
    const filePath = join(memoryDir, filename);
    const frontmatterHeader =
      `---\n` +
      `name: Handoff from ${destroyedName}\n` +
      `description: Destroy-time snapshot of ${destroyedName} (scaled from ${master}) — last tmux pane + recent dashboard messages\n` +
      `type: project\n` +
      `---\n\n`;
    writeFileSync(filePath, frontmatterHeader + body, 'utf-8');

    // Do NOT write a per-destroy pointer into MEMORY.md. It used to append one row per
    // destroy, forever, and that was wrong twice over:
    //
    //  1. It never pruned. 68 such rows had accumulated across 10 of the 12 memory indexes by
    //     2026-09-02, in a file with a hard byte budget. One index was 13 rows of pointer in a
    //     1,486-byte file.
    //  2. It appended to the END, and the memory loader truncates an over-budget index from the
    //     END — so on exactly the large indexes where the budget bites, the pointer landed below
    //     the cut and was invisible to the agent it was written for.
    //
    // Those combined into the real damage: because the rows were useless where they landed,
    // agents tidied them up near the top to make them visible, which pushed real entries below
    // the cut and evicted them. The eviction was caused by the tidying and the tidying by writing
    // where nobody reads.
    //
    // Bounding the growth (replacing the previous row instead of appending) was considered and
    // rejected: on a large index the row is still below the cut, so it would keep the cost and
    // still deliver nothing. There is no position the orchestrator can safely write to — putting
    // it near the top means rewriting a curated file and displacing entries, which is the damage.
    //
    // Discovery does not depend on the pointer. The snapshot filename carries the agent and the
    // timestamp, so `handoff_<agent>_*.md` in this directory finds every one of them. When the
    // index does not exist yet we create it once with that hint, and never append again.
    const indexPath = join(memoryDir, 'MEMORY.md');
    if (!existsSync(indexPath)) {
      writeFileSync(
        indexPath,
        '> One line per memory, newest-relevant first. This index is truncated from the END when\n' +
          '> it exceeds the loader budget, so position decides what a crossing costs.\n' +
          '>\n' +
          '> Destroy-time handoff snapshots are NOT indexed here — they would grow without bound.\n' +
          '> Find them by listing `handoff_<agent>_*.md` in this directory; the date is in the\n' +
          '> filename.\n',
        'utf-8',
      );
    }
    console.log(`[handoff] ${destroyedName}: mirrored to ${filePath}`);
  } catch (err) {
    console.warn(`[handoff] ${destroyedName}: project-memory mirror failed: ${(err as Error).message}`);
  }
}

function clipHandoffMessage(msg: DashboardMessage): string {
  if (msg.message.length <= HANDOFF_MESSAGE_MAX_CHARS) return msg.message;
  const where = msg.queueId !== null ? `\`collab queue --id ${msg.queueId}\`` : 'the dashboard';
  return `${msg.message.slice(0, HANDOFF_MESSAGE_MAX_CHARS).trimEnd()} … [cut at ${HANDOFF_MESSAGE_MAX_CHARS} of ${msg.message.length} chars; full text: ${where}]`;
}

/**
 * Build the markdown body for a destroy handoff page. Captures the agent's
 * identity, the last tmux pane snapshot, and the last 10 dashboard messages
 * so the operator (and any master persona reading the page) can see what the
 * agent was doing at the moment of teardown.
 */
// Exported for tests: the session-pointer branches are conditional on fields a
// destroyed agent may lack, and driving them directly beats simulating a destroy.
export function composeHandoffBody(
  agent: AgentRecord,
  master: string,
  tmuxCapture: string,
  recentMessages: DashboardMessage[],
  destroyedAt: Date,
): string {
  const lines: string[] = [];
  lines.push(`# Handoff: ${agent.name} → ${master}`);
  lines.push('');
  lines.push(`**Destroyed at:** ${destroyedAt.toISOString()}`);
  lines.push(`**Agent name:** \`${agent.name}\``);
  if (master === agent.name) {
    lines.push(`**Master:** \`${master}\` (self — singleton agent, no scale-up parent detected)`);
  } else {
    lines.push(`**Master:** \`${master}\` (derived by stripping the trailing suffix from the agent name)`);
  }
  lines.push(`**State at destroy:** ${agent.state}`);
  lines.push(`**Engine:** ${agent.engine}`);
  if (agent.cwd) lines.push(`**cwd:** \`${agent.cwd}\``);
  // Point at the outgoing transcript. A handoff is a summary by construction, so
  // the successor will sometimes need detail this note did not carry — and the
  // session id is the only way back to it. Recorded here rather than left in the
  // event log, because a successor has to already suspect it needs the id before
  // it would think to go looking, and by then it does not know what to look for.
  if (agent.currentSessionId) {
    lines.push(`**Session id:** \`${agent.currentSessionId}\``);
    const slug = agent.cwd ? projectMemorySlug(agent.cwd) : null;
    if (slug) {
      lines.push(`**Transcript:** \`~/.claude/projects/${slug}/${agent.currentSessionId}.jsonl\``);
      lines.push('');
      lines.push('_Grep that transcript for the topic you are missing. Do not open it whole — these run to thousands of lines and will fill a fresh context faster than this handoff saves._');
    }
  }
  lines.push('');
  lines.push('## Last tmux pane capture');
  lines.push('');
  if (tmuxCapture.trim().length > 0) {
    lines.push('```');
    lines.push(tmuxCapture.trimEnd());
    lines.push('```');
  } else {
    lines.push('_(no tmux capture available — agent had no live session at destroy time)_');
  }
  lines.push('');
  lines.push('## Recent dashboard messages');
  lines.push('');
  if (recentMessages.length === 0) {
    lines.push('_(no recent dashboard messages on this agent\'s queue)_');
  } else {
    for (const msg of recentMessages) {
      const arrow = msg.direction === 'to_agent' ? '→ (incoming)' : '← (outgoing)';
      const topicLabel = msg.topic ? ` _topic: ${msg.topic}_` : '';
      lines.push(`### ${msg.createdAt} ${arrow}${topicLabel}`);
      lines.push('');
      const quoted = clipHandoffMessage(msg).split('\n').map((l) => `> ${l}`).join('\n');
      lines.push(quoted);
      lines.push('');
    }
  }
  lines.push('---');
  lines.push('_Written by the orchestrator when the agent was destroyed._');
  return lines.join('\n');
}

/**
 * Best-effort handoff snapshot at destroy time. Writes a Page at
 * `<PAGES_DIR>/handoff-<name>-<timestamp>/index.md` capturing the agent's
 * identity, last tmux pane, and recent messages. Failures here are logged
 * but never block the actual destroy — operator confirmation of teardown is
 * the contract; the handoff is a courtesy.
 *
 * If `PAGES_DIR` is unset, the handoff is skipped silently (test mode).
 */
async function captureDestroyHandoff(
  ctx: LifecycleContext,
  agent: AgentRecord,
): Promise<void> {
  const pagesDir = process.env['PAGES_DIR'];
  if (!pagesDir) return;

  try {
    const now = new Date();
    const ts =
      now.getUTCFullYear().toString() +
      String(now.getUTCMonth() + 1).padStart(2, '0') +
      String(now.getUTCDate()).padStart(2, '0') +
      '-' +
      String(now.getUTCHours()).padStart(2, '0') +
      String(now.getUTCMinutes()).padStart(2, '0') +
      String(now.getUTCSeconds()).padStart(2, '0');
    // Slug must satisfy SLUG_RE in routes.ts: ^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$
    const slug = `handoff-${agent.name.toLowerCase()}-${ts}`;
    const master = resolveMasterPersona(agent.name);

    let tmuxCapture = '';
    if (agent.proxyId && agent.tmuxSession) {
      try {
        const result = await ctx.proxyDispatch(agent.proxyId, {
          action: 'capture',
          sessionName: agent.tmuxSession,
          lines: 30,
        });
        if (result.ok && typeof result.data === 'string') {
          tmuxCapture = result.data;
        }
      } catch (err) {
        console.warn(`[handoff] ${agent.name}: tmux capture failed: ${(err as Error).message}`);
      }
    }

    let recentMessages: DashboardMessage[] = [];
    try {
      const threads = ctx.db.getDashboardThreads(agent.name, 10);
      recentMessages = threads[agent.name] ?? [];
    } catch (err) {
      console.warn(`[handoff] ${agent.name}: dashboard-message fetch failed: ${(err as Error).message}`);
    }

    const body = composeHandoffBody(agent, master, tmuxCapture, recentMessages, now);

    const slugDir = join(pagesDir, slug);
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(join(slugDir, 'index.md'), body, 'utf-8');
    const totalBytes = Buffer.byteLength(body, 'utf-8');
    ctx.db.createPage({
      slug,
      title: `Handoff: ${agent.name} → ${master}`,
      agent: master,
      fileCount: 1,
      totalBytes,
    });
    console.log(`[handoff] Captured for ${agent.name} → /pages/${slug} (master: ${master})`);

    // Best-effort mirror to the master's project memory dir (no-op when
    // CLAUDE_PROJECTS_DIR is unset, e.g. tests or operators who haven't
    // opted in to the bind-mount).
    mirrorHandoffToProjectMemory(master, agent.name, ts, body);
  } catch (err) {
    console.warn(`[handoff] ${agent.name}: capture failed (continuing with destroy): ${(err as Error).message}`);
  }
}

/**
 * Destroy an agent: kill tmux session, remove from registry.
 * Single-phase lock — fast operation.
 *
 * Before the destructive steps, captures a handoff snapshot to
 * `/pages/handoff-<name>-<ts>/` so the operator and the agent's master
 * persona can see what the destroyed instance was doing at teardown.
 * Snapshot capture is best-effort and never blocks the destroy.
 */
export async function destroyAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);

    // Snapshot BEFORE we kill anything — once the tmux session is gone, the
    // capture would return empty.
    await captureDestroyHandoff(ctx, agent);

    if (agent.proxyId && agent.tmuxSession) {
      await ctx.proxyDispatch(agent.proxyId, {
        action: 'kill_session',
        sessionName: agent.tmuxSession,
      });
    }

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
    if (existsSync(personaPath)) {
      unlinkSync(personaPath);
    }

    ctx.db.deleteAgent(name);
    ctx.db.logEvent(name, 'destroyed');
  });
}

/**
 * Execute a reload: exit current session, resume with fresh context.
 *
 * Queue mode: single-phase lock, sets reloadQueued flag.
 * Immediate mode:
 *   Phase 1: validate + transition to 'suspending'
 *   Phase 2: exit, wait, kill, create fresh session, paste resume, rename, optional task
 *   Phase 3: validate still 'suspending' + transition to 'active'
 */
export async function reloadAgent(
  ctx: LifecycleContext,
  name: string,
  opts?: { immediate?: boolean; task?: string },
): Promise<AgentRecord> {
  // Queue mode: set flag and return
  if (!opts?.immediate) {
    return ctx.locks.withLock(name, async () => {
      const agent = ctx.db.getAgent(name);
      if (!agent) throw new Error(`Agent "${name}" not found`);
      if (!canSuspend(agent)) {
        throw new Error(`Agent "${name}" is in state "${agent.state}", cannot queue reload`);
      }
      const updated = ctx.db.updateAgentState(name, agent.state, agent.version, {
        reloadQueued: 1,
        reloadTask: opts?.task ?? null,
      });
      ctx.db.logEvent(name, 'reload_queued');
      return updated;
    });
  }

  // Immediate mode: three-phase
  const peers = computePeers(ctx, name);

  // ── Phase 1: validate + transition to 'suspending' ──
  const phase1 = await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    if (!canSuspend(agent)) {
      throw new Error(`Agent "${name}" is in state "${agent.state}", cannot reload`);
    }
    const proxyId = requireProxy(agent);

    const current = ctx.db.updateAgentState(name, 'suspending', agent.version, {
      lastActivity: new Date().toISOString(),
    });

    return {
      current,
      proxyId,
      engine: agent.engine,
      cwd: agent.cwd,
      persona: agent.persona,
      permissions: agent.permissions,
      previousContextPct: agent.lastContextPct,
      currentSessionId: agent.currentSessionId,
      spawnCount: agent.spawnCount,
      reloadTask: agent.reloadTask,
      oldTmuxSession: sessionName(agent),
      hookStart: agent.hookStart,
      hookResume: agent.hookResume,
      hookExit: agent.hookExit,
    };
  });

  const {
    proxyId, cwd, persona, previousContextPct,
    currentSessionId, spawnCount, reloadTask, oldTmuxSession,
  } = phase1;

  // Resolve engine config defaults beneath agent-level fields
  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const engine = effectiveCurrent.engine;
  const permissions = effectiveCurrent.permissions;
  const hookStart = effectiveCurrent.hookStart;
  const hookResume = effectiveCurrent.hookResume;
  const hookExit = effectiveCurrent.hookExit;

  const watchdog = startWatchdog(ctx, name, 'suspending', RELOAD_TIMEOUT_MS, proxyId, oldTmuxSession);

  try {
    // ── Phase 2: slow proxy work (no lock) ──
    const adapter = getAdapter(engine);

    // 1. Send exit command via hook resolver
    const exitResult = resolveHook('exit', hookExit, effectiveCurrent);
    await dispatchHookResult(ctx, proxyId, oldTmuxSession, exitResult, { agentName: name });

    // 2. Wait for exit
    await sleep(EXIT_WAIT_MS);

    // Session ID capture is now handled by capture steps in the exit pipeline.

    // 3. Kill tmux session
    await ctx.proxyDispatch(proxyId, {
      action: 'kill_session',
      sessionName: oldTmuxSession,
    });

    // 4. Compose system prompt (no proxy dependency)
    const systemPrompt = buildSystemPrompt(ctx, name, peers, persona);

    // 5. Create fresh tmux session + write config profile
    const tmuxSession = `agent-${name}`;
    await createSessionAndWriteProfile(ctx, proxyId, tmuxSession, cwd, adapter, name, systemPrompt, persona);

    const taskText = opts?.task ?? reloadTask;
    // For engines that support inline resume prompts (e.g. Codex), pass the task
    // as a positional CLI argument instead of pasting it separately into tmux.
    // This avoids Codex's unreliable multiline paste handling.
    const inlineTask = adapter.supportsResumePrompt && taskText
      ? `[orchestrator → ${name}] ${taskText}`
      : undefined;

    const personaFile = resolvePersonaFilePath(name, persona);

    // Per-persona MCP allowlist (CC). Reload is the natural place to pick up
    // mcps: edits — operator dashboards trigger reload after persona edits.
    const mcpAllowlist = resolveMcpAllowlist(name, persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, proxyId, name, cwd, mcpAllowlist)
      : undefined;

    // Read-after-write outside lock: the exit pipeline's capture step wrote
    // capturedVars atomically via updateAgentCapturedVar (SQL UPDATE) during
    // Phase 2's dispatchHookResult. This read is intentionally outside the
    // Phase 3 lock — the captured var is already persisted, and no concurrent
    // operation clears capturedVars between exit dispatch and this point.
    const postExitAgent = ctx.db.getAgent(name);
    const existingSessionId = postExitAgent?.capturedVars?.['SESSION_ID'] ?? currentSessionId;

    const reloadTemplateVars: TemplateVars = {
      AGENT_NAME: name,
      AGENT_CWD: cwd,
      SESSION_ID: existingSessionId ?? name,
      PERSONA_PROMPT: systemPrompt,
      PERSONA_PROMPT_FILEPATH: writeComposedPromptFile(name, systemPrompt),
      MCP_CONFIG_FLAGS: mcpConfigFlagsFor(mcpConfigPath),
      ADD_DIR_FLAGS: claudeAddDirFlags(),
      capturedVars: postExitAgent?.capturedVars ?? phase1.current.capturedVars ?? undefined,
    };

    const { result: reloadResult, sessionId: reloadSessionId } = resolveResumeOrStartHook({
      adapter,
      hookResume,
      hookStart,
      agentRecord: effectiveCurrent,
      sessionId: existingSessionId,
      name,
      cwd,
      resumeTask: inlineTask,
      startTask: inlineTask,
      systemPrompt,
      permissions,
      templateVars: reloadTemplateVars,
      ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
    });

    // Scaffold isolated HOME if agent has an account configured
    let accountHome: string | undefined;
    if (phase1.current.account && ctx.accountStore) {
      const home = ctx.accountStore.scaffoldAgentHome(name, phase1.current.account);
      if (home) accountHome = home;
    }

    // Wrap launch command with agent env vars
    const wrappedReload = wrapLaunchResult(reloadResult, effectiveCurrent, personaFile, accountHome);

    const capturedNow = await dispatchHookResult(ctx, proxyId, tmuxSession, wrappedReload, { agentName: name });
    const sessionId = reconcileSessionId(name, reloadSessionId, capturedNow);

    // 6. /rename injection
    await injectRename(ctx, proxyId, tmuxSession, adapter, name);

    // 7. Paste reload task if provided (skip if already passed as inline CLI prompt)
    if (taskText && !inlineTask) {
      await sleep(POST_RENAME_TASK_DELAY_MS);
      await ctx.proxyDispatch(proxyId, {
        action: 'paste',
        sessionName: tmuxSession,
        text: `[orchestrator → ${name}] ${taskText}`,
        pressEnter: true,
      });
    }

    // ── Phase 3: finalize (lock) ──
    return await finalizeToActive(ctx, name, 'suspending', 'reload_interrupted', {
      tmuxSession: `agent-${name}`,
      reloadQueued: 0,
      reloadTask: null,
      spawnCount: spawnCount + 1,
      lastContextPct: 0,
      baselineTokens: null,
      lastActivity: new Date().toISOString(),
      currentSessionId: sessionId,
    }, 'reloaded', {
      previousContextPct,
      sessionId,
    }, 'reload');
  } finally {
    clearTimeout(watchdog);
  }
}

const RECOVER_TIMEOUT_MS = parseInt(process.env['RECOVER_TIMEOUT_MS'] ?? '60000', 10);

/**
 * Recover a failed agent by killing its old session and starting fresh.
 * Sends a reconstruction prompt that tells the agent to read its own durable
 * state (collab queue, persona, git log) rather than trying to restore the
 * ephemeral session transcript.
 *
 * Accepts agents in 'failed' state only. Three-phase locking.
 */
export async function recoverAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<AgentRecord> {
  const peers = computePeers(ctx, name);

  // ── Phase 1: validate + transition to 'spawning' ──
  const phase1 = await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    if (agent.state !== 'failed') {
      throw new Error(`Agent "${name}" is in state "${agent.state}", recovery requires 'failed'`);
    }
    const proxyId = requireProxy(agent);

    const current = ctx.db.updateAgentState(name, 'spawning', agent.version, {
      lastActivity: new Date().toISOString(),
    });

    return {
      current,
      proxyId,
      cwd: agent.cwd,
      persona: agent.persona,
      spawnCount: agent.spawnCount,
      oldTmuxSession: sessionName(agent),
    };
  });

  const { proxyId, cwd, persona, spawnCount, oldTmuxSession } = phase1;

  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const engine = effectiveCurrent.engine;
  const permissions = effectiveCurrent.permissions;
  const hookStart = effectiveCurrent.hookStart;

  const watchdog = startWatchdog(ctx, name, 'spawning', RECOVER_TIMEOUT_MS, proxyId, oldTmuxSession);

  try {
    // ── Phase 2: slow proxy work (no lock) ──
    const adapter = getAdapter(engine);

    // 1. Kill old tmux session (best-effort — it may already be gone)
    await ctx.proxyDispatch(proxyId, {
      action: 'kill_session',
      sessionName: oldTmuxSession,
    }).catch(() => {});

    // 2. Compose system prompt
    const systemPrompt = buildSystemPrompt(ctx, name, peers, persona);

    // 3. Create fresh tmux session
    const tmuxSession = `agent-${name}`;
    await createSessionAndWriteProfile(ctx, proxyId, tmuxSession, cwd, adapter, name, systemPrompt, persona);

    // 4. Build spawn command with new session ID
    const generatedSessionId = randomUUID();
    const personaFile = resolvePersonaFilePath(name, persona);

    // Per-persona MCP allowlist (CC) — recover path also honours mcps:.
    // Resolve BEFORE templateVars so the MCP_CONFIG_FLAGS substitution can
    // see it.
    const mcpAllowlist = resolveMcpAllowlist(name, persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, proxyId, name, cwd, mcpAllowlist)
      : undefined;

    const templateVars: TemplateVars = {
      AGENT_NAME: name,
      AGENT_CWD: cwd,
      SESSION_ID: generatedSessionId,
      PERSONA_PROMPT: systemPrompt,
      PERSONA_PROMPT_FILEPATH: writeComposedPromptFile(name, systemPrompt),
      MCP_CONFIG_FLAGS: mcpConfigFlagsFor(mcpConfigPath),
      ADD_DIR_FLAGS: claudeAddDirFlags(),
    };

    const recoveryTask = [
      'Your previous session was lost. Reconstruct your context from durable state:',
      '1. Your persona and role are already loaded via system prompt',
      `2. Check recent git activity: \`git log --oneline -20\``,
      '3. Check peer status: \`collab agents\`',
      '4. Review your recent messages: \`collab queue --limit 20\`',
      '5. Notify the operator you have recovered: \`collab send operator --topic recovery "Session recovered, reconstructing context"\`',
      'Resume your work from where you left off.',
    ].join('\n');

    const startResult = resolveHook('start', hookStart, effectiveCurrent, {
      spawnOpts: {
        name,
        cwd,
        task: recoveryTask,
        appendSystemPrompt: systemPrompt,
        dangerouslySkipPermissions: permissions === 'skip',
        sessionId: generatedSessionId,
        ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      },
      templateVars,
    });

    // Scaffold isolated HOME if agent has an account configured
    let accountHome: string | undefined;
    if (phase1.current.account && ctx.accountStore) {
      const home = ctx.accountStore.scaffoldAgentHome(name, phase1.current.account);
      if (home) accountHome = home;
    }

    const wrappedStart = wrapLaunchResult(startResult, effectiveCurrent, personaFile, accountHome);
    const capturedNow = await dispatchHookResult(ctx, proxyId, tmuxSession, wrappedStart, { agentName: name });
    const sessionId = reconcileSessionId(name, generatedSessionId, capturedNow);

    // 5. Inject rename
    await injectRename(ctx, proxyId, tmuxSession, adapter, name);
    await sleep(POST_SPAWN_ACTIVE_DELAY_MS);

    // ── Phase 3: finalize ──
    return await finalizeToActive(ctx, name, 'spawning', 'recover_interrupted', {
      tmuxSession,
      spawnCount: spawnCount + 1,
      lastContextPct: 0,
      baselineTokens: null,
      lastActivity: new Date().toISOString(),
      currentSessionId: sessionId,
    }, 'recovered', {
      engine,
      sessionId,
      reason: 'auto-recovery from failed state',
    }, 'recover');
  } finally {
    clearTimeout(watchdog);
  }
}

const RECYCLE_TIMEOUT_MS = parseInt(process.env['RECYCLE_TIMEOUT_MS'] ?? '60000', 10);

/**
 * Recycle an agent: write a Q v1/v2 handoff snapshot, kill the existing
 * tmux session, then spawn fresh with a new SESSION_ID. The DB row and
 * persona file are preserved (in contrast to destroy).
 *
 * Sits between Reload (no context refresh — same session id via --resume)
 * and Destroy (terminal — removes the agent entirely):
 *
 *   Reload  → same SESSION_ID, persona prompt reapplied. Context preserved.
 *   Recycle → handoff snapshot + fresh SESSION_ID. Context wiped; new
 *             instance reads the snapshot via its master's MEMORY.md.
 *   Destroy → handoff snapshot + remove DB row + unlink persona file.
 *
 * Accepts agents in 'active', 'idle', or 'failed' state. Three-phase
 * locking. Reuses captureDestroyHandoff + spawn machinery.
 *
 * Foundation for Z (auto-recycle at 92% ctx) — same primitive, different
 * trigger source.
 */
/**
 * Unwedge an agent's tmux pane (item NN). Sends a keystroke sequence
 * proven to escape every wedge state we've observed:
 *
 *   Escape Escape  — exit any Claude TUI dialog (rewind, exit-confirm,
 *                    plan mode, file-permission prompt). One Escape can
 *                    leave Claude in a sub-dialog; two reliably returns
 *                    to the main TUI input or exits to shell.
 *   C-c C-c        — break any zsh continuation prompt (cmdand quote>,
 *                    dquote>, heredoc>) that has accumulated input
 *                    after a Claude crash. Also confirms the "Press
 *                    Ctrl-C again to exit" dialog if Claude prompted.
 *   Enter          — settle on a fresh zsh prompt.
 *
 * Stateless: no DB writes, no lifecycle phase transitions. Safe to
 * call on healthy agents (Escape against an empty TUI is a no-op; C-c
 * against an empty zsh prompt is a no-op). Designed as an operator
 * escape hatch on the dashboard for stuck agents.
 *
 * Throws if the proxy reports the tmux session is gone — caller
 * should Recover or Recycle in that case.
 */
export async function unwedgeAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<void> {
  const agent = ctx.db.getAgent(name);
  if (!agent) throw new Error(`Agent "${name}" not found`);
  const proxyId = requireProxy(agent);
  const tmuxSession = sessionName(agent);

  const sessionCheck = await ctx.proxyDispatch(proxyId, {
    action: 'has_session',
    sessionName: tmuxSession,
  });
  if (!(sessionCheck.ok && sessionCheck.data === true)) {
    throw new Error(`tmux session "${tmuxSession}" not found — agent must be Recovered or Recycled instead`);
  }

  const keys = ['Escape', 'Escape', 'C-c', 'C-c', 'Enter'];
  for (const key of keys) {
    await ctx.proxyDispatch(proxyId, {
      action: 'send_keys',
      sessionName: tmuxSession,
      keys: key,
    });
    await sleep(100);
  }

  ctx.db.logEvent(name, 'unwedged', undefined, { keys });
}

export async function recycleAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<AgentRecord> {
  const peers = computePeers(ctx, name);

  // ── Phase 1: validate + transition to 'spawning' ──
  const phase1 = await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    const acceptable = new Set(['active', 'idle', 'failed']);
    if (!acceptable.has(agent.state)) {
      throw new Error(`Agent "${name}" is in state "${agent.state}", recycle requires one of: active, idle, failed`);
    }
    const proxyId = requireProxy(agent);

    const current = ctx.db.updateAgentState(name, 'spawning', agent.version, {
      lastActivity: new Date().toISOString(),
    });

    return {
      current,
      proxyId,
      cwd: agent.cwd,
      persona: agent.persona,
      spawnCount: agent.spawnCount,
      oldTmuxSession: sessionName(agent),
      agentSnapshot: agent,
    };
  });

  const { proxyId, cwd, persona, spawnCount, oldTmuxSession, agentSnapshot } = phase1;

  const engineConfig = ctx.db.getEngineConfig(phase1.current.engine);
  const effectiveCurrent = resolveEffectiveConfig(phase1.current, engineConfig);
  const engine = effectiveCurrent.engine;
  const permissions = effectiveCurrent.permissions;
  const hookStart = effectiveCurrent.hookStart;

  const watchdog = startWatchdog(ctx, name, 'spawning', RECYCLE_TIMEOUT_MS, proxyId, oldTmuxSession);

  try {
    // ── Phase 2: handoff + kill + fresh spawn (no lock) ──
    const adapter = getAdapter(engine);

    // 1. Write handoff snapshot BEFORE killing — the tmux capture would
    //    return empty once the session is gone.
    await captureDestroyHandoff(ctx, agentSnapshot);

    // 2. Kill the existing tmux session (best-effort — may already be gone
    //    if the agent was in 'failed' state).
    await ctx.proxyDispatch(proxyId, {
      action: 'kill_session',
      sessionName: oldTmuxSession,
    }).catch(() => {});

    // 3. Compose system prompt
    const systemPrompt = buildSystemPrompt(ctx, name, peers, persona);

    // 4. Create fresh tmux session
    const tmuxSession = `agent-${name}`;
    await createSessionAndWriteProfile(ctx, proxyId, tmuxSession, cwd, adapter, name, systemPrompt, persona);

    // 5. Build start command with new SESSION_ID
    const generatedSessionId = randomUUID();
    const personaFile = resolvePersonaFilePath(name, persona);

    // Per-persona MCP allowlist (CC). Materialise BEFORE templateVars so the
    // MCP_CONFIG_FLAGS substitution can see it (when paired with PR #21).
    const mcpAllowlist = resolveMcpAllowlist(name, persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, proxyId, name, cwd, mcpAllowlist)
      : undefined;

    const templateVars: TemplateVars = {
      AGENT_NAME: name,
      AGENT_CWD: cwd,
      SESSION_ID: generatedSessionId,
      PERSONA_PROMPT: systemPrompt,
      PERSONA_PROMPT_FILEPATH: writeComposedPromptFile(name, systemPrompt),
      MCP_CONFIG_FLAGS: mcpConfigFlagsFor(mcpConfigPath),
      ADD_DIR_FLAGS: claudeAddDirFlags(),
    };

    const recycleTask = buildRecycleTask(name, cwd);

    const startResult = resolveHook('start', hookStart, effectiveCurrent, {
      spawnOpts: {
        name,
        cwd,
        task: recycleTask,
        appendSystemPrompt: systemPrompt,
        dangerouslySkipPermissions: permissions === 'skip',
        sessionId: generatedSessionId,
        ...(mcpConfigPath !== undefined ? { mcpConfigPath } : {}),
      },
      templateVars,
    });

    // Scaffold isolated HOME if agent has an account configured
    let accountHome: string | undefined;
    if (phase1.current.account && ctx.accountStore) {
      const home = ctx.accountStore.scaffoldAgentHome(name, phase1.current.account);
      if (home) accountHome = home;
    }

    const wrappedStart = wrapLaunchResult(startResult, effectiveCurrent, personaFile, accountHome);
    const capturedNow = await dispatchHookResult(ctx, proxyId, tmuxSession, wrappedStart, { agentName: name });
    const sessionId = reconcileSessionId(name, generatedSessionId, capturedNow);

    // 6. Inject /rename, then the pick-up task if the start hook left it off the launch line
    await injectRename(ctx, proxyId, tmuxSession, adapter, name);
    await pasteTaskIfHookDroppedIt(ctx, proxyId, tmuxSession, hookStart, recycleTask);
    await sleep(POST_SPAWN_ACTIVE_DELAY_MS);

    // ── Phase 3: finalize ──
    return await finalizeToActive(ctx, name, 'spawning', 'recycle_interrupted', {
      tmuxSession,
      spawnCount: spawnCount + 1,
      lastContextPct: 0,
      baselineTokens: null,
      lastActivity: new Date().toISOString(),
      currentSessionId: sessionId,
    }, 'recycled', {
      engine,
      sessionId,
      previousSessionId: agentSnapshot.currentSessionId ?? undefined,
    }, 'recycle');
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Interrupt an active agent: send escape keys to cancel current operation.
 * Single-phase lock — fast operation.
 */
export async function interruptAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    const proxyId = requireProxy(agent);

    // Resolve engine config defaults for hook fields
    const engineConfig = ctx.db.getEngineConfig(agent.engine);
    const effectiveAgent = resolveEffectiveConfig(agent, engineConfig);

    // Send interrupt via hook resolver
    const interruptResult = resolveHook('interrupt', effectiveAgent.hookInterrupt, effectiveAgent);
    await dispatchHookResult(ctx, proxyId, sessionName(agent), interruptResult, { keyDelay: INTERRUPT_KEY_DELAY_MS, agentName: name });

    ctx.db.logEvent(name, 'interrupted');
  });

  // Signal lifecycle op completion for cool-down coordination (Race 2 fix)
  ctx.onLifecycleOp?.(name);
}

/**
 * Send compact command to an agent.
 * Single-phase lock — fast operation.
 */
export async function compactAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    const proxyId = requireProxy(agent);

    // Resolve engine config defaults for hook fields
    const engineConfig = ctx.db.getEngineConfig(agent.engine);
    const effectiveAgent = resolveEffectiveConfig(agent, engineConfig);

    // Send compact command via hook resolver
    const compactResult = resolveHook('compact', effectiveAgent.hookCompact, effectiveAgent);
    if (compactResult.mode === 'skip') {
      console.log(`[lifecycle] ${name}: engine "${effectiveAgent.engine}" does not support compaction — skipping`);
      ctx.db.logEvent(name, 'compact_skipped', undefined, { reason: 'unsupported_engine' });
      return;
    }

    // Compact is not a launch hook — no env wrapping needed.
    // COLLAB_AGENT is already set in the tmux session env from spawn.
    await dispatchHookResult(ctx, proxyId, sessionName(agent), compactResult, { agentName: name });

    // Transition to active so the agent doesn't appear idle during compaction.
    // The health monitor will detect idle again once compaction finishes.
    if (agent.state === 'idle') {
      ctx.db.updateAgentState(name, 'active', agent.version, {
        lastActivity: new Date().toISOString(),
      });
    }

    ctx.db.logEvent(name, 'compact_requested');
  });

  // Signal lifecycle op completion for cool-down coordination (Race 2 fix)
  ctx.onLifecycleOp?.(name);
}

/**
 * Kill an agent: force-stop tmux session, mark as suspended.
 * Single-phase lock — fast operation. Works on any state (including transitional).
 */
export async function killAgent(
  ctx: LifecycleContext,
  name: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    const proxyId = requireProxy(agent);

    await ctx.proxyDispatch(proxyId, {
      action: 'kill_session',
      sessionName: sessionName(agent),
    });

    ctx.db.updateAgentState(name, 'suspended', agent.version, {
      tmuxSession: null,
      currentSessionId: null,
      lastActivity: new Date().toISOString(),
    });

    ctx.db.logEvent(name, 'killed');
  });
}

const LAUNCHES_CLAUDE = /(^|[\s;&|])claude(\s|$)/;

/**
 * A custom button that relaunches Claude (e.g. a persona's own "reload") must keep the agent's
 * route. The pane's shell still holds the exports from the first launch, so only the route
 * and its env are re-applied, on each shell step that launches claude.
 * Exported for test access.
 */
export function routeCustomButtonSteps(result: HookResult, agent: AgentRecord): HookResult {
  if (!isOverlayRoute(agent.route) || agent.engine !== 'claude') return result;
  const route = (cmd: string): string => {
    if (!LAUNCHES_CLAUDE.test(cmd)) return cmd;
    const routed = applyRoute(agent, cmd);
    const env = routeLaunchEnv(agent).filter(([key]) => !(key in (agent.launchEnv ?? {})));
    return env.length ? prependExports(routed, env) : routed;
  };
  if (result.mode === 'paste') return { ...result, text: route(result.text) };
  if (result.mode === 'pipeline') {
    return { ...result, steps: result.steps.map(s => s.type === 'shell' ? { ...s, command: route(s.command) } : s) };
  }
  return result;
}

/**
 * Execute a custom button pipeline for an agent.
 * Looks up the named button in the agent's custom_buttons JSON,
 * resolves the pipeline steps, and dispatches them.
 */
export async function executeCustomButton(
  ctx: LifecycleContext,
  name: string,
  buttonName: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);

    const proxyId = requireProxy(agent);

    // Merge custom buttons: engine config defaults + agent-level overrides
    const buttons: Record<string, unknown> = {};
    const engineConfig = ctx.db.getEngineConfig(agent.engine);
    if (engineConfig?.customButtons) {
      try { Object.assign(buttons, JSON.parse(engineConfig.customButtons)); } catch {}
    }
    if (agent.customButtons) {
      try { Object.assign(buttons, JSON.parse(agent.customButtons)); } catch {}
    }

    const steps = buttons[buttonName];
    if (!steps || !Array.isArray(steps)) {
      throw new Error(`Custom button "${buttonName}" not found for agent "${name}"`);
    }

    const templateVars: TemplateVars = {
      AGENT_NAME: name,
      AGENT_CWD: agent.cwd,
      SESSION_ID: agent.currentSessionId ?? undefined,
      capturedVars: agent.capturedVars ?? undefined,
      ...await launchTemplateVarsFor(ctx, proxyId, agent, steps),
    };
    const result = routeCustomButtonSteps(resolveHook('exit', steps as PipelineStep[], agent, { templateVars }), agent);
    await dispatchHookResult(ctx, proxyId, sessionName(agent), result, { agentName: name });

    ctx.db.logEvent(name, 'custom_button', undefined, { button: buttonName });
  });
}

/**
 * A custom button that relaunches the engine (a persona's `reload` button)
 * needs the same launch variables a spawn or resume gets, or the shell
 * expands them to nothing and the engine refuses to start. Each one is only
 * computed when the button's steps mention it, so an ordinary button does not
 * write a prompt file or call the proxy.
 */
async function launchTemplateVarsFor(
  ctx: LifecycleContext,
  proxyId: string,
  agent: AgentRecord,
  steps: unknown,
): Promise<Partial<TemplateVars>> {
  const text = JSON.stringify(steps);
  const vars: Partial<TemplateVars> = {};
  if (text.includes('PERSONA_PROMPT')) {
    const systemPrompt = buildSystemPrompt(ctx, agent.name, computePeers(ctx, agent.name), agent.persona);
    vars.PERSONA_PROMPT = systemPrompt;
    vars.PERSONA_PROMPT_FILEPATH = writeComposedPromptFile(agent.name, systemPrompt);
  }
  if (text.includes('ADD_DIR_FLAGS')) {
    vars.ADD_DIR_FLAGS = claudeAddDirFlags();
  }
  if (text.includes('MCP_CONFIG_FLAGS')) {
    const mcpAllowlist = resolveMcpAllowlist(agent.name, agent.persona);
    const mcpConfigPath = mcpAllowlist !== undefined
      ? await materialiseMcpConfigForAgent(ctx, proxyId, agent.name, agent.cwd, mcpAllowlist)
      : undefined;
    vars.MCP_CONFIG_FLAGS = mcpConfigFlagsFor(mcpConfigPath);
  }
  return vars;
}

/**
 * Execute an indicator action by parsing the agent's indicators JSON,
 * finding the named indicator and action, and dispatching the pipeline steps.
 */
export async function executeIndicatorAction(
  ctx: LifecycleContext,
  name: string,
  indicatorId: string,
  actionName: string,
): Promise<void> {
  await ctx.locks.withLock(name, async () => {
    const agent = ctx.db.getAgent(name);
    if (!agent) throw new Error(`Agent "${name}" not found`);
    if (!agent.indicators) throw new Error(`Agent "${name}" has no indicators`);

    const proxyId = requireProxy(agent);
    let defs: Array<{ id: string; regex?: string; actions?: Record<string, unknown> }>;
    try {
      defs = JSON.parse(agent.indicators) as Array<{ id: string; regex?: string; actions?: Record<string, unknown> }>;
    } catch {
      throw new Error(`Agent "${name}" has invalid indicators JSON`);
    }

    const indicator = defs.find(d => d.id === indicatorId);
    if (!indicator) throw new Error(`Indicator "${indicatorId}" not found for agent "${name}"`);
    if (!indicator.actions) throw new Error(`Indicator "${indicatorId}" has no actions`);

    // Capture pane output and run the indicator regex to get capture groups for $N interpolation
    let match: RegExpExecArray | null = null;
    if (indicator.regex) {
      try {
        const captureResult = await ctx.proxyDispatch(proxyId, {
          action: 'capture',
          sessionName: sessionName(agent),
          lines: 50,
        });
        if (captureResult.ok && typeof captureResult.data === 'string') {
          match = new RegExp(indicator.regex).exec(captureResult.data);
        }
      } catch { /* best effort */ }
    }

    // Find the action — try exact match first, then try interpolated match
    let steps = indicator.actions[actionName] as PipelineStep[] | undefined;
    if ((!steps || !Array.isArray(steps)) && match) {
      // The action key in the DB may be $1, $2, etc. — find the matching definition key
      for (const [key, val] of Object.entries(indicator.actions)) {
        const interpolatedKey = key.replace(/\$(\d+)/g, (_m, idx) => match![parseInt(idx, 10)] ?? '');
        if (interpolatedKey === actionName && Array.isArray(val)) {
          // Normalize legacy `keystroke` spelling to canonical `key`, then
          // interpolate $N in pipeline-step fields. Guards against undefined
          // fields so a malformed step doesn't throw on .replace().
          steps = normalizePipelineSteps(val as PipelineStep[]).map(step => {
            if (step.type === 'keystroke' && typeof step.key === 'string') {
              return { ...step, key: step.key.replace(/\$(\d+)/g, (_m, idx) => match![parseInt(idx, 10)] ?? '') };
            }
            if (step.type === 'shell' && typeof step.command === 'string') {
              return { ...step, command: step.command.replace(/\$(\d+)/g, (_m, idx) => match![parseInt(idx, 10)] ?? '') };
            }
            return step;
          });
          break;
        }
      }
    } else if (steps) {
      // Exact-match action — also normalize so the dispatch reads `key`.
      steps = normalizePipelineSteps(steps);
    }

    if (!steps || !Array.isArray(steps)) {
      throw new Error(`Action "${actionName}" not found on indicator "${indicatorId}" for agent "${name}"`);
    }

    const templateVars = {
      AGENT_NAME: name,
      AGENT_CWD: agent.cwd,
      SESSION_ID: agent.currentSessionId ?? undefined,
      capturedVars: agent.capturedVars ?? undefined,
    };
    const result = resolveHook('exit', steps, agent, { templateVars });
    await dispatchHookResult(ctx, proxyId, sessionName(agent), result, { agentName: name });

    ctx.db.logEvent(name, 'indicator_action', undefined, { indicator: indicatorId, action: actionName });
  });
}

/**
 * Deliver a message to an agent via proxy paste, under lock.
 * Returns null on success, or an error string on failure.
 * Single-phase lock — fast operation.
 *
 * IMPORTANT: Re-reads the agent inside the lock to prevent stale record
 * delivery (Race 3). The passed `agent` parameter is only used for the
 * agent name — all other fields are read fresh inside the lock.
 */
/**
 * Typed ahead of every message pasted into a Claude agent. Claude Code will not act on
 * instructions inside a paste unless the user's own typed words ask it to, and a long message
 * arrives as a paste with nothing typed around it. The sender check in the persona rules
 * still applies; this only says the paste is a delivered message rather than copied text.
 */
export const DELIVERY_TYPED_PREFIX =
  'Message delivered by conductor. The pasted text below is from the sender named in its from: header; handle it under your persona rules. ';

export async function deliverToAgent(
  ctx: LifecycleContext,
  agent: AgentRecord,
  text: string,
): Promise<string | null> {
  let error: string | null = null;

  await ctx.locks.withLock(agent.name, async () => {
    try {
      // Re-read agent inside lock to prevent stale record issues (Race 3)
      // The passed agent record may have a stale proxyId or tmuxSession
      const currentAgent = ctx.db.getAgent(agent.name);
      if (!currentAgent) {
        error = `Agent "${agent.name}" no longer exists`;
        return;
      }

      const proxyId = requireProxy(currentAgent);

      // Resolve engine config defaults for hook fields
      const engineConfig = ctx.db.getEngineConfig(currentAgent.engine);
      const effectiveAgent = resolveEffectiveConfig(currentAgent, engineConfig);

      // Typing into the /status screen loses the message while the queue reports it delivered.
      if (effectiveAgent.engine === 'claude'
        && !await dismissStatusScreen(ctx, proxyId, sessionName(currentAgent), 2, 500)) {
        error = 'Agent pane is stuck on the /status screen; message not delivered';
        return;
      }
      if (effectiveAgent.engine === 'claude') {
        const before = await capturePane(ctx, proxyId, sessionName(currentAgent));
        if (before !== null && isMenuOpen(before)) {
          error = 'A menu is open in the agent pane; message not delivered';
          return;
        }
      }

      const hookResult = resolveHook('submit', effectiveAgent.hookSubmit, effectiveAgent, { task: text });
      // Wrap proxyDispatch to throw on failure so dispatchHookResult propagates errors
      const throwingCtx: LifecycleContext = {
        ...ctx,
        proxyDispatch: async (pid, cmd) => {
          const result = await ctx.proxyDispatch(pid, cmd);
          if (!result.ok) throw new Error(result.error ?? 'Proxy dispatch failed');
          return result;
        },
      };
      await dispatchHookResult(throwingCtx, proxyId, sessionName(currentAgent), hookResult, {
        agentName: currentAgent.name,
        ...(effectiveAgent.engine === 'claude' ? { typedPrefix: DELIVERY_TYPED_PREFIX } : {}),
      });
      if (effectiveAgent.engine === 'claude'
        && !await confirmSubmitted(ctx, proxyId, sessionName(currentAgent))) {
        error = 'Message is still unsent in the agent input box';
      }
    } catch (err) {
      error = (err as Error).message ?? 'Unknown delivery error';
    }
  });

  return error;
}

// ── Helpers ──

/**
 * Compute peers list. Call BEFORE acquiring a lock to avoid holding
 * the lock while querying all agents.
 */
function computePeers(ctx: LifecycleContext, agentName: string): string[] {
  return ctx.db.listAgents()
    .filter((a) => a.name !== agentName && a.state !== 'void' && a.state !== 'failed')
    .map((a) => a.name);
}

/**
 * Resolve the host-side persona file path for an agent.
 * Used for launch-time COLLAB_PERSONA_FILE exports and custom hook wrappers.
 */
function resolvePersonaFilePath(name: string, persona?: string | null): string {
  const dir = getPersonasDir();
  const filename = persona ?? name;
  return toHostPath(join(dir, `${filename}.md`));
}

function buildSystemPrompt(
  ctx: LifecycleContext,
  agentName: string,
  peers: string[],
  persona?: string | null,
): string {
  // persona from DB is typically just a name (e.g. "almanac-lead"), not a path.
  // Only pass as explicit path if it looks like one; otherwise let convention resolve.
  const explicitPath = persona && (persona.includes('/') || persona.endsWith('.md')) ? persona : null;
  const personaPath = resolvePersonaPath(agentName, explicitPath);
  const personaContent = personaPath ? loadPersona(personaPath) : null;

  return composeSystemPrompt({
    agentName,
    personaContent,
    orchestratorHost: ctx.orchestratorHost,
    peers,
  });
}
