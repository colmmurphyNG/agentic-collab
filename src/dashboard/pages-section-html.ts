/**
 * The Published Pages part of the settings panel. No DOM or dashboard imports, so it is
 * unit-testable under node.
 */

import { escAttr } from './update-html.ts';

function sizeLabel(bytes) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : (bytes / 1024).toFixed(0) + ' KB';
}

export function pageRowsHtml(pages, trashIcon = '') {
  return pages.map((page) => `<div class="config-card"><div class="config-header">`
    + `<span class="config-name"><a href="/pages/${escAttr(page.slug)}" target="_blank" style="color:var(--accent);text-decoration:none">${escAttr(page.slug)}</a></span>`
    + `<span class="config-actions">`
    + `<span style="font-size:11px;color:var(--text-dim)">${escAttr(page.fileCount)} files · ${sizeLabel(page.totalBytes)}${page.agent ? ' · ' + escAttr(page.agent) : ''}</span>`
    + `<button class="config-action-btn config-delete-btn" data-page-delete="${escAttr(page.slug)}">${trashIcon} Delete</button>`
    + `</span></div></div>`).join('');
}

/** The list can hold thousands of pages, so its rows are only built while it is open. */
export function pagesSectionHtml(pages, open, trashIcon = '') {
  const body = pages.length === 0
    ? '<p class="settings-hint">No pages published. Agents can publish via <code>collab publish &lt;slug&gt; &lt;dir&gt;</code></p>'
    : `<details class="config-details" id="pagesDetails"${open ? ' open' : ''}><summary>Show ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}</summary>`
      + `<div id="pagesList">${open ? pageRowsHtml(pages, trashIcon) : ''}</div></details>`;
  return `<div class="settings-section"><h3>Published Pages</h3>${body}</div>`;
}
