import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramDispatcher, telegramFileOf, type TelegramFile } from './telegram.ts';

const realFetch = globalThis.fetch;
const chat = { id: 12345 };

describe('telegramFileOf', () => {
  it('takes the largest size of a photo', () => {
    const file = telegramFileOf({ message_id: 7, chat, photo: [{ file_id: 'small' }, { file_id: 'big', file_size: 9 }] });
    assert.deepEqual(file, { fileId: 'big', name: 'telegram-7.jpg', size: 9 });
  });

  it('makes a document name safe to use as a filename', () => {
    const file = telegramFileOf({ message_id: 8, chat, document: { file_id: 'd', file_name: '../a b/c.png' } });
    assert.equal(file?.name, 'telegram-8-..-a-b-c.png');
  });

  it('marks a voice note', () => {
    const file = telegramFileOf({ message_id: 9, chat, voice: { file_id: 'v', file_size: 3 } });
    assert.deepEqual(file, { fileId: 'v', name: 'telegram-9.ogg', size: 3, voice: true });
  });

  it('tells unsupported media apart from no media', () => {
    assert.equal(telegramFileOf({ message_id: 9, chat, video: {} }), null);
    assert.equal(telegramFileOf({ message_id: 9, chat }), undefined);
  });
});

describe('TelegramDispatcher — inbound photos', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it('hands over text, photos and album photos in order, with the album names on each photo', async () => {
    const photo = (id: string) => [{ file_id: id }];
    const result = [
      { update_id: 1, message: { message_id: 1, chat, photo: photo('a'), caption: '@dev look', media_group_id: 'g' } },
      { update_id: 2, message: { message_id: 2, chat, photo: photo('b'), media_group_id: 'g' } },
      { update_id: 3, message: { message_id: 3, chat, photo: photo('c') } },
      { update_id: 4, message: { message_id: 4, chat, text: 'after' } },
    ];
    let calls = 0;
    globalThis.fetch = (async (_url: string, init: { signal: AbortSignal }) => {
      if (calls++ === 0) return new Response(JSON.stringify({ ok: true, result }));
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }) as unknown as typeof fetch;

    const seen: string[] = [];
    const dispatcher = new TelegramDispatcher();
    await new Promise<void>((resolve) => {
      dispatcher.startPolling('main', 'fake:token', (_c, text) => { seen.push(text); resolve(); },
        async (_c, caption, file: TelegramFile | null) => {
          await new Promise((r) => setTimeout(r, 5));
          seen.push(`${file?.fileId}|${caption.trim()}`);
        });
    });
    dispatcher.stopPolling();
    assert.deepEqual(seen, ['a|@dev look', 'b|@dev', 'c|', 'after']);
  });

  it('downloads through getFile and keeps the token out of errors', async () => {
    globalThis.fetch = (async (url: string) => url.includes('/getFile')
      ? new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/1.jpg' } }))
      : new Response('bytes')) as unknown as typeof fetch;
    const dispatcher = new TelegramDispatcher();
    assert.equal((await dispatcher.downloadFile('fake:token', 'f')).toString(), 'bytes');

    globalThis.fetch = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    await assert.rejects(dispatcher.downloadFile('fake:token', 'f'), (err: Error) => !err.message.includes('fake:token'));
  });
});

describe('TelegramDispatcher — several bots', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it('polls each bot on its own, and stops or restarts one without the others', async () => {
    const waiting = new Map<string, (r: Response) => void>();
    globalThis.fetch = (async (url: string, init: { signal: AbortSignal }) => {
      const bot = /bot([^/]+)/.exec(url)![1]!;
      return new Promise<Response>((resolve, reject) => {
        waiting.set(bot, resolve);
        init.signal.addEventListener('abort', () => {
          if (waiting.get(bot) === resolve) waiting.delete(bot);
          reject(new Error('aborted'));
        });
      });
    }) as unknown as typeof fetch;
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const deliver = async (bot: string, text: string) => {
      waiting.get(bot)!(new Response(JSON.stringify({ ok: true, result: [{ update_id: 1, message: { message_id: 1, chat, text } }] })));
      await tick();
    };

    const seen: string[] = [];
    const dispatcher = new TelegramDispatcher();
    dispatcher.startPolling('main', 'one', (_c, text) => { seen.push(`main:${text}`); });
    dispatcher.startPolling('dev', 'two', (_c, text) => { seen.push(`dev:${text}`); });
    await tick();
    await deliver('one', 'a');
    await deliver('two', 'b');
    assert.deepEqual(seen, ['main:a', 'dev:b']);

    dispatcher.startPolling('dev', 'three', (_c, text) => { seen.push(`dev:${text}`); });
    await tick();
    assert.deepEqual([...waiting.keys()].sort(), ['one', 'three'], 'a changed token replaces only its own loop');

    dispatcher.stopPolling('dev');
    await tick();
    assert.deepEqual([...waiting.keys()], ['one']);
    await deliver('one', 'c');
    assert.equal(seen.at(-1), 'main:c');

    dispatcher.stopPolling();
    await tick();
    assert.equal(waiting.size, 0);
  });

  it('does not make one bot wait for another in the same chat', async () => {
    globalThis.fetch = (async () => new Response('{}')) as unknown as typeof fetch;
    const dispatcher = new TelegramDispatcher();
    const start = Date.now();
    await dispatcher.send('rate-one', '777', 'x');
    await dispatcher.send('rate-two', '777', 'x');
    assert.ok(Date.now() - start < 900);
  });
});
