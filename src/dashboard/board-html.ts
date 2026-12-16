/**
 * Rendering for the Board panel: what waits on the operator, then who owes what per agent,
 * from GET /api/board. No DOM or dashboard imports, so it is unit-testable under node.
 */

import { escAttr } from './update-html.ts';

/** "today", "1 day ago", "3 days ago". */
export function ago(n) {
  const d = Number(n) || 0;
  return d === 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`;
}

export function renderOwed(item) {
  const due = item.due
    ? `<span class="board-due${item.overdue ? ' overdue' : ''}" title="due date written in the ticket file">${item.overdue ? 'overdue ' : 'due '}${escAttr(item.due)}</span>`
    : '';
  return `<div class="board-item${item.overdue ? ' overdue' : ''}">
    <div class="board-meta">
      <span class="board-ticket">${escAttr(item.ticket)}</span>
      ${due}
      <span class="board-age" title="since the ticket file was last written">touched ${escAttr(ago(item.touchedDays))}</span>
    </div>
    <div class="board-text">${escAttr(item.text)}</div>
  </div>`;
}

function renderDecision(d) {
  return `<div class="board-item${d.blocking ? ' blocking' : ''}">
    <div class="board-meta">
      <span class="board-ticket">decision #${Number(d.id) || 0}</span>
      <span class="board-agent">${escAttr(d.agent)}</span>
      ${d.blocking ? '<span class="board-due overdue">blocking</span>' : ''}
      <span class="board-age">raised ${escAttr(ago(d.ageDays))}</span>
    </div>
    <div class="board-text">${escAttr(d.question)}</div>
  </div>`;
}

function renderTodo(t) {
  return `<div class="board-item">
    <div class="board-meta">
      <span class="board-ticket">to-do #${Number(t.id) || 0}</span>
      <span class="board-agent">${escAttr(t.agent)}</span>
      <span class="board-age">opened ${escAttr(ago(t.ageDays))}</span>
    </div>
    <div class="board-text">${escAttr(t.title)}</div>
  </div>`;
}

function renderNext5Item(item, i) {
  const key = escAttr(item.key);
  return `<div class="board-item next5-item">
    <div class="board-text"><span class="board-ticket">${i + 1}.</span> ${escAttr(item.text)}</div>
    <div class="board-meta">
      <span class="board-agent">${key}</span>
      <span class="board-actions">
        <button class="board-btn" data-action="next5-defer" data-key="${key}" title="Hide until tomorrow; the next item moves up">Defer</button>
        <button class="board-btn" data-action="next5-drop" data-key="${key}" title="Remove for good and ask the lead to close the item behind it">Drop</button>
      </span>
    </div>
  </div>`;
}

/** Today's pick by the lead, with Drop / Defer on each item. Empty string when there is no pick. */
export function renderNext5(next5) {
  if (!next5) return '';
  const who = next5.by ? ` by ${escAttr(next5.by)}` : '';
  const when = escAttr(String(next5.updatedAt || '').slice(0, 16).replace('T', ' '));
  const stale = next5.stale ? ' <span class="board-due overdue">not updated today</span>' : '';
  const body = next5.items.length
    ? next5.items.map(renderNext5Item).join('')
    : '<div class="board-empty">Nothing left in today\'s pick.</div>';
  return section('next5', `Next 5 <span class="board-summary">picked${who}, ${when} UTC</span>${stale}`, '', body, true);
}

function section(key, title, count, body, open) {
  return `<details class="board-section" data-key="${escAttr(key)}"${open ? ' open' : ''}>
    <summary>${title}${count === '' ? '' : ` <span class="board-count">${count}</span>`}</summary>
    <div class="board-items">${body || '<div class="board-empty">Nothing here.</div>'}</div>
  </details>`;
}

export function renderBoard(board) {
  if (!board) return '<div class="board-empty">Loading...</div>';
  const op = board.operator || { owed: [], decisions: [], todos: [] };
  const waiting = op.decisions.length + op.todos.length + op.owed.length;
  let html = renderNext5(board.next5);
  html += section(
    'operator',
    'Waiting on you',
    waiting,
    (op.decisions.length ? '<h3 class="board-sub">Decisions</h3>' + op.decisions.map(renderDecision).join('') : '')
      + (op.todos.length ? '<h3 class="board-sub">To-dos</h3>' + op.todos.map(renderTodo).join('') : '')
      + (op.owed.length ? '<h3 class="board-sub">Owed in ticket files</h3>' + op.owed.map(renderOwed).join('') : ''),
    !board.next5,
  );
  for (const col of board.columns || []) {
    const overdue = col.owed.filter((i) => i.overdue).length;
    const parts = [`${col.owed.length} owed`];
    if (overdue) parts.push(`<span class="board-due overdue">${overdue} overdue</span>`);
    if (col.waitingOnOperator) parts.push(`${col.waitingOnOperator} waiting on you`);
    html += section(col.owner, `${escAttr(col.owner)} <span class="board-summary">${parts.join(' · ')}</span>`, '', col.owed.map(renderOwed).join(''), overdue > 0);
  }
  if ((board.unassigned || []).length) {
    html += section('unassigned', 'No owner found', board.unassigned.length, board.unassigned.map(renderOwed).join(''), false);
  }
  const source = board.ticketsDir
    ? `${Number(board.ticketsRead) || 0} ticket files read`
    : 'Ticket files are not mounted (TICKETS_DIR unset), so only decisions and to-dos are shown';
  return html + `<div class="board-footer">${escAttr(source)}. Read-only: change a ticket file to change this view.</div>`;
}
