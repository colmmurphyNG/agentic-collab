import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from './database.ts';
import { createRouter, type RouteContext } from './routes.ts';
import { recordTelegramInbound, _resetTelegramRoutes } from './telegram-routing.ts';

describe('several Telegram destinations', () => {
  let server: Server;
  let db: Database;
  let port: number;
  let tmpDir: string;
  let sendCalls: Array<{ token: string }>;
  let polling: string[];

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-tg-dest-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    const ctx = {
      db,
      wss: { broadcast: () => {} },
      orchestratorSecret: null,
      telegramDispatcher: {
        startPolling: (name: string) => { polling.push(`start ${name}`); },
        stopPolling: (name?: string) => { polling.push(`stop ${name}`); },
        send: async (token: string) => { sendCalls.push({ token }); return true; },
      },
    } as unknown as RouteContext;
    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    port = (server.address() as { port: number }).port;
  });

  after(() => {
    server.close();
    db.close();
    _resetTelegramRoutes();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    sendCalls = [];
    polling = [];
    _resetTelegramRoutes();
    for (const d of db.listDestinations()) db.deleteDestination(d.name);
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: resp.status, data: await resp.json() };
  }

  it('refuses a second destination for the same bot, on create and on update', async () => {
    const add = (name: string, botToken: string) => api('POST', '/api/destinations', { name, type: 'telegram', config: { botToken, chatId: '1' } });
    assert.equal((await add('tg-bot-a', 'same:bot')).status, 201);
    const created = await add('tg-bot-b', 'same:bot');
    assert.equal(created.status, 409);
    assert.match((created.data as { error: string }).error, /"tg-bot-a" already uses this bot/);

    assert.equal((await add('tg-bot-c', 'other:bot')).status, 201);
    const config = { botToken: 'same:bot', chatId: '1' };
    assert.equal((await api('PATCH', '/api/destinations/tg-bot-c', { config })).status, 409);
    assert.equal((await api('PATCH', '/api/destinations/tg-bot-a', { config })).status, 200, 'keeping its own token is fine');
  });

  it('starts and stops polling only for the destination that changed', async () => {
    for (const name of ['a', 'b']) {
      await api('POST', '/api/destinations', { name, type: 'telegram', config: { botToken: name, chatId: '1' } });
    }
    await api('PATCH', '/api/destinations/b', { enabled: false });
    await api('PATCH', '/api/destinations/b', { enabled: true });
    await api('DELETE', '/api/destinations/b');
    assert.deepEqual(polling, ['start a', 'start b', 'stop b', 'stop b', 'start b', 'stop b']);
  });

  it('sends to the chat of the agent, and to the main chat for everyone else', async () => {
    db.createDestination({ name: 'main', type: 'telegram', config: { botToken: 'main', chatId: '1', defaultAgent: 'tl' } });
    db.createDestination({ name: 'dd-chat', type: 'telegram', config: { botToken: 'dd', chatId: '1', defaultAgent: 'dd' } });

    for (const agent of ['dd', 'tl', 'pwa', undefined]) await api('POST', '/api/notify', { message: 'hi', agent });
    assert.deepEqual(sendCalls.map(c => c.token), ['dd', 'main', 'main', 'main']);

    db.updateDestination('dd-chat', { enabled: false });
    await api('POST', '/api/notify', { message: 'hi', agent: 'dd' });
    assert.equal(sendCalls.at(-1)!.token, 'main', 'a switched-off chat falls back to the main one');
  });

  it('sends no copy to the own chat when the reply went to the main chat', async () => {
    db.createDestination({ name: 'notify-tg-6', type: 'telegram', config: { botToken: 't6', chatId: '47' } });
    db.createDestination({ name: 'notify-tg-7', type: 'telegram', config: { botToken: 't7', chatId: '47', defaultAgent: 'dd' } });
    recordTelegramInbound('dd', 'notify-tg-6', '47');

    await api('POST', '/api/notify', { message: 'once', agent: 'dd', afterReply: true });

    assert.equal(sendCalls.length, 0);
  });

  it('should send no second copy when the caller already posted to a chat', async () => {
    db.createDestination({ name: 'direct-main', type: 'telegram', config: { botToken: 'direct-main', chatId: '1' } });
    db.createDestination({ name: 'direct-dd', type: 'telegram', config: { botToken: 'direct-dd', chatId: '1', defaultAgent: 'dd' } });

    const { status, data } = await api('POST', '/api/notify', { message: 'once', agent: 'dd', sentTo: 'direct-main' });

    assert.equal(status, 200);
    assert.equal((data as { attempted: number }).attempted, 0);
    assert.equal(sendCalls.length, 0);
  });

  it('should still send when sentTo names no enabled chat', async () => {
    db.createDestination({ name: 'direct-off', type: 'telegram', config: { botToken: 'direct-off', chatId: '1' } });
    db.updateDestination('direct-off', { enabled: false });
    db.createDestination({ name: 'direct-on', type: 'telegram', config: { botToken: 'direct-on', chatId: '1' } });

    for (const sentTo of ['direct-off', 'missing', '']) await api('POST', '/api/notify', { message: 'hi', sentTo });

    assert.deepEqual(sendCalls.map(c => c.token), ['direct-on', 'direct-on', 'direct-on']);
  });

  it('still sends when the chat the route points to is switched off', async () => {
    db.createDestination({ name: 'notify-tg-11', type: 'telegram', config: { botToken: 't11', chatId: '47' } });
    db.updateDestination('notify-tg-11', { enabled: false });
    db.createDestination({ name: 'notify-tg-12', type: 'telegram', config: { botToken: 't12', chatId: '47' } });
    recordTelegramInbound('tl', 'notify-tg-11', '47');

    await api('POST', '/api/notify', { message: 'once', agent: 'tl', afterReply: true });

    assert.deepEqual(sendCalls.map(c => c.token), ['t12']);
  });
});
