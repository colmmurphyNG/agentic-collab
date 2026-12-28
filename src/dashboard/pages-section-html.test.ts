import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pageRowsHtml, pagesSectionHtml } from './pages-section-html.ts';

const page = (slug, extra = {}) => ({ slug, fileCount: 2, totalBytes: 2048, agent: 'brain', ...extra });

describe('pages-section-html', () => {
  it('shows only the count while closed, however many pages there are', () => {
    const html = pagesSectionHtml(Array.from({ length: 4000 }, (_, i) => page(`p-${i}`)), false);
    assert.match(html, /<summary>Show 4000 pages<\/summary>/);
    assert.doesNotMatch(html, /<details[^>]* open/);
    assert.doesNotMatch(html, /config-card/);
  });

  it('builds a row with a link and a delete button per page while open', () => {
    const html = pagesSectionHtml([page('a'), page('b')], true);
    assert.match(html, /<details[^>]* open>/);
    assert.equal(html.match(/data-page-delete=/g)?.length, 2);
    assert.match(html, /href="\/pages\/a"/);
    assert.match(html, /2 files · 2 KB · brain/);
  });

  it('uses the singular for one page and the hint for none', () => {
    assert.match(pagesSectionHtml([page('a')], false), /Show 1 page</);
    assert.match(pagesSectionHtml([], false), /No pages published/);
    assert.doesNotMatch(pagesSectionHtml([], true), /<details/);
  });

  it('shows megabytes and leaves out a missing agent', () => {
    assert.match(pageRowsHtml([page('a', { totalBytes: 3 * 1024 * 1024, agent: null })]), /2 files · 3\.0 MB<\/span>/);
  });

  it('escapes the slug and the agent', () => {
    const html = pageRowsHtml([page('x"><img src=x>', { agent: '<b>' })]);
    assert.doesNotMatch(html, /<img|<b>/);
  });
});
