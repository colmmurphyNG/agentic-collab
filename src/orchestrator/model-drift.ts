/**
 * Notices when the model answering an agent changes.
 *
 * Every transcript entry records the model that answered it, and calls routed
 * through OpenRouter also record the provider that served it. Nothing read
 * those, so a routed model moving to a new build went unnoticed for two days.
 * This reads each agent's current transcript incrementally and reports a
 * change of model. Provider changes are not reported: a routed agent moves
 * between providers several times a session as a matter of course.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { locateSessionTranscript } from './session-transcript.ts';

export type ModelCall = { model: string; provider: string | null; ts: string };

export type DriftState = { model: string; provider: string | null; lastAlertAt: number | null };

export type ModelChange = {
  from: string;
  to: string;
  provider: string | null;
  at: string;
  /** False when a change lands inside the quiet period after the last alert. */
  alert: boolean;
};

/** After one alert, further changes for that agent are recorded but not announced for this long. */
export const MODEL_DRIFT_QUIET_MS = 6 * 60 * 60 * 1000;

/** A first read of a bigger file starts this far from its end; older history cannot change the answer. */
const FIRST_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Pull one entry per API response from transcript lines. A response is written
 * as several consecutive lines (one per content block) with the same message id.
 * Synthetic entries (`<synthetic>`, written for local errors) and sidechain
 * entries are not model calls.
 */
export function parseModelCalls(text: string, lastId: string | null = null): { calls: ModelCall[]; lastId: string | null } {
  const calls: ModelCall[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"assistant"')) continue;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev['type'] !== 'assistant' || ev['isSidechain'] === true) continue;
    const msg = ev['message'] as Record<string, unknown> | undefined;
    const model = msg?.['model'];
    if (typeof model !== 'string' || !model || model.startsWith('<')) continue;
    const id = typeof msg?.['id'] === 'string' ? (msg['id'] as string) : null;
    if (id !== null && id === lastId) continue;
    lastId = id;
    const provider = typeof msg?.['provider'] === 'string' ? (msg['provider'] as string) : null;
    calls.push({ model, provider, ts: typeof ev['timestamp'] === 'string' ? (ev['timestamp'] as string) : '' });
  }
  return { calls, lastId };
}

/**
 * Advance one agent's state over new calls. With no prior state the first call
 * becomes the baseline silently. The first change after the quiet period alerts;
 * later ones inside it are returned with `alert: false`.
 */
export function stepModelDrift(
  state: DriftState | undefined,
  calls: ModelCall[],
  now: number,
  quietMs: number = MODEL_DRIFT_QUIET_MS,
): { state: DriftState | undefined; changes: ModelChange[] } {
  const changes: ModelChange[] = [];
  let s = state ? { ...state } : undefined;
  for (const c of calls) {
    if (!s) {
      s = { model: c.model, provider: c.provider, lastAlertAt: null };
      continue;
    }
    if (c.model !== s.model) {
      const alert = s.lastAlertAt === null || now - s.lastAlertAt >= quietMs;
      if (alert) s.lastAlertAt = now;
      changes.push({ from: s.model, to: c.model, provider: c.provider, at: c.ts, alert });
      s.model = c.model;
    }
    s.provider = c.provider;
  }
  return { state: s, changes };
}

type Cursor = { sessionId: string; path: string; offset: number; lastId: string | null };

/** Reads only what each agent's current transcript gained since the last call. */
export class TranscriptTail {
  private readonly cursors = new Map<string, Cursor>();
  private readonly projectsDir: string | undefined;

  constructor(projectsDir: string | undefined) {
    this.projectsDir = projectsDir;
  }

  /** New model calls for this agent's session, or null when the transcript cannot be found or read. */
  read(agentName: string, sessionId: string): ModelCall[] | null {
    let cur = this.cursors.get(agentName);
    if (!cur || cur.sessionId !== sessionId) {
      const path = locateSessionTranscript(sessionId, this.projectsDir);
      if (!path) return null;
      cur = { sessionId, path, offset: -1, lastId: null };
      this.cursors.set(agentName, cur);
    }
    let size: number;
    try { size = statSync(cur.path).size; } catch { return null; }
    let skipPartialLine = false;
    if (cur.offset < 0) {
      cur.offset = Math.max(0, size - FIRST_READ_MAX_BYTES);
      skipPartialLine = cur.offset > 0;
    }
    if (size < cur.offset) cur.offset = 0; // rewritten
    if (size === cur.offset) return [];

    const buf = Buffer.alloc(size - cur.offset);
    let fd: number;
    try { fd = openSync(cur.path, 'r'); } catch { return null; }
    try {
      readSync(fd, buf, 0, buf.length, cur.offset);
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
    // Only complete lines; a line still being written is read next time.
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return [];
    let start = 0;
    if (skipPartialLine) start = buf.indexOf(0x0a) + 1;
    cur.offset += end + 1;
    const { calls, lastId } = parseModelCalls(buf.subarray(start, end).toString('utf-8'), cur.lastId);
    cur.lastId = lastId;
    return calls;
  }

  forget(agentName: string): void {
    this.cursors.delete(agentName);
  }
}
