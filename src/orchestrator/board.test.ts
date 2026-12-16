import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseOwners, parseDue, owedLines, buildBoard, OPERATOR, parseNext5Line, readNext5, NEXT5_FILE } from './board.ts';

const known = new Set(['tl', 'tl-ent', 'qa', 'pwa', 'sfcc', 'brain', 'ben']);

describe('parseOwners', () => {
  it('reads a Who: field, keeping every named agent in order', () => {
    assert.deepEqual(parseOwners('qa spec PR 315 flipped to 404. Who: qa, tl prompts.', known), ['qa', 'tl']);
  });

  it('reads who = and Owner forms', () => {
    assert.deepEqual(parseOwners('Delete env var: trigger = deployed; who = pwa (Colm approves).', known), ['pwa']);
    assert.deepEqual(parseOwners('Wire activation time, owner brain', known), ['brain']);
  });

  it('maps Colm to the operator', () => {
    assert.deepEqual(parseOwners('Delete env var on all targets. Who: Colm.', known), [OPERATOR]);
    assert.deepEqual(parseOwners('Colm: close PR #65 (to-do #140). Nobody else acts.', known), [OPERATOR]);
  });

  it('reads a trailing name, including one followed by an aside', () => {
    assert.deepEqual(parseOwners('~2026-12-16: re-measure the nudges. brain.', known), ['brain']);
    assert.deepEqual(parseOwners('check billed data. brain. (Drone half is live.)', known), ['brain']);
  });

  it('does not take a hyphenated name for its prefix', () => {
    assert.deepEqual(parseOwners('readout to Colm. Who: tl-ent.', known), ['tl-ent']);
  });

  it('returns nothing when no known name is in an owner position', () => {
    assert.deepEqual(parseOwners('Open gap: shipped state needs Deck; no agent has it.', known), []);
  });
});

describe('parseDue', () => {
  it('reads a ~date anywhere and a date that opens the line', () => {
    assert.equal(parseDue('re-run the script; trigger ~2026-12-18. brain.'), '2026-12-18');
    assert.equal(parseDue('2026-12-20: measure the code map'), '2026-12-20');
  });

  it('ignores a date mentioned mid-line without ~', () => {
    assert.equal(parseDue('reverted on 2026-12-13 by sfcc. Who: tl.'), null);
  });
});

describe('owedLines', () => {
  it('takes only the Owed section, joins continuation lines and drops "none" lines', () => {
    const md = [
      '---', 'category: status', '---',
      '## Now', '- not owed',
      '## Owed', '- first item. Who: qa.', '  continued here', '- Nothing owed.', '- (none: declined)', '- second. tl.',
      '## Log', '- 2026-12-01 tl: done',
    ].join('\n');
    assert.deepEqual(owedLines(md), ['first item. Who: qa. continued here', 'second. tl.']);
  });
});

