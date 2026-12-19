/**
 * Spots an agent stuck on API errors from its tmux pane.
 *
 * A request the provider refuses leaves the agent idle at its prompt, which looks
 * exactly like an agent with nothing to do. A refusal caused by content already in
 * the conversation repeats on every later request, because each one resends it.
 */

export type ApiErrorKind = 'content_filter' | 'other';

export interface PaneApiErrors {
  /** Status and message of the newest error, used to tell one incident from the next. */
  signature: string;
  kind: ApiErrorKind;
  /** Finished turns that ended on this error since the agent last produced real output. */
  finalCount: number;
  /** True while the CLI is still retrying a request that failed with this error. */
  retrying: boolean;
}

const FINAL_RE = /API Error:\s*(\d{3})\s+(.+)$/;
const RETRY_RE = /(\d{3})\s+(.+?)\s+·\s+retrying in \d+s\s+·\s+attempt \d+\/\d+/;
const OUTPUT_MARK = '⏺';

function signatureOf(status: string, message: string): string {
  return `${status} ${message.trim()}`.slice(0, 200);
}

function kindOf(signature: string): ApiErrorKind {
  return /content filter/i.test(signature) ? 'content_filter' : 'other';
}

/**
 * Errors after the agent's last real output. Older errors that the agent has since
 * recovered from stay on screen, so they must not count.
 */
export function findPaneApiErrors(pane: string): PaneApiErrors | null {
  const lines = pane.split('\n');
  let lastGoodOutput = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trimStart().startsWith(OUTPUT_MARK) && !FINAL_RE.test(line)) lastGoodOutput = i;
  }
  let signature: string | null = null;
  let finalCount = 0;
  let retrying = false;
  for (let i = lastGoodOutput + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const final = FINAL_RE.exec(line);
    if (final) {
      const sig = signatureOf(final[1]!, final[2]!);
      if (sig !== signature) finalCount = 0;
      signature = sig;
      finalCount++;
      retrying = false;
      continue;
    }
    const retry = RETRY_RE.exec(line);
    if (retry) {
      const sig = signatureOf(retry[1]!, retry[2]!);
      if (sig !== signature) finalCount = 0;
      signature = sig;
      retrying = true;
    }
  }
  if (signature === null) return null;
  return { signature, kind: kindOf(signature), finalCount, retrying };
}

export interface ApiErrorIncident {
  signature: string;
  kind: ApiErrorKind;
  firstSeen: number;
  handled: boolean;
}

export type ApiErrorAction = 'none' | 'alert' | 'alert_and_recycle';

export const API_ERROR_REPEAT_COUNT = 3;
export const API_ERROR_STUCK_MS = 10 * 60_000;

/**
 * Fold one pane reading into the agent's incident and say what to do. Acts once
 * per incident; an incident ends when the pane shows no current error.
 */
export function stepApiErrorIncident(
  prev: ApiErrorIncident | undefined,
  seen: PaneApiErrors | null,
  now: number,
): { next: ApiErrorIncident | undefined; action: ApiErrorAction } {
  if (!seen) return { next: undefined, action: 'none' };
  const next: ApiErrorIncident =
    prev && prev.signature === seen.signature
      ? { ...prev }
      : { signature: seen.signature, kind: seen.kind, firstSeen: now, handled: false };
  if (next.handled) return { next, action: 'none' };
  // A content-filter refusal never clears by itself, so the first finished turn
  // that ends on one is enough.
  // While its retries are still running, wait for the turn to end rather than
  // recycling mid-request.
  if (next.kind === 'content_filter') {
    if (seen.finalCount < 1) return { next, action: 'none' };
    next.handled = true;
    return { next, action: 'alert_and_recycle' };
  }
  if (seen.finalCount >= API_ERROR_REPEAT_COUNT || now - next.firstSeen >= API_ERROR_STUCK_MS) {
    next.handled = true;
    return { next, action: 'alert' };
  }
  return { next, action: 'none' };
}
