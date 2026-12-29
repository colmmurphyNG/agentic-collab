/**
 * `owed <agent>`: the "## Owed" lines an agent has to act on, for its first turn after a recycle.
 *
 * A short list prints whole. A long one prints only what can be acted on now, and names the
 * tickets whose items wait for an event, with counts, so nothing is dropped silently.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { owedLines, parseDue } from '../orchestrator/board.ts';

/** Lists up to this size print whole. */
export const FULL_LIST_MAX_CHARS = 6000;
/** Longest line in a shortened list; the ticket file has the rest. */
export const LINE_MAX_CHARS = 220;
/** How far into a line a waiting word still describes the item itself. */
const WAIT_SCAN_CHARS = 120;

const WAITING = /\b(when|after|on|if|once|until|before|waiting|held|hold|parked|blocked)\b/i;
const TRIGGER = /\btrigger\b/i;
const NEXT_SESSION = /\b(fresh|next|new) session\b|\bafter (the |a )?(recycle|restart)\b/i;

export interface OwnedLine {
  file: string;
  text: string;
}

/** The name ends the line ("... tl.") or follows "Owner:" / "Who:"; a mere mention is not ownership. */
export function ownsLine(line: string, agent: string): boolean {
  const name = agent.replace(/[^A-Za-z0-9-]/g, '');
  if (!name) return false;
  return new RegExp(`(^|[^A-Za-z0-9-])${name}[.)]*\\s*$`).test(line)
    || new RegExp(`(owner|who):?\\s+${name}([^A-Za-z0-9-]|$)`, 'i').test(line);
}

export function readOwned(ticketsDir: string, agent: string): OwnedLine[] {
  const files = readdirSync(ticketsDir).filter((f) => f.endsWith('.md') && !/^[._]/.test(f)).sort();
  return files.flatMap((file) => owedLines(readFileSync(join(ticketsDir, file), 'utf8'))
    .filter((text) => ownsLine(text, agent))
    .map((text) => ({ file, text })));
}

/** Due today or earlier, meant for this session, or not tied to a later event. */
export function isActionable(text: string, today: string): boolean {
  if (NEXT_SESSION.test(text)) return true;
  const due = parseDue(text);
  if (due) return due <= today;
  return !TRIGGER.test(text) && !WAITING.test(text.slice(0, WAIT_SCAN_CHARS));
}

export function formatOwed(lines: OwnedLine[], agent: string, today: string, all = false): string {
  if (lines.length === 0) return `No owed lines name ${agent}.`;
  const full = lines.map((l) => `${l.file}: - ${l.text}`);
  if (all || full.join('\n').length <= FULL_LIST_MAX_CHARS) return full.join('\n');

  const now = lines.filter((l) => isActionable(l.text, today));
  const waiting = new Map<string, number>();
  for (const l of lines) {
    if (!now.includes(l)) waiting.set(l.file, (waiting.get(l.file) ?? 0) + 1);
  }
  const waitingCount = lines.length - now.length;
  const cut = (s: string): string => (s.length > LINE_MAX_CHARS ? `${s.slice(0, LINE_MAX_CHARS).trimEnd()} …` : s);
  return [
    `${lines.length} owed lines name ${agent}. ${now.length} look actionable now (cut at ${LINE_MAX_CHARS} characters, the ticket file has the rest):`,
    ...now.map((l) => cut(`${l.file}: - ${l.text}`)),
    '',
    `${waitingCount} wait for an event or a later date. Open one of these tickets when its event happens, or run \`owed ${agent} --all\`:`,
    [...waiting].map(([file, n]) => `${file.replace(/\.md$/, '')} (${n})`).join(', '),
  ].join('\n');
}
