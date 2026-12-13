/**
 * Seat / Gateway / OpenRouter routing for claude agents.
 *
 * An agent whose `route` is not 'seat' launches through that route's endpoint
 * (the LLM gateway, or OpenRouter direct) instead of the operator's seat. The persona's launch command stays written for the
 * seat; on spawn/resume/reload the command is rewritten:
 *
 *   - `--settings <file>` points at a per-agent file that is the seat settings
 *     file with the gateway overlay merged on top (base URL, model mapping,
 *     apiKeyHelper). Plugins and anything else in the seat file carry over.
 *   - `--model <id>` becomes the family alias (opus / sonnet / haiku), which
 *     Claude Code resolves through the overlay's ANTHROPIC_DEFAULT_*_MODEL env,
 *     so the gateway's model ids live in config rather than here.
 *
 * Each route's overlay is `<config-dir>/<route>-settings.json`. Without it the
 * route cannot be selected, and an agent already set to it launches on the seat.
 * The session id is untouched, so the conversation carries across a switch.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellQuote } from '../shared/utils.ts';

/** Routes that launch through an overlay settings file; 'seat' is the absence of one. */
export const OVERLAY_ROUTES = ['gateway', 'openrouter'] as const;
export type OverlayRoute = typeof OVERLAY_ROUTES[number];
export type AgentRoute = 'seat' | OverlayRoute;

export function isOverlayRoute(value: unknown): value is OverlayRoute {
  return (OVERLAY_ROUTES as readonly unknown[]).includes(value);
}

export function isAgentRoute(value: unknown): value is AgentRoute {
  return value === 'seat' || isOverlayRoute(value);
}

/** Config dir as the orchestrator sees it (the container side of the bind mount). */
function containerConfigDir(): string {
  return process.env['AGENTIC_COLLAB_CONFIG_DIR']
    ?? join(process.env['HOME'] ?? '/tmp', '.config', 'agentic-collab');
}

/** Config dir as the host shell sees it. Equal to the container dir when not in Docker. */
export function hostConfigDir(): string {
  const containerDir = containerConfigDir();
  const hostHome = process.env['HOST_HOME'];
  if (hostHome && containerDir.startsWith('/config/agentic-collab')) {
    return join(hostHome, '.config', 'agentic-collab') + containerDir.slice('/config/agentic-collab'.length);
  }
  return containerDir;
}

/** Map a host path under the config dir to the path the orchestrator can read. */
function toContainerConfigPath(hostPath: string): string | null {
  const hostDir = hostConfigDir();
  if (hostPath === hostDir || hostPath.startsWith(hostDir + '/')) {
    return containerConfigDir() + hostPath.slice(hostDir.length);
  }
  return null;
}

export function routeOverlayPath(route: OverlayRoute): string {
  return join(containerConfigDir(), `${route}-settings.json`);
}

export function routeConfigured(route: OverlayRoute): boolean {
  return existsSync(routeOverlayPath(route));
}

/**
 * Models an operator may pick per agent on a route: the overlay's `models` list.
 * Conductor reads it; it is stripped before the overlay reaches Claude Code.
 */
type RouteModelEntry = { id: string; window?: number };

/** A `models` entry is a model id, or { id, window } where window is its context size in tokens. */
function routeModelEntries(route: OverlayRoute): RouteModelEntry[] {
  const models = readJsonObject(routeOverlayPath(route))?.['models'];
  if (!Array.isArray(models)) return [];
  const out: RouteModelEntry[] = [];
  for (const m of models) {
    if (typeof m === 'string' && m.length > 0) out.push({ id: m });
    else if (m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' && (m as { id: string }).id.length > 0) {
      const w = (m as { window?: unknown }).window;
      out.push({ id: (m as { id: string }).id, ...(Number.isInteger(w) && (w as number) > 0 ? { window: w as number } : {}) });
    }
  }
  return out;
}

export function routeModels(route: OverlayRoute): string[] {
  return routeModelEntries(route).map(m => m.id);
}

/**
 * Env for an agent on an overlay route with a listed model. Claude Code assumes a 1M window
 * for model ids it does not recognise, so the listed window is passed as the compact window.
 */
export function routeLaunchEnv(agent: { route: string | null; routeModel?: string | null }): Array<[string, string]> {
  if (!isOverlayRoute(agent.route) || !agent.routeModel) return [];
  const entry = routeModelEntries(agent.route).find(m => m.id === agent.routeModel);
  return entry?.window ? [['CLAUDE_CODE_AUTO_COMPACT_WINDOW', String(entry.window)]] : [];
}

export function gatewayOverlayPath(): string {
  return routeOverlayPath('gateway');
}

export function gatewayConfigured(): boolean {
  return routeConfigured('gateway');
}

type Settings = Record<string, unknown> & { env?: Record<string, string> };

