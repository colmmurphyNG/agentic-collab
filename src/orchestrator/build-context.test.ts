import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const read = (name: string) => readFileSync(join(root, name), 'utf8');

// Minimal reading of the allowlist form used in .dockerignore: '*' excludes everything,
// then '!path' lines re-include. Enough to check the file stays in that form.
function allowed(ignore: string, path: string): boolean {
  const lines = ignore.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.equal(lines[0], '*', '.dockerignore must start by excluding everything');
  const top = path.replace(/\/$/, '').split('/')[0];
  return lines.slice(1).some((l) => l.startsWith('!') && l.slice(1).replace(/\/$/, '') === top);
}

describe('docker build context', () => {
  const ignore = read('.dockerignore');

  it('keeps every path the Dockerfile copies', () => {
    const sources = read('Dockerfile')
      .split('\n')
      .filter((l) => /^(COPY|ADD)\s/.test(l))
      .map((l) => l.trim().split(/\s+/).slice(1, -1))
      .flat()
      .filter((s) => !s.startsWith('--'));
    assert.ok(sources.length > 0, 'expected at least one COPY in the Dockerfile');
    for (const src of sources) assert.ok(allowed(ignore, src), `${src} is copied but excluded by .dockerignore`);
  });

  it('leaves out the large local folders', () => {
    for (const dir of ['scratch', 'node_modules', '.git', 'persistent-agents']) {
      assert.equal(allowed(ignore, dir), false, `${dir} should not be in the build context`);
    }
  });
});
