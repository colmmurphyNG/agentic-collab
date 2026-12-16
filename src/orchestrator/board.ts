/**
 * Board: a read-only view over the ticket state files (scratch/tickets/*.md) plus open
 * decisions and to-dos, grouped by who has to act. Nothing here writes; agents keep
 * writing their ticket files exactly as before.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const OPERATOR = 'operator';

export interface OwedItem {
  ticket: string;
  text: string;
  owners: string[];
  due: string | null;
  overdue: boolean;
  /** Whole days since the ticket file was last written. */
  touchedDays: number;
}

export interface BoardDecision {
  id: number;
  agent: string;
  topic: string;
  question: string;
  ageDays: number;
  blocking: boolean;
}

export interface BoardTodo {
  id: number;
  agent: string;
  title: string;
  ageDays: number;
}

export interface BoardColumn {
  owner: string;
  owed: OwedItem[];
  /** Open decisions this agent raised, i.e. it is waiting on the operator. */
  waitingOnOperator: number;
}

/** The lead's daily pick of what most needs the operator, from `_next5.md` in the tickets dir. */
export interface Next5Item {
  /** The trailing `[key]` on the line (e.g. `#3396`, `phx-4424`), else the lower-cased text. */
  key: string;
  text: string;
}

export interface Next5 {
  /** At most NEXT5_MAX, after hiding dropped and deferred items; later lines in the file fill the gaps. */
  items: Next5Item[];
  /** From the file's `updated:` frontmatter, else its modified time. */
  updatedAt: string;
  by: string | null;
  /** Older than NEXT5_STALE_HOURS, so it may no longer be today's pick. */
  stale: boolean;
}

export interface Board {
  generatedAt: string;
  next5: Next5 | null;
  ticketsDir: string | null;
  ticketsRead: number;
  operator: { owed: OwedItem[]; decisions: BoardDecision[]; todos: BoardTodo[] };
  columns: BoardColumn[];
  unassigned: OwedItem[];
}

