/**
 * Speech to text for voice notes, with Whisper on this machine.
 * Runs in the proxy because the model needs the host's GPU, which the container cannot reach.
 * scripts/setup-voice.sh installs what this needs.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_VOICE_BYTES = 20 * 1024 * 1024;

export type TranscribeOptions = {
  /** Holds venv/ and model/. */
  dir?: string;
  /** Names and terms Whisper should expect, as plain text. Optional. */
  wordsFile?: string;
  script?: string;
  timeoutMs?: number;
};

export class VoiceNotSetUpError extends Error {
  constructor() { super('Voice notes are not set up. Run scripts/setup-voice.sh'); }
}

export async function readVoice(req: IncomingMessage, maxBytes = MAX_VOICE_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error(`Voice note exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

let last: Promise<unknown> = Promise.resolve();

/** One note at a time: each run loads the whole model, about 1.6 GB of memory. */
export function transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<string> {
  const run = last.then(() => runWhisper(audio, opts));
  last = run.catch(() => {});
  return run;
}

async function runWhisper(audio: Buffer, opts: TranscribeOptions): Promise<string> {
  const dir = opts.dir ?? process.env['VOICE_DIR'] ?? join(homedir(), '.local', 'share', 'agentic-collab', 'voice');
  const wordsFile = opts.wordsFile ?? join(homedir(), '.config', 'agentic-collab', 'voice-words.txt');
  const script = opts.script ?? join(import.meta.dirname, '..', '..', 'scripts', 'transcribe.py');
  const python = join(dir, 'venv', 'bin', 'python');
  const model = join(dir, 'model');
  if (!existsSync(python) || !existsSync(model)) throw new VoiceNotSetUpError();

  const work = mkdtempSync(join(tmpdir(), 'voice-'));
  try {
    const file = join(work, 'note.ogg');
    writeFileSync(file, audio, { mode: 0o600 });
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(python, [script, file, model, wordsFile], {
        timeout: opts.timeoutMs ?? 150_000,
        env: { ...process.env, HF_HUB_OFFLINE: '1' },
      }, (err, out, stderr) => {
        if (err) reject(new Error(err.killed ? 'Whisper took too long' : `Whisper failed: ${stderr.trim().slice(-500) || err.message}`));
        else resolve(out);
      });
    });
    return (JSON.parse(stdout) as { text: string }).text.trim();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