function readJsonObject(path: string): Settings | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Settings : null;
  } catch {
    return null;
  }
}

const SETTINGS_FLAG = /--settings\s+('[^']*'|"[^"]*"|\S+)/;
const MODEL_FLAG = /--model\s+('[^']*'|"[^"]*"|\S+)/;

function unquote(token: string): string {
  if ((token.startsWith("'") && token.endsWith("'")) || (token.startsWith('"') && token.endsWith('"'))) {
    return token.slice(1, -1);
  }
  return token;
}

/** The `--settings` value in a launch command, unquoted, or null if there is none. */
export function seatSettingsPath(cmd: string): string | null {
  const m = SETTINGS_FLAG.exec(cmd);
  return m ? unquote(m[1]!) : null;
}

/** Family alias for a model id, or null when the id names no known family. */
export function modelFamily(model: string): 'opus' | 'sonnet' | 'haiku' | null {
  const lower = model.toLowerCase();
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku')) return 'haiku';
  return null;
}

/**
 * Rewrite a seat launch command for the gateway. Pure: no filesystem access.
 * Returns the command unchanged when it does not launch claude. With a model,
 * `--model` is set to that id instead of the family alias.
 */
export function rewriteForGateway(cmd: string, gatewaySettingsPath: string, model?: string | null): string {
  if (!/(^|[\s;&|])claude(\s|$)/.test(cmd)) return cmd;
  const settingsArg = `--settings ${shellQuote(gatewaySettingsPath)}`;
  let out = SETTINGS_FLAG.test(cmd)
    ? cmd.replace(SETTINGS_FLAG, () => settingsArg)
    : cmd.replace(/(^|[\s;&|])claude(?=\s|$)/, (m) => `${m} ${settingsArg}`);
  if (model) {
    const modelArg = `--model ${shellQuote(model)}`;
    return MODEL_FLAG.test(out)
      ? out.replace(MODEL_FLAG, () => modelArg)
      : out.replace(/(^|[\s;&|])claude(?=\s|$)/, (m) => `${m} ${modelArg}`);
  }
  out = out.replace(MODEL_FLAG, (whole, token: string) => {
    const family = modelFamily(unquote(token));
    return family ? `--model ${family}` : whole;
  });
  return out;
}

/**
 * Env the overlay sets for one agent only: `agentEnv: { "<agent>": { KEY: "value" } }`.
 * Applied after the shared env, so one agent can differ (e.g. its subagent model).
 * Conductor reads it; it is stripped before the overlay reaches Claude Code.
 * Non-string values are dropped, since settings env takes strings only.
 */
function agentEnvFor(overlay: Settings, agentName: string): Record<string, string> {
  const all = overlay['agentEnv'];
  if (!all || typeof all !== 'object' || Array.isArray(all)) return {};
  const mine = (all as Record<string, unknown>)[agentName];
  if (!mine || typeof mine !== 'object' || Array.isArray(mine)) return {};
  return Object.fromEntries(Object.entries(mine).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/**
 * Write the agent's merged settings file for a route and return its host path, or
 * null when no overlay is configured. The seat file is read only if it lives
 * under the config dir (the only host directory the orchestrator can see).
 */
export function materialiseGatewaySettings(agentName: string, cmd: string, route: OverlayRoute = 'gateway'): string | null {
  const overlay = readJsonObject(routeOverlayPath(route));
  if (!overlay) return null;

  const seatHostPath = seatSettingsPath(cmd);
  const seatReadable = seatHostPath ? toContainerConfigPath(seatHostPath) : null;
  const seat = seatReadable ? readJsonObject(seatReadable) ?? {} : {};

  const { models: _models, agentEnv: _agentEnv, ...overlaySettings } = overlay;
  const env = { ...(seat.env ?? {}), ...(overlay.env ?? {}), ...agentEnvFor(overlay, agentName) };
  const merged: Settings = { ...seat, ...overlaySettings, env };

  const dirName = `${route}-settings`;
  const dir = join(containerConfigDir(), dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentName}.json`), JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  return join(hostConfigDir(), dirName, `${agentName}.json`);
}

/** Apply the agent's route to a launch command. Seat, non-claude and unconfigured are pass-through. */
export function applyRoute(agent: { name: string; engine: string; route: string | null; routeModel?: string | null }, cmd: string): string {
  if (!isOverlayRoute(agent.route) || agent.engine !== 'claude') return cmd;
  const settingsPath = materialiseGatewaySettings(agent.name, cmd, agent.route);
  if (!settingsPath) {
    console.warn(`[gateway-route] ${agent.name}: route is ${agent.route} but ${routeOverlayPath(agent.route)} is missing or invalid; launching on the seat`);
    return cmd;
  }
  return rewriteForGateway(cmd, settingsPath, agent.routeModel);
}
