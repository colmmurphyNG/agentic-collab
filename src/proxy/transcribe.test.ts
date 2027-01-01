import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readVoice, transcribe, VoiceNotSetUpError } from './transcribe.ts';

describe('transcribe', () => {
  let dir: string;

  // Stands in for Python: a shell script that gets the same arguments.
  const install = (body: string): void => {
    mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
    mkdirSync(join(dir, 'model'), { recursive: true });
    writeFileSync(join(dir, 'venv', 'bin', 'python'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, 'venv', 'bin', 'python'), 0o755);
  };

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'transcribe-test-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('passes the recording, model and words, returns the text and removes the recording', async () => {
    install(`cp "$2" "${dir}/heard"; printf '%s\\n' "$2" "$3" "$4" > "${dir}/args"; echo '{"text": " Hello there. "}'`);
    assert.equal(await transcribe(Buffer.from('sound'), { dir, wordsFile: '/words' }), 'Hello there.');
    assert.equal(readFileSync(join(dir, 'heard'), 'utf8'), 'sound');
    const [file, model, words] = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    assert.deepEqual([model, words], [join(dir, 'model'), '/words']);
    assert.equal(existsSync(file!), false);
  });

  it('says when it is not set up', async () => {
    await assert.rejects(transcribe(Buffer.from('x'), { dir }), VoiceNotSetUpError);
  });

  it('reports a failure and a timeout, and still takes the next note', async () => {
    install('echo broken >&2; exit 1');
    await assert.rejects(transcribe(Buffer.from('x'), { dir }), /Whisper failed: broken/);
    install('exec sleep 5');
    await assert.rejects(transcribe(Buffer.from('x'), { dir, timeoutMs: 100 }), /took too long/);
    install(`echo '{"text": "ok"}'`);
    assert.equal(await transcribe(Buffer.from('x'), { dir }), 'ok');
  });

  it('runs one note at a time', async () => {
    install(`mkdir "${dir}/busy" || exit 1; sleep 0.1; rmdir "${dir}/busy"; echo '{"text": "ok"}'`);
    const notes = [1, 2, 3].map(() => transcribe(Buffer.from('x'), { dir }));
    assert.deepEqual(await Promise.all(notes), ['ok', 'ok', 'ok']);
  });

  it('refuses a recording over the limit', async () => {
    const req = (): IncomingMessage => Readable.from([Buffer.from('abc'), Buffer.from('def')]) as IncomingMessage;
    assert.equal((await readVoice(req(), 6)).toString(), 'abcdef');
    await assert.rejects(readVoice(req(), 5), /exceeds 5 bytes/);
  });
});
