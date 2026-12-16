/**
 * <board-panel> Web Component.
 * Read-only board: what waits on the operator (open decisions, to-dos, owed lines naming them),
 * then each agent's owed lines from the ticket files, overdue first. Nothing here writes.
 *
 * Usage:
 *   panel.render();   // fetches /api/board; refreshed every minute while open
 */

import { authHeaders } from '/dashboard/assets/state.ts';
import { showToast } from '/dashboard/assets/utils.ts';
import { renderBoard } from '/dashboard/assets/board-html.ts';

const REFRESH_MS = 60_000;

export class BoardPanel extends HTMLElement {
  _board = null;
  _timer = null;
  _fetching = false;

  connectedCallback() {
    this.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      if (el.dataset.action === 'close') this.dispatchEvent(new CustomEvent('close-board', { bubbles: true }));
      else if (el.dataset.action === 'refresh') this._load();
      else if (el.dataset.action === 'next5-drop') this._act(el, 'drop');
      else if (el.dataset.action === 'next5-defer') this._act(el, 'defer');
    });
  }

  disconnectedCallback() {
    this.stop();
  }

  render() {
    this._paint();
    this._load();
    if (!this._timer) this._timer = setInterval(() => { if (this.style.display !== 'none') this._load(); }, REFRESH_MS);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  _paint() {
    // Keep which sections are expanded across refreshes.
    const openState = new Map([...this.querySelectorAll('details.board-section')].map((d) => [d.dataset.key, d.open]));
    this.innerHTML = `<div class="board-header">
      <h2>Board</h2>
      <button class="board-btn" data-action="refresh" title="Reload from the ticket files">Refresh</button>
      <button class="board-btn" data-action="close" title="Close">Close</button>
    </div>
    <div class="board-list">${renderBoard(this._board)}</div>`;
    this.querySelectorAll('details.board-section').forEach((d) => {
      if (openState.has(d.dataset.key)) d.open = openState.get(d.dataset.key);
    });
  }

  async _act(el, action) {
    el.disabled = true;
    try {
      const res = await fetch('/api/board/next5', {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: el.dataset.key, action }),
      });
      if (res.ok) {
        this._board = await res.json();
        this._paint();
        showToast(action === 'drop' ? 'Dropped; the lead was asked to close it' : 'Deferred until tomorrow');
      } else {
        el.disabled = false;
        showToast(`Could not ${action} it: ${res.status}`);
      }
    } catch (err) {
      el.disabled = false;
      showToast(`Could not ${action} it: ${err.message}`);
    }
  }

  async _load() {
    if (this._fetching) return;
    this._fetching = true;
    try {
      const res = await fetch('/api/board', { headers: authHeaders() });
      if (res.ok) {
        this._board = await res.json();
        this._paint();
      } else {
        showToast(`Could not load the board: ${res.status}`);
      }
    } catch (err) {
      showToast(`Could not load the board: ${err.message}`);
    } finally {
      this._fetching = false;
    }
  }
}

customElements.define('board-panel', BoardPanel);