describe('buildBoard', () => {
  let dir: string;
  const now = new Date('2026-12-16T12:00:00Z');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'board-'));
    writeFileSync(join(dir, 'phx-1.md'), '## Owed\n- fix it. Who: qa.\n- approve it. Who: Colm.\n- nobody named here\n');
    writeFileSync(join(dir, 'topic-x.md'), '## Owed\n- ~2026-12-14: check. brain.\n- ~2026-12-20: later. brain.\n');
    writeFileSync(join(dir, '._phx-1.md'), 'binary junk');
    const old = new Date('2026-12-06T12:00:00Z');
    utimesSync(join(dir, 'phx-1.md'), old, old);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const decisions = [
    { id: 10, agentName: 'tl', topic: 't', question: 'old?', createdAt: '2026-12-01T00:00:00Z', blocking: false },
    { id: 11, agentName: 'tl', topic: 't', question: 'blocking?', createdAt: '2026-12-15T00:00:00Z', blocking: true },
  ];
  const todos = [{ id: 5, agentName: 'sfcc', title: 'do it', createdAt: '2026-12-10T00:00:00Z' }];

  it('groups owed items by owner, puts the operator first and unowned items apart', () => {
    const b = buildBoard({ ticketsDir: dir, agents: [...known], decisions, todos, now });
    assert.equal(b.ticketsRead, 2, 'AppleDouble files are skipped');
    assert.deepEqual(b.operator.owed.map((i) => i.text), ['approve it. Who: Colm.']);
    assert.deepEqual(b.unassigned.map((i) => i.text), ['nobody named here']);
    const qa = b.columns.find((c) => c.owner === 'qa')!;
    assert.equal(qa.owed[0]!.touchedDays, 10);
  });

  it('marks a past due date overdue and sorts it first', () => {
    const b = buildBoard({ ticketsDir: dir, agents: [...known], decisions, todos, now });
    const brain = b.columns.find((c) => c.owner === 'brain')!;
    assert.deepEqual(brain.owed.map((i) => [i.due, i.overdue]), [['2026-12-14', true], ['2026-12-20', false]]);
  });

  it('lists decisions blocking first, then oldest, and counts them on the raiser', () => {
    const b = buildBoard({ ticketsDir: dir, agents: [...known], decisions, todos, now });
    assert.deepEqual(b.operator.decisions.map((d) => d.id), [11, 10]);
    assert.equal(b.operator.decisions[1]!.ageDays, 15);
    assert.equal(b.columns.find((c) => c.owner === 'tl')!.waitingOnOperator, 2);
    assert.deepEqual(b.operator.todos.map((t) => [t.id, t.ageDays]), [[5, 6]]);
  });

  it('still returns decisions and to-dos when there is no tickets directory', () => {
    const b = buildBoard({ ticketsDir: null, agents: [...known], decisions, todos, now });
    assert.equal(b.ticketsRead, 0);
    assert.equal(b.operator.decisions.length, 2);
    const missing = buildBoard({ ticketsDir: join(dir, 'nope'), agents: [...known], decisions, todos, now });
    assert.equal(missing.ticketsRead, 0);
  });
});

describe('Next 5', () => {
  let dir: string;
  const now = new Date('2026-12-16T12:00:00Z');

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'next5-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('parses a trailing [key], else keys by the lower-cased text', () => {
    assert.deepEqual(parseNext5Line('Answer the redirect question [#3396]'), { key: '#3396', text: 'Answer the redirect question' });
    assert.deepEqual(parseNext5Line('Merge Test-Suite 326'), { key: 'merge test-suite 326', text: 'Merge Test-Suite 326' });
  });

  it('reads frontmatter and shows the first five ranked lines', () => {
    writeFileSync(join(dir, NEXT5_FILE), '---\nupdated: 2026-12-16T08:00:00Z\nby: tl\n---\nToday:\n- a [1]\n- b [2]\n- c [3]\n- d [4]\n- e [5]\n- f [6]\n');
    const n = readNext5(dir, now)!;
    assert.deepEqual(n.items.map((i) => i.key), ['1', '2', '3', '4', '5']);
    assert.equal(n.by, 'tl');
    assert.equal(n.updatedAt, '2026-12-16T08:00:00.000Z');
    assert.equal(n.stale, false);
  });

  it('back-fills hidden items from further down the list', () => {
    writeFileSync(join(dir, NEXT5_FILE), '- a [1]\n- b [2]\n- c [3]\n- d [4]\n- e [5]\n- f [6]\n');
    assert.deepEqual(readNext5(dir, now, new Set(['2']))!.items.map((i) => i.key), ['1', '3', '4', '5', '6']);
  });

  it('marks a pick older than a day and a bit as stale', () => {
    writeFileSync(join(dir, NEXT5_FILE), '---\nupdated: 2026-12-15T05:00:00Z\n---\n- a\n');
    assert.equal(readNext5(dir, now)!.stale, true);
  });

  it('is null with no file or no items, but empty once everything was hidden', () => {
    assert.equal(readNext5(dir, now), null);
    writeFileSync(join(dir, NEXT5_FILE), 'nothing listed\n');
    assert.equal(readNext5(dir, now), null);
    writeFileSync(join(dir, NEXT5_FILE), '- a [1]\n');
    assert.deepEqual(readNext5(dir, now, new Set(['1']))!.items, []);
  });

  it('is not read as a ticket file', () => {
    writeFileSync(join(dir, NEXT5_FILE), '## Owed\n- approve it. Who: Colm.\n');
    const board = buildBoard({ ticketsDir: dir, agents: [], decisions: [], todos: [], now });
    assert.equal(board.ticketsRead, 0);
    assert.equal(board.operator.owed.length, 0);
  });
});
