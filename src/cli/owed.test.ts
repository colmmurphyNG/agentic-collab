import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FULL_LIST_MAX_CHARS, LINE_MAX_CHARS, formatOwed, isActionable, ownsLine, readOwned } from './owed.ts';

const TODAY = '2026-12-29';
const BIN = join(import.meta.dirname, '../../bin/owed');

function ticketsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'owed-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

describe('ownsLine', () => {
  it('accepts a trailing name and Who:/Owner:, not a mention or a longer name', () => {
    assert.equal(ownsLine('Re-run the scan. tl.', 'tl'), true);
    assert.equal(ownsLine('Owner: tl (after merge) relay the result', 'tl'), true);
    assert.equal(ownsLine('Check the page. Who: qa, then tl.', 'tl'), true);
    assert.equal(ownsLine('tl-ent re-measures its sweep. tl-ent.', 'tl'), false);
    assert.equal(ownsLine('qa writes the spec once tl briefs it. qa.', 'tl'), false);
  });
});

describe('isActionable', () => {
  it('uses the due date when there is one', () => {
    assert.equal(isActionable('~2026-12-29: count the blocks. Who: tl.', TODAY), true);
    assert.equal(isActionable('2026-12-20: re-check after the sale. Who: tl.', TODAY), true);
    assert.equal(isActionable('2027-01-05: compare the cost. Who: tl.', TODAY), false);
  });

  it('holds back items that wait for an event', () => {
    assert.equal(isActionable('When PR 795 is pushed: re-review. Who: tl.', TODAY), false);
    assert.equal(isActionable('Close the ticket. Trigger: the operator answers. Who: tl.', TODAY), false);
    assert.equal(isActionable('Ask whether to file a ticket. Who: tl.', TODAY), true);
  });

  it('always keeps work left for the next session', () => {
    assert.equal(isActionable('When you are back, fresh session: send the brief. Who: tl.', TODAY), true);
    assert.equal(isActionable('After recycle: finish the review. Who: tl.', TODAY), true);
  });
});

describe('formatOwed', () => {
  it('prints a short list whole, waiting items included', () => {
    const lines = [{ file: 'phx-1.md', text: 'When merged: tell the operator. Who: tl.' }];
    assert.equal(formatOwed(lines, 'tl', TODAY), 'phx-1.md: - When merged: tell the operator. Who: tl.');
  });

  it('shortens a long list without losing count of any item', () => {
    const waiting = Array.from({ length: 80 }, (_, i) => ({ file: `phx-${i % 40}.md`, text: `When PR ${i} merges: ${'x'.repeat(80)}. Who: tl.` }));
    const lines = [...waiting, { file: 'phx-now.md', text: `Ask about it ${'y'.repeat(400)}. Who: tl.` }];
    const out = formatOwed(lines, 'tl', TODAY);
    assert.ok(out.length < FULL_LIST_MAX_CHARS);
    assert.match(out, /81 owed lines name tl\. 1 look actionable now/);
    assert.match(out, /80 wait for an event/);
    const counted = [...out.matchAll(/phx-\d+ \((\d+)\)/g)].reduce((n, m) => n + Number(m[1]), 0);
    assert.equal(counted, 80);
    const shown = out.split('\n').find((l) => l.startsWith('phx-now.md'))!;
    assert.ok(shown.length <= LINE_MAX_CHARS + 2);
    assert.equal(formatOwed(lines, 'tl', TODAY, true).split('\n').length, 81);
  });

  it('says so when nothing is owed', () => {
    assert.equal(formatOwed([], 'tl', TODAY), 'No owed lines name tl.');
  });
});

describe('readOwned and the owed command', () => {
  const dir = ticketsDir({
    'phx-1.md': '## Now\nOwner tl. waiting.\n\n## Owed\n- Propose the fix.\n  Who: tl.\n- qa writes the spec. qa.\n\n## Log\n2026-12-11 tl: opened. tl.\n',
    '_next5.md': '## Owed\n- skip me. tl.\n',
  });

  it('reads only the Owed section and joins continuation lines', () => {
    assert.deepEqual(readOwned(dir, 'tl'), [{ file: 'phx-1.md', text: 'Propose the fix. Who: tl.' }]);
  });

  it('runs from the command line', () => {
    const out = execFileSync(BIN, ['tl'], { encoding: 'utf-8', env: { ...process.env, TICKETS_DIR: dir } });
    assert.equal(out, 'phx-1.md: - Propose the fix. Who: tl.\n');
  });

  it('fails loudly when the ticket folder is missing', () => {
    assert.throws(() => execFileSync(BIN, ['tl'], { stdio: 'pipe', env: { ...process.env, TICKETS_DIR: join(dir, 'nope') } }), /cannot read/);
  });
});
