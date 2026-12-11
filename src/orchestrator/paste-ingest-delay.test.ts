import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pasteIngestDelayMs } from './lifecycle.ts';

describe('pasteIngestDelayMs', () => {
  it('waits about 1 ms per character between the 100 ms floor and the 12 s default cap', () => {
    assert.equal(pasteIngestDelayMs(5), 100);
    assert.equal(pasteIngestDelayMs(2500), 2500);
    assert.equal(pasteIngestDelayMs(50_000), 12_000);
  });

  it('honours a lower cap, down to no wait at all', () => {
    assert.equal(pasteIngestDelayMs(2500, 1000), 1000);
    assert.equal(pasteIngestDelayMs(2500, 0), 0);
  });
});
