import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ago, renderOwed, renderBoard, renderNext5 } from './board-html.ts';

const item = (over = {}) => ({ ticket: 'phx-1', text: 'fix it. Who: qa.', owners: ['qa'], due: null, overdue: false, touchedDays: 3, ...over });

const board = {
  generatedAt: '2026-12-16T12:00:00Z',
  ticketsDir: '/app/tickets',
  ticketsRead: 2,
  operator: {
    owed: [item({ text: 'approve it. Who: Colm.', owners: ['operator'] })],
    decisions: [{ id: 7, agent: 'tl', topic: 't', question: 'Ship it?', ageDays: 0, blocking: true }],
    todos: [{ id: 3, agent: 'sfcc', title: 'Rotate key', ageDays: 1 }],
  },
  columns: [
    { owner: 'qa', owed: [item({ due: '2026-12-14', overdue: true })], waitingOnOperator: 0 },
    { owner: 'tl', owed: [], waitingOnOperator: 1 },
  ],
  unassigned: [item({ text: 'nobody', owners: [] })],
};

describe('board-html', () => {
  it('words ages', () => {
    assert.equal(ago(0), 'today');
    assert.equal(ago(1), '1 day ago');
    assert.equal(ago(4), '4 days ago');
    assert.equal(ago(undefined), 'today');
  });

  it('escapes ticket text', () => {
    const html = renderOwed(item({ text: '<img src=x onerror=alert(1)>', ticket: 'a"b' }));
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&lt;img'));
    assert.ok(!html.includes('a"b'));
  });

  it('marks overdue items and shows the due date', () => {
    const html = renderOwed(item({ due: '2026-12-14', overdue: true }));
    assert.match(html, /board-item overdue/);
    assert.match(html, /overdue 2026-12-14/);
    assert.match(renderOwed(item({ due: '2026-12-20' })), /due 2026-12-20/);
  });

  it('puts what waits on the operator first, open, then one section per agent', () => {
    const html = renderBoard(board);
    const order = ['data-key="operator"', 'data-key="qa"', 'data-key="tl"', 'data-key="unassigned"'].map((k) => html.indexOf(k));
    assert.ok(order.every((i) => i >= 0), 'every section rendered');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'in board order');
    assert.match(html, /data-key="operator" open/);
    assert.match(html, /data-key="qa" open/, 'an agent with overdue items starts expanded');
    assert.doesNotMatch(html, /data-key="tl" open/);
    assert.match(html, /Waiting on you <span class="board-count">3<\/span>/);
    assert.match(html, /1 waiting on you/);
    assert.match(html, /decision #7/);
    assert.match(html, /to-do #3/);
    assert.match(html, /2 ticket files read/);
  });

  it('says when the ticket files are not mounted', () => {
    const html = renderBoard({ ...board, ticketsDir: null, ticketsRead: 0 });
    assert.match(html, /not mounted/);
  });

  it('shows a loading state before the first fetch', () => {
    assert.match(renderBoard(null), /Loading/);
  });
});

describe('renderNext5', () => {
  const next5 = { items: [{ key: '#3396', text: 'Answer <the> redirect' }], updatedAt: '2026-12-16T08:00:00.000Z', by: 'tl', stale: false };

  it('renders nothing without a pick, and leaves Waiting on you open', () => {
    assert.equal(renderNext5(null), '');
    assert.match(renderBoard({ ...board, next5: null }), /data-key="operator" open/);
  });

  it('puts Next 5 first with Drop and Defer, and collapses Waiting on you', () => {
    const html = renderBoard({ ...board, next5 });
    assert.ok(html.indexOf('data-key="next5"') < html.indexOf('data-key="operator"'));
    assert.match(html, /data-action="next5-drop" data-key="#3396"/);
    assert.match(html, /data-action="next5-defer" data-key="#3396"/);
    assert.match(html, /Answer &lt;the&gt; redirect/);
    assert.doesNotMatch(html, /data-key="operator" open/);
  });

  it('flags a stale pick and says when everything was handled', () => {
    const html = renderNext5({ ...next5, items: [], stale: true });
    assert.match(html, /not updated today/);
    assert.match(html, /Nothing left/);
  });
});
