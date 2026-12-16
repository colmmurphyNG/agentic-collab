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

export interface Board {
  generatedAt: string;
  ticketsDir: string | null;
  ticketsRead: number;
  operator: { owed: OwedItem[]; decisions: BoardDecision[]; todos: BoardTodo[] };
  columns: BoardColumn[];
  unassigned: OwedItem[];
}

const DAY_MS = 86_400_000;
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
    files = readdirSync(ticketsDir).filter((f) => f.endsWith('.md') && !f.startsWith('.'));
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