const DAY_MS = 86_400_000;
export const NEXT5_FILE = '_next5.md';
export const NEXT5_MAX = 5;
/** How many ranked lines are read from the file, so drops and defers can be back-filled. */
export const NEXT5_POOL = 10;
export const NEXT5_STALE_HOURS = 30;
export const NEXT5_DEFER_MS = 24 * 3_600_000;
/** Told about a Drop when the file's `by:` names no known agent. */
export const NEXT5_DEFAULT_LEAD = 'tl';
const OPERATOR_ALIASES = new Set(['colm', 'operator', 'you']);
const EMPTY_LINE = /^-?\s*\(?\s*(none|nothing owed|nothing)\b/i;

function normaliseName(raw: string, known: Set<string>): string | null {
  const name = raw.trim().replace(/^@/, '').replace(/[^A-Za-z0-9-]+$/, '').toLowerCase();
  if (OPERATOR_ALIASES.has(name)) return OPERATOR;
  return known.has(name) ? name : null;
}

/** Who must act on one owed line. Order: an explicit "Who:"/"Owner:" field, a leading "Name:", a trailing name. */
export function parseOwners(line: string, known: Set<string>): string[] {
  const field = line.match(/\b(?:who|owner)\s*[:=]\s*([^.;]+)/i);
  if (field) {
    const owners: string[] = [];
    for (const part of field[1]!.split(/,|\band\b|\+|\//)) {
      const first = part.trim().split(/\s+/)[0] ?? '';
      const name = normaliseName(first, known);
      if (name && !owners.includes(name)) owners.push(name);
    }
    if (owners.length) return owners;
  }
  const leading = line.match(/^-?\s*([A-Za-z][\w-]*)\s*:/);
  if (leading) {
    const name = normaliseName(leading[1]!, known);
    if (name) return [name];
  }
  // A trailing aside does not hide the name before it: "... brain. (Drone half is live.)"
  const tail = line.replace(/\s*\([^()]*\)[.\s]*$/, '');
  const trailing = tail.match(/(?:^|[\s:(])([A-Za-z][\w-]*)[.)]*\s*$/);
  if (trailing) {
    const name = normaliseName(trailing[1]!, known);
    if (name) return [name];
  }
  return [];
}

/** A due date written as "~2026-12-16" anywhere, or a date that opens the line. */
export function parseDue(line: string): string | null {
  const m = line.match(/~(\d{4}-\d{2}-\d{2})/) ?? line.match(/^-?\s*(\d{4}-\d{2}-\d{2})\b/);
  return m ? m[1]! : null;
}

/** The lines of the "## Owed" section, with indented or unbulleted continuations joined to their item. */
export function owedLines(markdown: string): string[] {
  const items: string[] = [];
  let inOwed = false;
  for (const raw of markdown.split('\n')) {
    if (/^## /.test(raw)) { inOwed = raw.trim() === '## Owed'; continue; }
    if (!inOwed || !raw.trim()) continue;
    const line = raw.trim();
    if (line.startsWith('- ') || items.length === 0) items.push(line.replace(/^-\s+/, ''));
    else items[items.length - 1] += ' ' + line;
  }
  return items.filter((l) => !EMPTY_LINE.test(l));
}

export function readOwed(ticketsDir: string, known: Set<string>, now: Date): { items: OwedItem[]; read: number } {
  let files: string[];
  try {
    files = readdirSync(ticketsDir).filter((f) => f.endsWith('.md') && !f.startsWith('.') && !f.startsWith('_'));
  } catch {
    return { items: [], read: 0 };
  }
  const today = now.toISOString().slice(0, 10);
  const items: OwedItem[] = [];
  let read = 0;
  for (const file of files) {
    const path = join(ticketsDir, file);
    let text: string;
    let mtime: number;
    try {
      text = readFileSync(path, 'utf8');
      mtime = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    read++;
    const ticket = file.replace(/\.md$/, '');
    const touchedDays = Math.max(0, Math.floor((now.getTime() - mtime) / DAY_MS));
    for (const line of owedLines(text)) {
      const due = parseDue(line);
      items.push({ ticket, text: line, owners: parseOwners(line, known), due, overdue: !!due && due < today, touchedDays });
    }
  }
  return { items, read };
}

export function parseNext5Line(raw: string): Next5Item {
  const m = /^(.*?)\s*\[([^\[\]]+)\]\s*$/.exec(raw);
  const text = (m ? m[1]! : raw).trim();
  return { key: (m ? m[2]! : text).trim().toLowerCase().slice(0, 120), text };
}

/**
 * Reads the Next 5 file: optional frontmatter (`updated:`, `by:`), then ranked `- ` lines. Shows the
 * first NEXT5_MAX whose key is not in `hidden`. Returns null when the file is missing or lists nothing,
 * so the Board falls back to the full list.
 */
export function readNext5(ticketsDir: string, now: Date, hidden: Set<string> = new Set()): Next5 | null {
  const path = join(ticketsDir, NEXT5_FILE);
  let text: string;
  let mtime: number;
  try {
    text = readFileSync(path, 'utf8');
    mtime = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  let body = text;
  let updated: string | null = null;
  let by: string | null = null;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1]!.split('\n')) {
      const m = /^(\w+):\s*(.+?)\s*$/.exec(line);
      if (m?.[1] === 'updated' && !Number.isNaN(Date.parse(m[2]!))) updated = new Date(Date.parse(m[2]!)).toISOString();
      if (m?.[1] === 'by') by = m[2]!;
    }
  }
  const items = body.split('\n')
    .filter((l) => /^\s*[-*]\s+\S/.test(l))
    .slice(0, NEXT5_POOL)
    .map((l) => parseNext5Line(l.replace(/^\s*[-*]\s+/, '')))
    .filter((i) => i.text && !hidden.has(i.key))
    .slice(0, NEXT5_MAX);
  if (items.length === 0 && hidden.size === 0) return null;
  const updatedAt = updated ?? new Date(mtime).toISOString();
  return { items, updatedAt, by, stale: now.getTime() - Date.parse(updatedAt) > NEXT5_STALE_HOURS * 3_600_000 };
}

function ageDays(iso: string, now: Date): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : Math.max(0, Math.floor((now.getTime() - t) / DAY_MS));
}

/** Overdue first, then oldest file first. */
function byUrgency(a: OwedItem, b: OwedItem): number {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  return b.touchedDays - a.touchedDays;
}

export function buildBoard(input: {
  ticketsDir: string | null;
  agents: string[];
  decisions: Array<{ id: number; agentName: string; topic: string; question: string; createdAt: string; blocking: boolean }>;
  todos: Array<{ id: number; agentName: string; title: string; createdAt: string }>;
  /** Next 5 keys the operator dropped or deferred. */
  hiddenNext5?: Set<string>;
  now?: Date;
}): Board {
  const now = input.now ?? new Date();
  const known = new Set(input.agents.map((a) => a.toLowerCase()));
  const { items, read } = input.ticketsDir ? readOwed(input.ticketsDir, known, now) : { items: [], read: 0 };

  const operatorOwed: OwedItem[] = [];
  const unassigned: OwedItem[] = [];
  const perAgent = new Map<string, OwedItem[]>();
  for (const item of items) {
    if (item.owners.length === 0) { unassigned.push(item); continue; }
    for (const owner of item.owners) {
      if (owner === OPERATOR) operatorOwed.push(item);
      else perAgent.set(owner, [...(perAgent.get(owner) ?? []), item]);
    }
  }

  const raised = new Map<string, number>();
  for (const d of input.decisions) raised.set(d.agentName, (raised.get(d.agentName) ?? 0) + 1);

  const owners = new Set([...perAgent.keys(), ...raised.keys()]);
  const columns: BoardColumn[] = [...owners]
    .map((owner) => ({ owner, owed: (perAgent.get(owner) ?? []).sort(byUrgency), waitingOnOperator: raised.get(owner) ?? 0 }))
    .sort((a, b) => b.owed.length - a.owed.length || a.owner.localeCompare(b.owner));

  return {
    generatedAt: now.toISOString(),
    next5: input.ticketsDir ? readNext5(input.ticketsDir, now, input.hiddenNext5) : null,
    ticketsDir: input.ticketsDir,
    ticketsRead: read,
    operator: {
      owed: operatorOwed.sort(byUrgency),
      decisions: input.decisions
        .map((d) => ({ id: d.id, agent: d.agentName, topic: d.topic, question: d.question, ageDays: ageDays(d.createdAt, now), blocking: d.blocking }))
        .sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.ageDays - a.ageDays),
      todos: input.todos
        .map((t) => ({ id: t.id, agent: t.agentName, title: t.title, ageDays: ageDays(t.createdAt, now) }))
        .sort((a, b) => b.ageDays - a.ageDays),
    },
    columns,
    unassigned: unassigned.sort(byUrgency),
  };
}
