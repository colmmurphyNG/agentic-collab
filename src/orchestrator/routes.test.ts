import './fast-lifecycle-delays.test-setup.ts';
import { UsagePoller } from './usage-poller.ts';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from './database.ts';
import { createRouter, scratchIndexerState, routeTelegramMessage, routeTelegramFile, pruneJunkFiles, isJunkFile, isPublicRead, parseThreadsLimit, THREADS_DEFAULT_LIMIT, THREADS_MAX_LIMIT, type RouteContext } from './routes.ts';
import { recordTelegramInbound, listTelegramRoutes, _resetTelegramRoutes } from './telegram-routing.ts';
import type { TelegramDispatcher } from './telegram.ts';
import { WebSocketServer } from '../shared/websocket-server.ts';

/**
 * Stub TelegramDispatcher — no-ops everything so tests don't hit api.telegram.org
 * or spawn the long-polling loop (which would prevent the process from exiting).
 */
function makeStubTelegramDispatcher(): TelegramDispatcher {
  return {
    startPolling: () => {},
    stopPolling: () => {},
    send: async () => true,
  } as unknown as TelegramDispatcher;
}
import { LockManager } from '../shared/lock.ts';
import { MessageDispatcher } from './message-dispatcher.ts';
import { AccountStore } from './accounts.ts';
import type { DestinationRecord, ProxyCommand, ProxyResponse } from '../shared/types.ts';

/** Helper to build a MessageDispatcher for tests */
function makeTestDispatcher(db: Database, locks: LockManager, proxyDispatch: (id: string, cmd: ProxyCommand) => Promise<ProxyResponse>): MessageDispatcher {
  return new MessageDispatcher({ db, locks, proxyDispatch, orchestratorHost: 'http://localhost:3000' });
}

describe('API Routes', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let proxyCommands: ProxyCommand[];

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-routes-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();
    proxyCommands = [];

    const mockProxyDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      proxyCommands.push(command);
      if (command.action === 'capture') {
        return { ok: true, data: '> prompt\n' };
      }
      if (command.action === 'display_message') {
        return { ok: true, data: '#{session_name}:0.0' };
      }
      if (command.action === 'has_session') {
        return { ok: true, data: true };
      }
      return { ok: true };
    };

    const locks = new LockManager(db.rawDb);
    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html><body>Dashboard</body></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null, // no auth for base tests
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: new UsagePoller({ db, proxyDispatch: async () => ({ ok: true }) }),
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => {
      await router(req, res);
    });

    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  // ── Dashboard ──

  it('GET /dashboard serves HTML', async () => {
    const resp = await fetch(`http://localhost:${port}/dashboard`);
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.ok(text.includes('Dashboard'));
  });

  // ── Usage from the status line ──

  it('POST /api/usage/status-line stores rate limits under the screen-parser labels', async () => {
    const { status, data } = await api('POST', '/api/usage/status-line', {
      rate_limits: {
        five_hour: { used_percentage: 12, resets_at: 1793664000 },
        seven_day: { used_percentage: 100, resets_at: 1793682000 },
      },
    });
    assert.equal(status, 200);
    const claude = (data as { usage: Record<string, { queriedFrom: string; buckets: unknown[] }> }).usage['claude']!;
    assert.equal(claude.queriedFrom, 'status-line');
    assert.deepEqual(claude.buckets, [
      { label: 'Current session', pctUsed: 12, resetsAt: '2026-11-03T00:00:00.000Z' },
      { label: 'Current week (all models)', pctUsed: 100, resetsAt: '2026-11-03T05:00:00.000Z' },
    ]);
    const engines = await api('GET', '/api/engines/status');
    assert.equal((engines.data as { usage: Record<string, { queriedFrom: string }> }).usage['claude']!.queriedFrom, 'status-line');
  });

  it('POST /api/usage/status-line rejects a body with no usable window', async () => {
    assert.equal((await api('POST', '/api/usage/status-line', {})).status, 400);
    assert.equal((await api('POST', '/api/usage/status-line', { rate_limits: { seven_day: { used_percentage: 140, resets_at: 1 } } })).status, 400);
  });

  // ── Agent CRUD ──

  it('POST /api/agents creates an agent', async () => {
    const { status, data } = await api('POST', '/api/agents', {
      name: 'api-agent-1',
      engine: 'claude',
      model: 'opus',
      thinking: 'high',
      cwd: '/tmp/test',
      proxyId: 'proxy-test',
    });
    assert.equal(status, 201);
    assert.equal((data as Record<string, unknown>).name, 'api-agent-1');
    assert.equal((data as Record<string, unknown>).state, 'void');
  });

  it('POST /api/agents accepts optional group field', async () => {
    const { status, data } = await api('POST', '/api/agents', {
      name: 'api-agent-grouped',
      engine: 'claude',
      cwd: '/tmp/test',
      group: 'infra',
    });
    assert.equal(status, 201);
    assert.equal((data as Record<string, unknown>).agentGroup, 'infra');
  });

  it('PATCH /api/agents/:name/group updates and returns the agent', async () => {
    // Ensure agent exists (created in earlier test)
    const { status, data } = await api('PATCH', '/api/agents/api-agent-grouped/group', { group: 'platform' });
    assert.equal(status, 200);
    // Verify the group actually persisted
    const { data: agent } = await api('GET', '/api/agents/api-agent-grouped');
    assert.equal((agent as Record<string, unknown>).agentGroup, 'platform');
  });

  it('PATCH /api/agents/:name/group returns 404 for unknown agent', async () => {
    const { status } = await api('PATCH', '/api/agents/nonexistent-agent/group', { group: 'x' });
    assert.equal(status, 404);
  });

  describe('POST /api/agents/:name/route/:target', () => {
    let gwDir: string;
    let prevConfigDir: string | undefined;
    before(() => {
      gwDir = mkdtempSync(join(tmpdir(), 'route-endpoint-'));
      prevConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
      process.env['AGENTIC_COLLAB_CONFIG_DIR'] = gwDir;
    });
    after(() => {
      rmSync(gwDir, { recursive: true, force: true });
      if (prevConfigDir !== undefined) process.env['AGENTIC_COLLAB_CONFIG_DIR'] = prevConfigDir;
      else delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    });

    it('rejects a target that is not a known route', async () => {
      const { status } = await api('POST', '/api/agents/api-agent-grouped/route/bedrock');
      assert.equal(status, 400);
    });

    it('returns 404 for an unknown agent', async () => {
      const { status } = await api('POST', '/api/agents/nonexistent-agent/route/seat');
      assert.equal(status, 404);
    });

    it('refuses the gateway until gateway-settings.json exists', async () => {
      const { status, data } = await api('POST', '/api/agents/api-agent-grouped/route/gateway');
      assert.equal(status, 409);
      assert.match(String((data as Record<string, unknown>).error), /not set up/);
      const { data: agent } = await api('GET', '/api/agents/api-agent-grouped');
      assert.equal((agent as Record<string, unknown>).route, null);
    });

    it('switches to the gateway and back to the seat', async () => {
      writeFileSync(join(gwDir, 'gateway-settings.json'), '{}');
      const on = await api('POST', '/api/agents/api-agent-grouped/route/gateway');
      assert.equal(on.status, 200);
      let { data: agent } = await api('GET', '/api/agents/api-agent-grouped');
      assert.equal((agent as Record<string, unknown>).route, 'gateway');

      const off = await api('POST', '/api/agents/api-agent-grouped/route/seat');
      assert.equal(off.status, 200);
      ({ data: agent } = await api('GET', '/api/agents/api-agent-grouped'));
      assert.equal((agent as Record<string, unknown>).route, null);
    });

    it('lists route models and sets a per-agent model only from that list, dropping it on a route switch', async () => {
      writeFileSync(join(gwDir, 'openrouter-settings.json'), JSON.stringify({ models: ['moonshotai/kimi-k2.7-code', '~deepseek/deepseek-flash-latest'] }));
      const list = await api('GET', '/api/routes/openrouter/models');
      assert.deepEqual((list.data as Record<string, unknown>).models, ['moonshotai/kimi-k2.7-code', '~deepseek/deepseek-flash-latest']);
      assert.equal((await api('GET', '/api/routes/seat/models')).status, 400);

      await api('POST', '/api/agents/api-agent-grouped/route/seat');
      const onSeat = await api('POST', '/api/agents/api-agent-grouped/route-model', { model: 'moonshotai/kimi-k2.7-code' });
      assert.equal(onSeat.status, 409);

      await api('POST', '/api/agents/api-agent-grouped/route/openrouter');
      assert.equal((await api('POST', '/api/agents/api-agent-grouped/route-model', { model: 'openai/not-listed' })).status, 400);
      assert.equal((await api('POST', '/api/agents/api-agent-grouped/route-model', { model: 42 })).status, 400);
      const set = await api('POST', '/api/agents/api-agent-grouped/route-model', { model: '~deepseek/deepseek-flash-latest' });
      assert.equal(set.status, 200);
      let { data: agent } = await api('GET', '/api/agents/api-agent-grouped');
      assert.equal((agent as Record<string, unknown>).routeModel, '~deepseek/deepseek-flash-latest');

      await api('POST', '/api/agents/api-agent-grouped/route/gateway');
      ({ data: agent } = await api('GET', '/api/agents/api-agent-grouped'));
      assert.equal((agent as Record<string, unknown>).routeModel, null);

      await api('POST', '/api/agents/api-agent-grouped/route/openrouter');
      await api('POST', '/api/agents/api-agent-grouped/route-model', { model: 'moonshotai/kimi-k2.7-code' });
      assert.equal((await api('POST', '/api/agents/api-agent-grouped/route-model', { model: null })).status, 200);
      ({ data: agent } = await api('GET', '/api/agents/api-agent-grouped'));
      assert.equal((agent as Record<string, unknown>).routeModel, null);
      await api('POST', '/api/agents/api-agent-grouped/route/seat');
      rmSync(join(gwDir, 'openrouter-settings.json'));
    });

    it('refuses openrouter until openrouter-settings.json exists, then switches to it', async () => {
      const refused = await api('POST', '/api/agents/api-agent-grouped/route/openrouter');
      assert.equal(refused.status, 409);
      assert.match(String((refused.data as Record<string, unknown>).error), /openrouter-settings\.json/);

      writeFileSync(join(gwDir, 'openrouter-settings.json'), '{}');
      const on = await api('POST', '/api/agents/api-agent-grouped/route/openrouter');
      assert.equal(on.status, 200);
      let { data: agent } = await api('GET', '/api/agents/api-agent-grouped');
      assert.equal((agent as Record<string, unknown>).route, 'openrouter');

      await api('POST', '/api/agents/api-agent-grouped/route/seat');
      ({ data: agent } = await api('GET', '/api/agents/api-agent-grouped'));
      assert.equal((agent as Record<string, unknown>).route, null);
    });
  });

  it('POST /api/agents rejects duplicate', async () => {
    const { status } = await api('POST', '/api/agents', {
      name: 'api-agent-1',
      engine: 'claude',
      cwd: '/tmp',
    });
    assert.equal(status, 409);
  });

  it('POST /api/agents validates required fields', async () => {
    const { status } = await api('POST', '/api/agents', { name: 'no-engine' });
    assert.equal(status, 400);
  });

  it('GET /api/agents lists agents', async () => {
    const { status, data } = await api('GET', '/api/agents');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
    assert.ok((data as Array<Record<string, unknown>>).some(a => a.name === 'api-agent-1'));
  });

  it('GET /api/agents/:name retrieves single agent', async () => {
    const { status, data } = await api('GET', '/api/agents/api-agent-1');
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).name, 'api-agent-1');
  });

  it('GET /api/agents/:name returns 404 for missing', async () => {
    const { status } = await api('GET', '/api/agents/nope');
    assert.equal(status, 404);
  });

  it('agent state can be updated via DB for test setup', () => {
    const agent = db.getAgent('api-agent-1')!;
    const updated = db.updateAgentState('api-agent-1', 'active', agent.version, {
      tmuxSession: 'agent-api-agent-1',
    });
    assert.equal(updated.state, 'active');
    assert.equal(updated.tmuxSession, 'agent-api-agent-1');
  });

  it('DELETE /api/agents/:name deletes agent', async () => {
    await api('POST', '/api/agents', { name: 'del-agent', engine: 'claude', cwd: '/tmp' });
    const { status } = await api('DELETE', '/api/agents/del-agent');
    assert.equal(status, 200);

    const { status: s2 } = await api('GET', '/api/agents/del-agent');
    assert.equal(s2, 404);
  });

  // ── Dashboard Messages ──

  it('POST /api/dashboard/send enqueues message', async () => {
    // Register a proxy first
    db.registerProxy('proxy-test', 'tok', 'localhost:3100');

    const { status, data } = await api('POST', '/api/dashboard/send', {
      agent: 'api-agent-1',
      message: 'Hello from dashboard',
      topic: 'testing',
    });
    assert.equal(status, 202);
    assert.ok((data as Record<string, unknown>).ok);
    assert.ok((data as Record<string, unknown>).queueId);
    assert.equal((data as Record<string, unknown>).status, 'pending');
  });

  it('POST /api/dashboard/reply stores reply', async () => {
    const { status, data } = await api('POST', '/api/dashboard/reply', {
      agent: 'api-agent-1',
      message: 'Reply from agent',
      topic: 'testing',
    });
    assert.equal(status, 200);
    const msg = (data as Record<string, unknown>).msg as Record<string, unknown>;
    assert.equal(msg.direction, 'from_agent');
  });

  it('GET /api/dashboard/threads returns threads', async () => {
    const { status, data } = await api('GET', '/api/dashboard/threads');
    assert.equal(status, 200);
    const threads = data as Record<string, Array<Record<string, unknown>>>;
    assert.ok(threads['api-agent-1']);
    assert.ok(threads['api-agent-1']!.length >= 2);
  });

  it('GET /api/dashboard/threads caps each agent at the default limit', async () => {
    for (let i = 0; i < THREADS_DEFAULT_LIMIT + 5; i++) {
      db.addDashboardMessage('cap-route-agent', 'from_agent', `msg ${i}`);
    }
    const { status, data } = await api('GET', '/api/dashboard/threads?agent=cap-route-agent');
    assert.equal(status, 200);
    const thread = (data as Record<string, Array<Record<string, unknown>>>)['cap-route-agent']!;
    assert.equal(thread.length, THREADS_DEFAULT_LIMIT);
    assert.equal(thread[thread.length - 1]!.message, `msg ${THREADS_DEFAULT_LIMIT + 4}`);
  });

  it('GET /api/dashboard/threads honours ?limit= and rejects a non-number', async () => {
    const { status, data } = await api('GET', '/api/dashboard/threads?agent=cap-route-agent&limit=3');
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown[]>)['cap-route-agent']!.length, 3);
    const bad = await api('GET', '/api/dashboard/threads?limit=all');
    assert.equal(bad.status, 400);
  });

  it('parseThreadsLimit defaults, clamps and rejects', () => {
    assert.equal(parseThreadsLimit(null), THREADS_DEFAULT_LIMIT);
    assert.equal(parseThreadsLimit('0'), 1);
    assert.equal(parseThreadsLimit('50'), 50);
    assert.equal(parseThreadsLimit('999999'), THREADS_MAX_LIMIT);
    assert.equal(parseThreadsLimit('-1'), null);
    assert.equal(parseThreadsLimit('ten'), null);
  });

  it('GET /api/dashboard/threads?agent= filters by agent', async () => {
    const { status, data } = await api('GET', '/api/dashboard/threads?agent=api-agent-1');
    assert.equal(status, 200);
    const threads = data as Record<string, Array<Record<string, unknown>>>;
    assert.ok(threads['api-agent-1']);
  });

  // ── Read Cursor ──

  it('PUT /api/dashboard/read-cursor updates cursor', async () => {
    const { status, data } = await api('PUT', '/api/dashboard/read-cursor', { agent: 'api-agent-1' });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).ok, true);
  });

  it('PUT /api/dashboard/read-cursor rejects missing agent', async () => {
    const { status } = await api('PUT', '/api/dashboard/read-cursor', {});
    assert.equal(status, 400);
  });

  // ── Agent Actions ──

  it('POST /api/agents/:name/interrupt sends escape keys', async () => {
    proxyCommands = [];
    const { status } = await api('POST', '/api/agents/api-agent-1/interrupt');
    assert.equal(status, 200);
    assert.ok(proxyCommands.some(c => c.action === 'send_keys'));
  });

  it('POST /api/agents/:name/compact sends compact command', async () => {
    proxyCommands = [];
    const { status } = await api('POST', '/api/agents/api-agent-1/compact');
    assert.equal(status, 200);
    assert.ok(proxyCommands.some(c => c.action === 'paste'));
  });

  it('POST /api/agents/:name/kill kills session', async () => {
    proxyCommands = [];
    const { status } = await api('POST', '/api/agents/api-agent-1/kill');
    assert.equal(status, 200);
    assert.ok(proxyCommands.some(c => c.action === 'kill_session'));

    // Agent should be suspended after kill
    const agent = db.getAgent('api-agent-1');
    assert.equal(agent?.state, 'suspended');
  });

  // ── Proxy Registration ──

  it('POST /api/proxy/register registers proxy', async () => {
    const { status, data } = await api('POST', '/api/proxy/register', {
      proxyId: 'new-proxy',
      token: 'new-token',
      host: 'localhost:3200',
    });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).proxyId, 'new-proxy');
  });

  it('POST /api/proxy/register includes version match info', async () => {
    const { status, data } = await api('POST', '/api/proxy/register', {
      proxyId: 'versioned-proxy',
      token: 'v-token',
      host: 'localhost:3300',
      version: 'test-sha-abc',
    });
    assert.equal(status, 200);
    const result = data as Record<string, unknown>;
    assert.equal(result['proxyId'], 'versioned-proxy');
    assert.equal(result['version'], 'test-sha-abc');
    // orchestratorVersion should be present in response
    assert.ok('orchestratorVersion' in result);
    // versionMatch should be false since test-sha-abc won't match
    assert.equal(result['versionMatch'], false);
  });

  it('POST /api/proxy/register without version sets versionMatch false', async () => {
    const { status, data } = await api('POST', '/api/proxy/register', {
      proxyId: 'no-version-proxy',
      token: 'nv-token',
      host: 'localhost:3400',
    });
    assert.equal(status, 200);
    const result = data as Record<string, unknown>;
    assert.equal(result['version'], null);
    assert.equal(result['versionMatch'], false);
  });

  it('POST /api/proxy/heartbeat updates heartbeat', async () => {
    const { status } = await api('POST', '/api/proxy/heartbeat', { proxyId: 'new-proxy' });
    assert.equal(status, 200);
  });

  it('POST /api/proxy/heartbeat rejects unknown proxy', async () => {
    const { status } = await api('POST', '/api/proxy/heartbeat', { proxyId: 'unknown' });
    assert.equal(status, 404);
  });

  it('GET /api/proxies lists proxies', async () => {
    const { status, data } = await api('GET', '/api/proxies');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
  });

  it('DELETE /api/proxy/:proxyId removes proxy', async () => {
    const { status } = await api('DELETE', '/api/proxy/new-proxy');
    assert.equal(status, 200);
    const proxy = db.getProxy('new-proxy');
    assert.equal(proxy, undefined);
  });

  // ── Events ──

  it('GET /api/events/:agentName returns events', async () => {
    const { status, data } = await api('GET', '/api/events/api-agent-1');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
  });

  // ── 404 ──

  it('returns 404 for unknown routes', async () => {
    const { status } = await api('GET', '/api/nonexistent');
    assert.equal(status, 404);
  });

  // ── Inter-agent messaging ──

  it('POST /api/agents/send enqueues message', async () => {
    // Need agent with proxy and tmux session
    db.updateAgentState('api-agent-1', 'active', db.getAgent('api-agent-1')!.version, {
      proxyId: 'proxy-test',
      tmuxSession: 'agent-api-agent-1',
    });

    const { status, data } = await api('POST', '/api/agents/send', {
      from: 'dashboard',
      to: 'api-agent-1',
      message: 'Test inter-agent message',
      topic: 'test-topic',
    });

    assert.equal(status, 202);
    assert.ok((data as Record<string, unknown>).messageId);
    assert.ok((data as Record<string, unknown>).queueId);
    assert.equal((data as Record<string, unknown>).status, 'pending');
    const queued = db.listPendingMessages('api-agent-1');
    assert.ok(queued.some(m => m.envelope.includes('collab send dashboard --topic test-topic')));
  });

  it('POST /api/agents/send rejects unknown target', async () => {
    const { status } = await api('POST', '/api/agents/send', {
      from: 'a',
      to: 'nonexistent',
      message: 'hello',
      topic: 'test-topic',
    });
    assert.equal(status, 404);
  });

  it('GET /api/queue returns queued messages', async () => {
    const { status, data } = await api('GET', '/api/queue?agent=api-agent-1');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
    assert.ok((data as Array<Record<string, unknown>>).length > 0);
  });

  it('GET /api/queue/:id returns one message in full, with its sender', async () => {
    const long = 'Relay check. ' + 'x'.repeat(400) + ' END-OF-BODY';
    const sent = await api('POST', '/api/agents/send', { from: 'api-agent-2', to: 'api-agent-1', message: long, topic: 'relay' });
    const queueId = (sent.data as Record<string, unknown>).queueId as number;
    const { status, data } = await api('GET', `/api/queue/${queueId}`);
    assert.equal(status, 200);
    const m = data as Record<string, unknown>;
    assert.equal(m.id, queueId);
    assert.equal(m.sourceAgent, 'api-agent-2');
    assert.equal(m.targetAgent, 'api-agent-1');
    assert.match(m.envelope as string, /END-OF-BODY/);
  });

  it('GET /api/queue/:id is 404 for an unknown id and 400 for a non-number', async () => {
    assert.equal((await api('GET', '/api/queue/99999999')).status, 404);
    assert.equal((await api('GET', '/api/queue/abc')).status, 400);
  });

  it('POST /api/agents/:name/tmux maps send-keys through the proxy', async () => {
    proxyCommands = [];
    const { status, data } = await api('POST', '/api/agents/api-agent-1/tmux', {
      args: ['send-keys', '/exit', 'Enter'],
    });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).ok, true);
    assert.deepEqual(proxyCommands.at(-1), {
      action: 'send_keys_raw',
      sessionName: 'agent-api-agent-1',
      keys: ['/exit', 'Enter'],
    });
  });

  it('POST /api/agents/:name/tmux maps display-message through the proxy', async () => {
    proxyCommands = [];
    const { status, data } = await api('POST', '/api/agents/api-agent-1/tmux', {
      args: ['display-message', '-p', '#{session_name}:#{window_index}.#{pane_index}'],
    });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).data, '#{session_name}:0.0');
    assert.deepEqual(proxyCommands.at(-1), {
      action: 'display_message',
      sessionName: 'agent-api-agent-1',
      format: '#{session_name}:#{window_index}.#{pane_index}',
    });
  });

  it('POST /api/agents/:name/tmux rejects unsupported commands', async () => {
    const { status } = await api('POST', '/api/agents/api-agent-1/tmux', {
      args: ['list-sessions'],
    });
    assert.equal(status, 400);
  });

  // ── Lifecycle Routes ──

  it('POST /api/agents/:name/exit exits (suspends) active agent', async () => {
    // Ensure agent is active
    const a = db.getAgent('api-agent-1');
    if (a && a.state !== 'active') {
      db.updateAgentState('api-agent-1', 'active', a.version, {
        proxyId: 'proxy-test',
        tmuxSession: 'agent-api-agent-1',
      });
    }

    const { status, data } = await api('POST', '/api/agents/api-agent-1/exit');
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).state, 'suspended');
  });

  it('POST /api/agents/:name/resume resumes suspended agent', async () => {
    const { status, data } = await api('POST', '/api/agents/api-agent-1/resume');
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).state, 'active');
  });

  it('POST /api/agents/:name/reload queues reload (non-immediate)', async () => {
    const { status, data } = await api('POST', '/api/agents/api-agent-1/reload', {
      task: 'check this',
    });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).reloadQueued, 1);
  });

  it('POST /api/agents/:name/destroy removes agent', async () => {
    // Create a disposable agent
    await api('POST', '/api/agents', { name: 'to-destroy', engine: 'claude', cwd: '/tmp' });

    const { status } = await api('POST', '/api/agents/to-destroy/destroy');
    assert.equal(status, 200);

    const { status: s2 } = await api('GET', '/api/agents/to-destroy');
    assert.equal(s2, 404);
  });

  // ── Orchestrator Control ──

  it('GET /api/orchestrator/status returns stats', async () => {
    const { status, data } = await api('GET', '/api/orchestrator/status');
    assert.equal(status, 200);
    assert.ok(typeof (data as Record<string, unknown>).totalAgents === 'number');
  });

  it('POST /api/orchestrator/shutdown suspends running agents', async () => {
    const { status, data } = await api('POST', '/api/orchestrator/shutdown');
    assert.equal(status, 200);
    assert.ok(typeof (data as Record<string, unknown>).suspended === 'number');
  });

  it('POST /api/orchestrator/restore restores agents', async () => {
    const { status, data } = await api('POST', '/api/orchestrator/restore');
    assert.equal(status, 200);
    assert.ok(typeof (data as Record<string, unknown>).restored === 'number');
  });
});

describe('API Routes — Auth', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  const SECRET = 'test-secret-xyz';

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-auth-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const authLocks = new LockManager(db.rawDb);
    const authDispatch = async () => ({ ok: true as const });
    const ctx: RouteContext = {
      db,
      wss,
      locks: authLocks,
      proxyDispatch: authDispatch,
      getDashboardHtml: () => '<html>Dashboard</html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: SECRET,
      messageDispatcher: makeTestDispatcher(db, authLocks, authDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      ticketsDir: join(tmpDir, 'tickets'),
    };
    mkdirSync(join(tmpDir, 'tickets'));
    writeFileSync(join(tmpDir, 'tickets', 'phx-1.md'), '## Owed\n- approve the export. Who: Colm.\n');

    const router = createRouter(ctx);
    server = createServer(async (req, res) => {
      await router(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function apiAuth(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = {};
    if (body) headers['content-type'] = 'application/json';
    if (token) headers['authorization'] = `Bearer ${token}`;

    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  it('GET without token returns 401', async () => {
    for (const path of ['/api/agents', '/api/decisions', '/api/todos', '/api/board', '/api/queue', '/api/personas']) {
      const { status } = await apiAuth('GET', path);
      assert.equal(status, 401, path);
    }
  });

  it('GET with wrong token returns 401', async () => {
    const { status } = await apiAuth('GET', '/api/agents', undefined, 'wrong-secret');
    assert.equal(status, 401);
  });

  it('GET with correct token succeeds', async () => {
    const { status } = await apiAuth('GET', '/api/agents', undefined, SECRET);
    assert.equal(status, 200);
  });

  it('GET /api/board reads the tickets directory and open decisions', async () => {
    db.createDecision({ agentName: 'tl', topic: 'board', question: 'Ship it?', options: [{ key: 'a', label: 'Yes' }], recommended: 'a', blocking: false });
    const { status, data } = await apiAuth('GET', '/api/board', undefined, SECRET);
    assert.equal(status, 200);
    const board = data as { ticketsRead: number; operator: { owed: Array<{ text: string }>; decisions: Array<{ question: string }> } };
    assert.equal(board.ticketsRead, 1);
    assert.deepEqual(board.operator.owed.map((i) => i.text), ['approve the export. Who: Colm.']);
    assert.ok(board.operator.decisions.some((d) => d.question === 'Ship it?'));
  });

  it('POST /api/board/next5 drops and defers, back-filling from the ranked list', async () => {
    writeFileSync(join(tmpDir, 'tickets', '_next5.md'), '---\nby: tl\n---\n- Answer the redirect question [#3396]\n- Merge Test-Suite 326 [ts-326]\n- Close PR 65 [phx-3946]\n- One\n- Two\n- Six [six]\n');
    const bad = await apiAuth('POST', '/api/board/next5', { key: '#3396', action: 'archive' }, SECRET);
    assert.equal(bad.status, 400);
    const missing = await apiAuth('POST', '/api/board/next5', { key: 'nope', action: 'drop' }, SECRET);
    assert.equal(missing.status, 404);

    const before = (await apiAuth('GET', '/api/board', undefined, SECRET)).data as { next5: { items: Array<{ key: string }> } };
    assert.deepEqual(before.next5.items.map((i) => i.key), ['#3396', 'ts-326', 'phx-3946', 'one', 'two']);

    const dropped = await apiAuth('POST', '/api/board/next5', { key: '#3396', action: 'drop' }, SECRET);
    assert.equal(dropped.status, 200);
    const afterDrop = dropped.data as { next5: { items: Array<{ key: string }> } };
    assert.deepEqual(afterDrop.next5.items.map((i) => i.key), ['ts-326', 'phx-3946', 'one', 'two', 'six']);
    const told = db.listPendingMessages('tl').filter((m) => m.envelope.includes('NEXT 5 DROPPED'));
    assert.equal(told.length, 1);
    assert.match(told[0]!.envelope, /Answer the redirect question/);

    const deferred = await apiAuth('POST', '/api/board/next5', { key: 'TS-326', action: 'defer' }, SECRET);
    assert.equal(deferred.status, 200);
    assert.deepEqual((deferred.data as { next5: { items: Array<{ key: string }> } }).next5.items.map((i) => i.key), ['phx-3946', 'one', 'two', 'six']);
    assert.equal(db.listPendingMessages('tl').filter((m) => m.envelope.includes('NEXT 5')).length, 1, 'a defer tells nobody');
  });

  it('GET with the dashboard cookie succeeds', async () => {
    const resp = await fetch(`http://localhost:${port}/api/agents`, {
      headers: { cookie: `conductor_token=${encodeURIComponent(SECRET)}` },
    });
    assert.equal(resp.status, 200);
  });

  it('health probe, dashboard shell and docs stay open without a token', async () => {
    const { status } = await apiAuth('GET', '/api/orchestrator/status');
    assert.equal(status, 200);
    const shell = await fetch(`http://localhost:${port}/dashboard`);
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /Dashboard/);
    const docs = await fetch(`http://localhost:${port}/docs`);
    await docs.arrayBuffer();
    assert.notEqual(docs.status, 401);
  });

  it('browser navigation to a gated page without a token gets the sign-in page, not JSON', async () => {
    const resp = await fetch(`http://localhost:${port}/usage`, { headers: { accept: 'text/html' } });
    assert.equal(resp.status, 401);
    assert.match(await resp.text(), /Not signed in/);
  });

  it('isPublicRead allows only the probe, the dashboard shell and assets, and docs', () => {
    for (const p of ['/api/orchestrator/status', '/dashboard', '/dashboard/assets/state.ts', '/docs', '/docs/api']) {
      assert.equal(isPublicRead(p), true, p);
    }
    for (const p of ['/api/agents', '/pages/x', '/dashboardx', '/dashboard/../api/agents', '/docsx', '/scratch', '/']) {
      assert.equal(isPublicRead(p), false, p);
    }
  });

  it('POST without token returns 401', async () => {
    const { status } = await apiAuth('POST', '/api/agents', {
      name: 'auth-test', engine: 'claude', cwd: '/tmp',
    });
    assert.equal(status, 401);
  });

  it('POST with wrong token returns 401', async () => {
    const { status } = await apiAuth('POST', '/api/agents', {
      name: 'auth-test', engine: 'claude', cwd: '/tmp',
    }, 'wrong-secret');
    assert.equal(status, 401);
  });

  it('POST with correct token succeeds', async () => {
    const { status } = await apiAuth('POST', '/api/agents', {
      name: 'auth-test', engine: 'claude', cwd: '/tmp',
    }, SECRET);
    assert.equal(status, 201);
  });

  it('DELETE with correct token succeeds', async () => {
    const { status } = await apiAuth('DELETE', '/api/agents/auth-test', undefined, SECRET);
    assert.equal(status, 200);
  });

  it('DELETE without token returns 401', async () => {
    const { status } = await apiAuth('DELETE', '/api/agents/auth-test');
    assert.equal(status, 401);
  });
});

describe('API Routes — Rate Limiting', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  const SECRET = 'rate-limit-secret';

  before(async () => {
    // Override rate limit env for testing: very low limits
    process.env['RATE_LIMIT_MAX'] = '5';
    process.env['RATE_LIMIT_UPLOAD_MAX'] = '3';
    process.env['RATE_LIMIT_WINDOW_MS'] = '60000';

    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-rate-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const rateLocks = new LockManager(db.rawDb);
    const rateDispatch = async () => ({ ok: true as const });
    const ctx: RouteContext = {
      db,
      wss,
      locks: rateLocks,
      proxyDispatch: rateDispatch,
      getDashboardHtml: () => '<html>Dashboard</html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: SECRET,
      messageDispatcher: makeTestDispatcher(db, rateLocks, rateDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => {
      await router(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
    delete process.env['RATE_LIMIT_MAX'];
    delete process.env['RATE_LIMIT_UPLOAD_MAX'];
    delete process.env['RATE_LIMIT_WINDOW_MS'];
  });

  it('GET requests are not rate limited', async () => {
    // GET should work unlimited times
    for (let i = 0; i < 10; i++) {
      const resp = await fetch(`http://localhost:${port}/api/agents`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      assert.equal(resp.status, 200);
    }
  });

  it('unauthenticated POST requests are rejected with 401 before rate limit applies', async () => {
    // Should get 401, not 429
    const resp = await fetch(`http://localhost:${port}/api/agents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', engine: 'claude', cwd: '/tmp' }),
    });
    assert.equal(resp.status, 401);
  });
});

describe('API Routes — Personas', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let personasDir: string;
  let prevPersonasHostDir: string | undefined;

  before(async () => {
    // realpathSync resolves macOS `/var/folders` → `/private/var/folders` so the
    // path the route handler returns matches the path the test built. Without
    // this, the basename check would compare the symlinked vs canonical halves.
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-persona-route-test-')));
    personasDir = join(tmpDir, 'personas');
    process.env['PERSONAS_DIR'] = personasDir;
    // Save + clear PERSONAS_HOST_DIR so `toHostPath()` returns the container
    // path verbatim during the test. In a real running container this env var
    // remaps `/app/persistent-personas` to the host's mount; in the test we
    // want the path to stay anchored to the tmpDir we just created.
    prevPersonasHostDir = process.env['PERSONAS_HOST_DIR'];
    delete process.env['PERSONAS_HOST_DIR'];
    mkdtempSync; // force eval
    const { mkdirSync } = await import('node:fs');
    mkdirSync(personasDir, { recursive: true });

    writeFileSync(join(personasDir, 'researcher.md'), '# Researcher\nYou are a research agent.');
    writeFileSync(join(personasDir, 'builder.md'), '# Builder\nYou build things.');

    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const personaLocks = new LockManager(db.rawDb);
    const personaDispatch = async () => ({ ok: true as const });
    const ctx: RouteContext = {
      db,
      wss,
      locks: personaLocks,
      proxyDispatch: personaDispatch,
      getDashboardHtml: () => '<html>Dashboard</html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, personaLocks, personaDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => {
      await router(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    delete process.env['PERSONAS_DIR'];
    if (prevPersonasHostDir !== undefined) {
      process.env['PERSONAS_HOST_DIR'] = prevPersonasHostDir;
    }
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = {};
    if (body) headers['content-type'] = 'application/json';
    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  it('GET /api/personas lists persona files', async () => {
    const { status, data } = await api('GET', '/api/personas');
    assert.equal(status, 200);
    const personas = data as Array<{ name: string; filename: string }>;
    assert.equal(personas.length, 2);
    assert.equal(personas[0]!.name, 'builder');
    assert.equal(personas[1]!.name, 'researcher');
  });

  it('GET /api/personas/:name returns persona content', async () => {
    const { status, data } = await api('GET', '/api/personas/researcher');
    assert.equal(status, 200);
    const persona = data as { name: string; content: string };
    assert.equal(persona.name, 'researcher');
    assert.ok(persona.content.includes('research agent'));
  });

  it('GET /api/personas/:name includes filePath and hostname', async () => {
    const { status, data } = await api('GET', '/api/personas/researcher');
    assert.equal(status, 200);
    const persona = data as { filePath: string; hostname: string };
    assert.ok(persona.filePath.endsWith('/researcher.md'), `expected filePath ending with /researcher.md, got: ${persona.filePath}`);
    // personasDir may differ from the resolved filePath due to symlinks (e.g., /tmp → /private/tmp on macOS)
    const personasDirBasename = personasDir.split('/').pop()!;
    assert.ok(persona.filePath.includes(personasDirBasename), 'filePath should include personas dir basename');
    assert.equal(typeof persona.hostname, 'string');
    assert.ok(persona.hostname.length > 0, 'hostname should not be empty');
  });

  it('GET /api/personas/:name returns 404 for missing persona', async () => {
    const { status } = await api('GET', '/api/personas/nonexistent');
    assert.equal(status, 404);
  });

  it('GET /api/personas/:name rejects invalid names', async () => {
    const { status } = await api('GET', '/api/personas/..etc');
    assert.equal(status, 400);
  });

  it('PUT /api/personas/:name creates a new persona', async () => {
    const { status, data } = await api('PUT', '/api/personas/tester', {
      content: '# Tester\nYou test things.',
    });
    assert.equal(status, 200);
    const persona = data as { name: string; content: string };
    assert.equal(persona.name, 'tester');
    assert.ok(persona.content.includes('test things'));

    // Verify it shows up in list
    const { data: list } = await api('GET', '/api/personas');
    const personas = list as Array<{ name: string }>;
    assert.ok(personas.some(p => p.name === 'tester'));
  });

  it('PUT /api/personas/:name updates an existing persona', async () => {
    const { status, data } = await api('PUT', '/api/personas/builder', {
      content: '# Builder v2\nYou build better things.',
    });
    assert.equal(status, 200);
    const persona = data as { name: string; content: string };
    assert.ok(persona.content.includes('better things'));
  });

  it('PUT /api/personas/:name rejects missing content', async () => {
    const { status } = await api('PUT', '/api/personas/bad', {});
    assert.equal(status, 400);
  });

  it('PUT /api/personas/:name rejects invalid names', async () => {
    const { status } = await api('PUT', '/api/personas/..etc', {
      content: 'evil',
    });
    assert.equal(status, 400);
  });

  it('POST /api/personas creates persona file and agent atomically', async () => {
    const content = '---\nengine: claude\nmodel: opus\ncwd: /my-project\n---\n# Atomic Agent\nDoes atomic things.';
    const { status, data } = await api('POST', '/api/personas', { name: 'atomic-agent', content });
    assert.equal(status, 201);

    const result = data as { persona: { name: string; frontmatter: Record<string, string> }; agent: { name: string; engine: string; cwd: string; state: string } };
    assert.equal(result.persona.name, 'atomic-agent');
    assert.equal(result.persona.frontmatter.engine, 'claude');
    assert.equal(result.agent.name, 'atomic-agent');
    assert.equal(result.agent.engine, 'claude');
    assert.equal(result.agent.cwd, '/my-project');
    assert.equal(result.agent.state, 'void');

    // Verify file exists via GET
    const { status: getStatus, data: getData } = await api('GET', '/api/personas/atomic-agent');
    assert.equal(getStatus, 200);
    assert.ok((getData as { content: string }).content.includes('Atomic Agent'));

    // Verify agent is in agent list
    const { data: agents } = await api('GET', '/api/agents');
    const agentList = agents as Array<{ name: string }>;
    assert.ok(agentList.some(a => a.name === 'atomic-agent'));
  });

  it('POST /api/personas updates existing agent on re-create', async () => {
    const content = '---\nengine: claude\nmodel: sonnet\ncwd: /my-project-v2\n---\n# Atomic Agent v2';
    const { status, data } = await api('POST', '/api/personas', { name: 'atomic-agent', content });
    assert.equal(status, 201);

    const result = data as { agent: { model: string; cwd: string } };
    assert.equal(result.agent.model, 'sonnet');
    assert.equal(result.agent.cwd, '/my-project-v2');
  });

  it('POST /api/personas rejects missing name', async () => {
    const { status } = await api('POST', '/api/personas', { content: '---\nengine: claude\ncwd: /tmp\n---\nBody' });
    assert.equal(status, 400);
  });

  it('POST /api/personas rejects missing content', async () => {
    const { status } = await api('POST', '/api/personas', { name: 'test' });
    assert.equal(status, 400);
  });

  it('POST /api/personas rejects invalid name', async () => {
    const { status } = await api('POST', '/api/personas', { name: '../escape', content: '---\nengine: claude\ncwd: /tmp\n---\n' });
    assert.equal(status, 400);
  });

  it('POST /api/personas rejects content missing required frontmatter', async () => {
    const { status, data } = await api('POST', '/api/personas', { name: 'bad-fm', content: '# No frontmatter' });
    assert.equal(status, 400);
    assert.ok((data as { error: string }).error.includes('engine and cwd are required'));
  });

  it('POST /api/agents/:name/reload syncs persona from disk before reloading', async () => {
    // Create agent via persona with engine: claude
    const initial = '---\nengine: claude\ncwd: /tmp/sync-test\n---\n# Sync Agent\nOriginal.';
    await api('POST', '/api/personas', { name: 'sync-test-agent', content: initial });

    // Verify agent was created with engine=claude
    const { data: before } = await api('GET', '/api/agents/sync-test-agent');
    assert.equal((before as Record<string, unknown>).engine, 'claude');

    // Update persona file on disk to engine: codex
    writeFileSync(
      join(personasDir, 'sync-test-agent.md'),
      '---\nengine: codex\ncwd: /tmp/sync-test\n---\n# Sync Agent\nUpdated to codex.',
    );

    // Reload — this should sync persona from disk first, updating engine in DB
    // Agent is in void state so reload will fail, but syncSinglePersona runs before the lifecycle call
    await api('POST', '/api/agents/sync-test-agent/reload', {});

    // Verify engine was updated in DB regardless of reload outcome
    const { data: after } = await api('GET', '/api/agents/sync-test-agent');
    assert.equal((after as Record<string, unknown>).engine, 'codex');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Destinations + Telegram routing
// ─────────────────────────────────────────────────────────────────────────────

describe('API Routes — Destinations', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-dest-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  it('POST /api/destinations accepts a telegram destination with defaultAgent in config', async () => {
    const { status, data } = await api('POST', '/api/destinations', {
      name: 'tg-with-default',
      type: 'telegram',
      config: { botToken: 'fake:token', chatId: '12345', defaultAgent: 'team-lead' },
    });
    assert.equal(status, 201);
    const config = (data as { config: Record<string, unknown> }).config;
    assert.equal(config['defaultAgent'], 'team-lead');
    assert.equal(config['botToken'], 'fake:token');
  });

  it('PATCH /api/destinations/:name updates the config in place', async () => {
    await api('POST', '/api/destinations', {
      name: 'tg-patch-test',
      type: 'telegram',
      config: { botToken: 'fake:token-0', chatId: '12345' },
    });

    const { status, data } = await api('PATCH', '/api/destinations/tg-patch-test', {
      config: { botToken: 'fake:token-0', chatId: '12345', defaultAgent: 'team-lead' },
    });
    assert.equal(status, 200);
    assert.equal((data as { config: Record<string, unknown> }).config['defaultAgent'], 'team-lead');
  });

  it('PATCH /api/destinations/:name updates the enabled flag in place', async () => {
    await api('POST', '/api/destinations', {
      name: 'tg-enable-test',
      type: 'telegram',
      config: { botToken: 'fake:token-1', chatId: '12345' },
    });

    const { status, data } = await api('PATCH', '/api/destinations/tg-enable-test', {
      enabled: false,
    });
    assert.equal(status, 200);
    assert.equal((data as { enabled: boolean }).enabled, false);
  });

  it('PATCH /api/destinations/:name rejects empty body', async () => {
    await api('POST', '/api/destinations', {
      name: 'tg-empty-patch',
      type: 'telegram',
      config: { botToken: 'fake:token-2', chatId: '12345' },
    });

    const { status, data } = await api('PATCH', '/api/destinations/tg-empty-patch', {});
    assert.equal(status, 400);
    assert.match((data as { error: string }).error, /At least one of/);
  });

  it('PATCH /api/destinations/:name returns 404 for missing destination', async () => {
    const { status } = await api('PATCH', '/api/destinations/no-such-destination', {
      config: { botToken: 'x', chatId: '1' },
    });
    assert.equal(status, 404);
  });

  it('PATCH /api/destinations/:name enforces telegram-required fields when updating config', async () => {
    await api('POST', '/api/destinations', {
      name: 'tg-invalid-patch',
      type: 'telegram',
      config: { botToken: 'fake:token-4', chatId: '12345' },
    });

    const { status, data } = await api('PATCH', '/api/destinations/tg-invalid-patch', {
      config: { botToken: 'fake:token-4' /* chatId missing */ },
    });
    assert.equal(status, 400);
    assert.match((data as { error: string }).error, /botToken and chatId/);
  });
});

describe('routeTelegramMessage — inbound routing', () => {
  let db: Database;
  let wss: WebSocketServer;
  let tmpDir: string;
  let ctx: RouteContext;

  function makeDest(overrides: Partial<{ defaultAgent: string }> = {}): DestinationRecord {
    return {
      name: 'tg',
      type: 'telegram',
      config: { botToken: 'fake:token', chatId: '12345', ...overrides },
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  beforeEach(() => {
    _resetTelegramRoutes();
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-route-tg-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();
    const mockProxyDispatch = async (): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);
    ctx = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };
  });

  it('treats /quiet as a command: clears forwarding, delivers nothing, arms nothing', () => {
    // The operator's escape hatch. It must not reach an agent as a message,
    // and above all must not arm a route - that was the original defect, where
    // each request for quiet bought another TTL window of forwarding.
    db.createAgent({ name: 'dev', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');
    recordTelegramInbound('dev', 'tg', '12345');
    assert.equal(listTelegramRoutes().length, 1, 'precondition: a route is armed');

    const sent: string[] = [];
    const ctxWithCapture: RouteContext = {
      ...ctx,
      telegramDispatcher: {
        startPolling: () => {},
        stopPolling: () => {},
        send: async (_t: string, _c: string, text: string) => { sent.push(text); return true; },
      } as unknown as typeof ctx.telegramDispatcher,
    };

    routeTelegramMessage(ctxWithCapture, makeDest({ defaultAgent: 'dev' }), '12345', '/quiet');

    assert.deepEqual(listTelegramRoutes(), [], 'forwarding must be off');
    assert.equal(db.listPendingMessages('dev').length, 0, '/quiet is not a message for an agent');
    assert.equal(sent.length, 1, 'the operator gets one confirmation');
    assert.match(sent[0]!, /quiet/i);
  });

  it('should ignore every message from a chat other than the configured one', () => {
    db.createAgent({ name: 'dev', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');
    recordTelegramInbound('dev', 'tg', '12345');
    const sent: string[] = [];
    const strangerCtx: RouteContext = {
      ...ctx,
      telegramDispatcher: {
        send: async (_t: string, _c: string, text: string) => { sent.push(text); return true; },
      } as unknown as typeof ctx.telegramDispatcher,
    };

    for (const text of ['@dev hello', 'hello', '@nobody hello', '/quiet']) {
      routeTelegramMessage(strangerCtx, makeDest({ defaultAgent: 'dev' }), '999', text);
      routeTelegramMessage(strangerCtx, makeDest(), '999', text);
    }

    assert.equal(db.listPendingMessages('dev').length, 0, 'nothing reaches an agent');
    assert.deepEqual(db.getDashboardThreads(), {}, 'nothing reaches the dashboard');
    assert.deepEqual(sent, [], 'the stranger gets no answer');
    assert.deepEqual(listTelegramRoutes().map((r) => r.chatId), ['12345'], 'the armed route is untouched');
  });

  it('should compare chat ids as text, and accept nobody when none is configured', () => {
    db.createAgent({ name: 'dev', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');
    const dest = makeDest();

    routeTelegramMessage(ctx, { ...dest, config: { botToken: 'fake:token' } }, '12345', '@dev no chat configured');
    assert.equal(db.listPendingMessages('dev').length, 0);

    routeTelegramMessage(ctx, { ...dest, config: { ...dest.config, chatId: 12345 } }, '12345', '@dev numeric id');
    assert.equal(db.listPendingMessages('dev').length, 1);
  });

  describe('photos and files', () => {
    const photo = { fileId: 'f1', name: 'telegram-7.jpg', size: 5 };
    let proxy: Server;
    let folders: string[];
    let sent: string[];
    let fileCtx: RouteContext;

    beforeEach(async () => {
      folders = [];
      sent = [];
      // Stands in for the proxy: only /work exists, /work/scratch does not.
      proxy = createServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        const cwd = url.searchParams.get('cwd')!;
        folders.push(cwd);
        req.resume().on('end', () => {
          const ok = cwd === '/work';
          res.writeHead(ok ? 200 : cwd.startsWith('/broken') ? 500 : 400);
          res.end(JSON.stringify(ok ? { ok, data: { path: `${cwd}/${url.searchParams.get('filename')}` } } : { ok, error: 'no' }));
        });
      });
      await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
      db.registerProxy('p1', 'tok', `127.0.0.1:${(proxy.address() as { port: number }).port}`);
      db.createAgent({ name: 'dev', engine: 'claude', cwd: '/work', proxyId: 'p1' });
      fileCtx = {
        ...ctx,
        telegramDispatcher: {
          send: async (_t: string, _c: string, text: string) => { sent.push(text); return true; },
          downloadFile: async () => Buffer.from('image'),
        } as unknown as typeof ctx.telegramDispatcher,
      };
    });

    afterEach(() => { proxy.close(); });

    it('delivers the caption and the saved path to the named agent, and arms the reply route', async () => {
      await routeTelegramFile(fileCtx, makeDest(), '12345', '@dev what is this?', photo);
      assert.deepEqual(folders, ['/work/scratch', '/work']);
      assert.equal(db.listPendingMessages('dev')[0]!.envelope, 'what is this?\n\nI sent a file via Telegram: /work/telegram-7.jpg');
      assert.equal(listTelegramRoutes().length, 1);
      assert.deepEqual(sent, []);
    });

    it('accepts a caption that is only a name, and no caption at all', async () => {
      await routeTelegramFile(fileCtx, makeDest(), '12345', '@dev', photo);
      await routeTelegramFile(fileCtx, makeDest({ defaultAgent: 'dev' }), '12345', '', photo);
      const texts = db.listPendingMessages('dev').map((m) => m.envelope);
      assert.deepEqual(texts, Array(2).fill('I sent a file via Telegram: /work/telegram-7.jpg'));
    });

    it('ignores files from any chat but the configured one', async () => {
      await routeTelegramFile(fileCtx, makeDest({ defaultAgent: 'dev' }), '999', '', photo);
      assert.equal(db.listPendingMessages('dev').length, 0);
      assert.deepEqual([folders, sent], [[], []]);
    });

    it('tells the sender whenever something is not delivered', async () => {
      db.createAgent({ name: 'broken', engine: 'claude', cwd: '/broken', proxyId: 'p1' });
      const dest = makeDest();
      await routeTelegramFile(fileCtx, dest, '12345', '@dev', null);
      await routeTelegramFile(fileCtx, dest, '12345', '@dev', { ...photo, size: 21 * 1024 * 1024 });
      await routeTelegramFile(fileCtx, dest, '12345', 'no name', photo);
      await routeTelegramFile(fileCtx, dest, '12345', '@nobody hi', photo);
      await routeTelegramFile(fileCtx, dest, '12345', '@broken hi', photo);
      fileCtx.telegramDispatcher.downloadFile = async () => { throw new Error('down'); };
      await routeTelegramFile(fileCtx, dest, '12345', '@dev hi', photo);
      assert.equal(sent.length, 6);
      assert.equal(db.listPendingMessages('dev').length, 0);
    });
  });

  describe('voice notes', () => {
    const voice = { fileId: 'v1', name: 'telegram-8.ogg', size: 5, voice: true as const };
    let proxy: Server;
    let answer: { status: number; body: unknown };
    let requests: string[];
    let sent: string[];
    let voiceCtx: RouteContext;

    beforeEach(async () => {
      requests = [];
      sent = [];
      answer = { status: 200, body: { ok: true, data: { text: 'Restart conductor.' } } };
      proxy = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; }).on('end', () => {
          requests.push(`${req.url} ${req.headers['x-proxy-token']} ${body}`);
          res.writeHead(answer.status);
          res.end(JSON.stringify(answer.body));
        });
      });
      await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
      db.registerProxy('p1', 'tok', `127.0.0.1:${(proxy.address() as { port: number }).port}`);
      db.createAgent({ name: 'dev', engine: 'claude', cwd: '/work', proxyId: 'p1' });
      voiceCtx = {
        ...ctx,
        telegramDispatcher: {
          send: async (_t: string, _c: string, text: string) => { sent.push(text); return true; },
          downloadFile: async () => Buffer.from('sound'),
        } as unknown as typeof ctx.telegramDispatcher,
      };
    });

    afterEach(() => { proxy.close(); });

    it('delivers the text to the default agent, tells the chat what was heard, and arms the reply route', async () => {
      await routeTelegramFile(voiceCtx, makeDest({ defaultAgent: 'dev' }), '12345', '', voice);
      assert.deepEqual(requests, ['/transcribe tok sound']);
      assert.equal(db.listPendingMessages('dev')[0]!.envelope,
        'Restart conductor.\n\n(Voice note, turned into text by a computer. Names may be wrong.)');
      assert.deepEqual(sent, ['I heard: Restart conductor.']);
      assert.equal(listTelegramRoutes().length, 1);
    });

    it('sends to every agent named in the caption', async () => {
      db.createAgent({ name: 'two', engine: 'claude', cwd: '/work', proxyId: 'p1' });
      await routeTelegramFile(voiceCtx, makeDest(), '12345', '@dev @two listen', voice);
      assert.equal(requests.length, 1);
      for (const name of ['dev', 'two']) {
        assert.match(db.listPendingMessages(name)[0]!.envelope, /^listen\n\nRestart conductor\./);
      }
    });

    it('cuts a long text in the chat but not for the agent', async () => {
      const long = 'word '.repeat(2000).trim();
      answer.body = { ok: true, data: { text: long } };
      await routeTelegramFile(voiceCtx, makeDest({ defaultAgent: 'dev' }), '12345', '', voice);
      assert.ok(sent[0]!.length < 4096);
      assert.ok(db.listPendingMessages('dev')[0]!.envelope.startsWith(long));
    });

    it('delivers nothing and says so when there is no text', async () => {
      const dest = makeDest({ defaultAgent: 'dev' });
      answer.body = { ok: true, data: { text: '' } };
      await routeTelegramFile(voiceCtx, dest, '12345', '', voice);
      answer = { status: 501, body: { ok: false, error: 'not set up' } };
      await routeTelegramFile(voiceCtx, dest, '12345', '', voice);
      await routeTelegramFile(voiceCtx, dest, '999', '', voice);
      assert.equal(db.listPendingMessages('dev').length, 0);
      assert.equal(sent.length, 2);
      assert.ok(sent.every((s) => s.startsWith('Not delivered: ')));
      assert.equal(requests.length, 2);
    });
  });

  it('routes an @-prefixed message to the named agent', () => {
    db.createAgent({ name: 'dev', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');

    routeTelegramMessage(ctx, makeDest(), '12345', '@dev hello');

    const pending = db.listPendingMessages('dev');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.envelope, 'hello');
  });

  it('routes an unprefixed message to defaultAgent when configured and agent exists', () => {
    db.createAgent({ name: 'team-lead', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');

    routeTelegramMessage(ctx, makeDest({ defaultAgent: 'team-lead' }), '12345', 'unprefixed message');

    const pending = db.listPendingMessages('team-lead');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.envelope, 'unprefixed message');
  });

  it('falls back to dashboard thread when defaultAgent is not configured', () => {
    routeTelegramMessage(ctx, makeDest(), '12345', 'unprefixed message');

    // No agent received it — the fallback creates a dashboard message keyed by agent='telegram'
    const dashThread = db.getDashboardThreads('telegram')['telegram'] ?? [];
    assert.equal(dashThread.length, 1);
    assert.equal(dashThread[0]!.message, 'unprefixed message');
  });

  it('falls back to dashboard thread when defaultAgent is configured but agent does not exist', () => {
    routeTelegramMessage(ctx, makeDest({ defaultAgent: 'ghost-agent' }), '12345', 'unprefixed message');

    const dashThread = db.getDashboardThreads('telegram')['telegram'] ?? [];
    assert.equal(dashThread.length, 1);
    assert.equal(dashThread[0]!.message, 'unprefixed message');
  });

  it('explicit @-prefix overrides the configured defaultAgent', () => {
    db.createAgent({ name: 'team-lead', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.createAgent({ name: 'dev', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');

    routeTelegramMessage(ctx, makeDest({ defaultAgent: 'team-lead' }), '12345', '@dev explicit override');

    const devPending = db.listPendingMessages('dev');
    const leadPending = db.listPendingMessages('team-lead');
    assert.equal(devPending.length, 1, 'explicitly-tagged agent should receive the message');
    assert.equal(leadPending.length, 0, 'defaultAgent should NOT receive the message when override is present');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Pages archive feature
// ─────────────────────────────────────────────────────────────────────────────

describe('API Routes — Pages archive', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-pages-archive-routes-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const resp = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    return { status: resp.status, data };
  }

  /** Helper: seed a page directly via the DB (bypasses POST /api/pages tar/file-stream complexity). */
  function seed(slug: string, agent = 'tl'): void {
    db.createPage({ slug, agent, fileCount: 1, totalBytes: 100 });
  }

  /** Helper: write real files into the bundle dir so the HTML routes have something to serve. */
  function seedBundle(slug: string, files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(tmpDir, 'pages', slug, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
  }

  async function html(path: string): Promise<{ status: number; body: string }> {
    const resp = await fetch(`http://localhost:${port}${path}`);
    return { status: resp.status, body: await resp.text() };
  }

  it('should list sibling files alongside index.md instead of hiding them', async () => {
    // A bundle routinely carries supplementary docs. Serving index.md alone left
    // them published, reachable by direct URL and undiscoverable — 41 of 551
    // live bundles were in that state.
    seedBundle('multi-doc', {
      'index.md': '# Main',
      'qa-notes.md': '# QA',
      'answers.md': '# Answers',
    });
    const { status, body } = await html('/pages/multi-doc');
    assert.equal(status, 200);
    assert.match(body, /Main/, 'index.md content should still render');
    assert.match(body, /qa-notes\.md/, 'sibling must be linked');
    assert.match(body, /answers\.md/, 'sibling must be linked');
  });

  it('should not advertise a sibling list when index.md is the only file', async () => {
    seedBundle('solo-doc', { 'index.md': '# Only' });
    const { body } = await html('/pages/solo-doc');
    assert.doesNotMatch(body, /Also in this bundle/, 'no nav when there is nothing to navigate to');
  });

  it('should list a subdirectory rather than hanging the request', async () => {
    // Previously: the path passed existsSync, was not `.md`, and reached
    // readFileSync on a directory. EISDIR was uncaught, so no response was ever
    // written and the client hung until it gave up. Verified live on two bundles.
    seedBundle('nested', {
      'index.md': '# Root',
      'runbooks/one.md': '# One',
      'runbooks/two.md': '# Two',
    });
    const { status, body } = await html('/pages/nested/runbooks');
    assert.equal(status, 200, 'a directory URL must respond, not hang');
    assert.match(body, /one\.md/);
    assert.match(body, /two\.md/);
  });

  it('should mark subdirectories with a trailing slash so they list in turn', async () => {
    seedBundle('nested-mark', { 'index.md': '# R', 'sub/inner.md': '# I' });
    const { body } = await html('/pages/nested-mark');
    assert.match(body, /href="\/pages\/nested-mark\/sub\/"/, 'dir link needs the trailing slash');
  });

  it('should still serve a file inside a subdirectory', async () => {
    seedBundle('nested-file', { 'index.md': '# R', 'runbooks/one.md': '# One deep' });
    const { status, body } = await html('/pages/nested-file/runbooks/one.md');
    assert.equal(status, 200);
    assert.match(body, /One deep/);
  });

  it('GET /api/pages defaults to active pages only (archived hidden)', async () => {
    seed('default-active');
    seed('default-archived');
    db.setPageArchived('default-archived', true);

    const { status, data } = await api('GET', '/api/pages');
    assert.equal(status, 200);
    const slugs = (data as Array<{ slug: string }>).map((p) => p.slug);
    assert.ok(slugs.includes('default-active'));
    assert.ok(!slugs.includes('default-archived'), 'archived page must not appear in default listing');
  });

  it('GET /api/pages?archived=true returns only archived pages', async () => {
    seed('q-active');
    seed('q-archived');
    db.setPageArchived('q-archived', true);

    const { status, data } = await api('GET', '/api/pages?archived=true');
    assert.equal(status, 200);
    const pages = data as Array<{ slug: string; archived: boolean }>;
    const slugs = pages.map((p) => p.slug);
    assert.ok(slugs.includes('q-archived'));
    assert.ok(!slugs.includes('q-active'));
    assert.ok(pages.every((p) => p.archived === true), 'all returned pages must have archived=true');
  });

  it('POST /api/pages/:slug/archive with {archived:true} flips the flag', async () => {
    seed('to-flip');
    const { status, data } = await api('POST', '/api/pages/to-flip/archive', { archived: true });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).ok, true);
    assert.equal((data as Record<string, unknown>).slug, 'to-flip');
    assert.equal((data as Record<string, unknown>).archived, true);
    assert.equal(db.getPage('to-flip')!.archived, true);
  });

  it('POST /api/pages/:slug/archive with no body defaults to archive=true', async () => {
    seed('default-true');
    const { status, data } = await api('POST', '/api/pages/default-true/archive', {});
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).archived, true);
    assert.equal(db.getPage('default-true')!.archived, true);
  });

  it('POST /api/pages/:slug/archive with {archived:false} unarchives', async () => {
    seed('to-unarchive');
    db.setPageArchived('to-unarchive', true);
    assert.equal(db.getPage('to-unarchive')!.archived, true);

    const { status, data } = await api('POST', '/api/pages/to-unarchive/archive', { archived: false });
    assert.equal(status, 200);
    assert.equal((data as Record<string, unknown>).archived, false);
    assert.equal(db.getPage('to-unarchive')!.archived, false);
  });

  it('POST /api/pages/:slug/archive returns 404 for an unknown slug', async () => {
    const { status, data } = await api('POST', '/api/pages/no-such-slug/archive', { archived: true });
    assert.equal(status, 404);
    assert.match((data as { error: string }).error, /not found/i);
  });

  it('archive then list: archived page disappears from default GET /api/pages', async () => {
    seed('hide-after-archive');
    const { data: before } = await api('GET', '/api/pages');
    const slugsBefore = (before as Array<{ slug: string }>).map((p) => p.slug);
    assert.ok(slugsBefore.includes('hide-after-archive'));

    await api('POST', '/api/pages/hide-after-archive/archive', { archived: true });

    const { data: after } = await api('GET', '/api/pages');
    const slugsAfter = (after as Array<{ slug: string }>).map((p) => p.slug);
    assert.ok(!slugsAfter.includes('hide-after-archive'), 'archived page should be hidden from active listing');
  });

  it('unarchive: archived page re-appears in default GET /api/pages', async () => {
    seed('show-after-unarchive');
    await api('POST', '/api/pages/show-after-unarchive/archive', { archived: true });
    const { data: hidden } = await api('GET', '/api/pages');
    assert.ok(!(hidden as Array<{ slug: string }>).map((p) => p.slug).includes('show-after-unarchive'));

    await api('POST', '/api/pages/show-after-unarchive/archive', { archived: false });
    const { data: shown } = await api('GET', '/api/pages');
    assert.ok((shown as Array<{ slug: string }>).map((p) => p.slug).includes('show-after-unarchive'));
  });

  it('archive does NOT touch the page files on disk (reversible)', async () => {
    const pagesDir = join(tmpDir, 'pages');
    const slug = 'files-preserved';
    seed(slug);
    const slugDir = join(pagesDir, slug);
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(join(slugDir, 'index.md'), '# preserved\n');

    await api('POST', `/api/pages/${slug}/archive`, { archived: true });

    assert.ok(existsSync(join(slugDir, 'index.md')), 'page files must not be removed on archive');
    await api('POST', `/api/pages/${slug}/archive`, { archived: false });
    assert.ok(existsSync(join(slugDir, 'index.md')), 'page files must not be removed on unarchive either');
  });
});

describe('API Routes — /api/notify (H1: delivery receipts)', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  /** Captures (token, chatId, text, notifyId) for every TelegramDispatcher.send call. */
  let sendCalls: Array<{ token: string; chatId: string; text: string; notifyId: string | undefined }>;
  /** Controls what every TelegramDispatcher.send call returns. */
  let sendReturnsOk: boolean;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-notify-test-'));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();
    sendCalls = [];
    sendReturnsOk = true;

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: {
        startPolling: () => {},
        stopPolling: () => {},
        send: async (token: string, chatId: string, text: string, notifyId?: string) => {
          sendCalls.push({ token, chatId, text, notifyId });
          return sendReturnsOk;
        },
      } as unknown as TelegramDispatcher,
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    sendCalls = [];
    sendReturnsOk = true;
    // Each test starts from a clean destination list so attempted/sent counts
    // assert on a known state rather than the running total across the suite.
    for (const d of db.listDestinations()) {
      db.deleteDestination(d.name);
    }
  });

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(`http://localhost:${port}${path}`, init);
    const data = await resp.json();
    return { status: resp.status, data };
  }

  it('returns 400 when message is missing', async () => {
    const { status, data } = await api('POST', '/api/notify', { agent: 'brain' });
    assert.equal(status, 400);
    assert.match(String(data.error), /message required/);
  });

  it('returns notifyId, attempted, and sent in the response body', async () => {
    // Seed a single enabled telegram destination.
    db.createDestination({ name: 'notify-tg-1', type: 'telegram', config: { botToken: 't', chatId: '42' } });

    const { status, data } = await api('POST', '/api/notify', { message: 'hello', agent: 'brain' });

    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.attempted, 1);
    assert.equal(data.sent, 1);
    assert.ok(typeof data.notifyId === 'string' && data.notifyId.length > 0, 'notifyId must be a non-empty string');
    // UUID v4 shape (8-4-4-4-12 hex). The exact version isn't load-bearing; we
    // just want a stable, unique-enough correlator that downstream logs can grep.
    assert.match(data.notifyId, /^[0-9a-f-]{36}$/);
  });

  it('passes notifyId through to TelegramDispatcher.send', async () => {
    db.createDestination({ name: 'notify-tg-2', type: 'telegram', config: { botToken: 't2', chatId: '43' } });

    const { data } = await api('POST', '/api/notify', { message: 'thread me', agent: 'brain' });

    const sendCall = sendCalls.find(c => c.chatId === '43');
    assert.ok(sendCall, 'TelegramDispatcher.send should have been invoked for the seeded destination');
    assert.equal(sendCall.notifyId, data.notifyId, 'notifyId in send() call must match the one in the response');
    assert.equal(sendCall.text, '[brain] thread me', 'text must include the agent prefix');
  });

  it('counts dropped destinations when send returns false (visibility, not retry)', async () => {
    db.createDestination({ name: 'notify-tg-3', type: 'telegram', config: { botToken: 't3', chatId: '44' } });
    sendReturnsOk = false;

    const { status, data } = await api('POST', '/api/notify', { message: 'will fail' });

    assert.equal(status, 200, 'endpoint always returns 200 — visibility is via the body, not status');
    assert.equal(data.attempted, 1);
    assert.equal(data.sent, 0, 'failed send must not be counted as delivered');
    assert.ok(data.notifyId, 'notifyId must be returned even on full-drop');
  });

  it('issues a fresh notifyId per request', async () => {
    db.createDestination({ name: 'notify-tg-4', type: 'telegram', config: { botToken: 't4', chatId: '45' } });

    const a = await api('POST', '/api/notify', { message: 'first' });
    const b = await api('POST', '/api/notify', { message: 'second' });

    assert.notEqual(a.data.notifyId, b.data.notifyId, 'two distinct calls must get two distinct notifyIds');
  });

  describe('afterReply (no second copy to a chat the reply already reached)', () => {
    beforeEach(() => { _resetTelegramRoutes(); });
    after(() => { _resetTelegramRoutes(); });

    it('skips the destination the reply auto-forwarded to', async () => {
      db.createDestination({ name: 'notify-tg-5', type: 'telegram', config: { botToken: 't5', chatId: '46' } });
      recordTelegramInbound('tl', 'notify-tg-5', '46');

      const { data } = await api('POST', '/api/notify', { message: 'once', agent: 'tl', afterReply: true });

      assert.equal(sendCalls.length, 0);
      assert.equal(data.attempted, 0);
    });

    it('sends when the agent has no active route', async () => {
      db.createDestination({ name: 'notify-tg-8', type: 'telegram', config: { botToken: 't8', chatId: '49' } });

      await api('POST', '/api/notify', { message: 'hi', agent: 'tl', afterReply: true });

      assert.equal(sendCalls.length, 1);
    });

    it('sends without afterReply even when a route is active (notify on a message to another agent)', async () => {
      db.createDestination({ name: 'notify-tg-9', type: 'telegram', config: { botToken: 't9', chatId: '50' } });
      recordTelegramInbound('tl', 'notify-tg-9', '50');

      await api('POST', '/api/notify', { message: 'hi', agent: 'tl' });

      assert.equal(sendCalls.length, 1);
    });

    it('sends when the active route belongs to a different agent', async () => {
      db.createDestination({ name: 'notify-tg-10', type: 'telegram', config: { botToken: 't10', chatId: '51' } });
      recordTelegramInbound('sfcc', 'notify-tg-10', '51');

      await api('POST', '/api/notify', { message: 'hi', agent: 'tl', afterReply: true });

      assert.equal(sendCalls.length, 1);
    });
  });
});

describe('API Routes — /scratch (R: render-only endpoint)', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let projectA: string;
  let projectB: string;
  let projectC: string;
  let prevProjectRenderRoots: string | undefined;
  /** Set to non-null to enable auth-required mode in the test server. */
  let testSecret: string | null;

  before(async () => {
    // realpathSync the tmpdir for the same macOS symlink reason as the V2 cleanup.
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-scratch-test-')));
    projectA = join(tmpDir, 'project-a');
    projectB = join(tmpDir, 'project-b');
    projectC = join(tmpDir, 'project-c');
    mkdirSync(join(projectA, 'scratch', 'sub'), { recursive: true });
    mkdirSync(join(projectB, 'scratch'), { recursive: true });
    // project-c models the monorepo layout (project-a/retail-react-app/scratch).
    // Has both a top-level scratch dir and a nested one inside `subapp/`.
    mkdirSync(join(projectC, 'scratch'), { recursive: true });
    mkdirSync(join(projectC, 'subapp', 'scratch', 'pr-1500-review'), { recursive: true });
    mkdirSync(join(projectC, 'unrelated-dir'), { recursive: true });

    // Seed: project-a has two markdown files (one nested), project-b has one.
    writeFileSync(join(projectA, 'scratch', 'top.md'), '# Top\nProject A top-level note.');
    writeFileSync(join(projectA, 'scratch', 'sub', 'deep.md'), '# Deep\nProject A nested note.');
    writeFileSync(join(projectB, 'scratch', 'b.md'), '# B\nProject B note.');
    // project-c: top-level + nested-scratch layout for the discoverScratchRoots path.
    writeFileSync(join(projectC, 'scratch', 'c-top.md'), '# C-Top\nProject C top-level note.');
    writeFileSync(join(projectC, 'subapp', 'scratch', 'nested.md'), '# Nested\nProject C nested-scratch note.');
    writeFileSync(join(projectC, 'subapp', 'scratch', 'pr-1500-review', 'comments.md'), '# PR-1500\nReview comments.');
    // Unrelated subdir without its own scratch must not be scanned.
    writeFileSync(join(projectC, 'unrelated-dir', 'should-not-appear.md'), '# Hidden\nShould never appear.');
    // Non-markdown file should be invisible to the index and rejected by render.
    writeFileSync(join(projectA, 'scratch', 'secret.txt'), 'should not appear');

    // Persona-discovery directory — attribution heuristic reads this at request
    // time via getKnownPersonas(). Seed `prev` so the pr-NNNN attribution rule
    // ("dir matching pr-NNNN-* → prev") fires under test.
    const personasFixtureDir = join(tmpDir, 'personas');
    mkdirSync(personasFixtureDir, { recursive: true });
    writeFileSync(join(personasFixtureDir, 'prev.md'), '---\nengine: claude\n---\n');
    process.env['PERSONAS_DIR'] = personasFixtureDir;

    prevProjectRenderRoots = process.env['PROJECT_RENDER_ROOTS'];
    process.env['PROJECT_RENDER_ROOTS'] = `${projectA},${projectB},${projectC}`;
    testSecret = null; // dev mode by default; per-test can flip via setSecret()

    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    // The router reads orchestratorSecret from the ctx at construction time,
    // but the authorize() helper called inside our handler re-reads it from
    // ctx each request — so we mutate ctx.orchestratorSecret via a getter.
    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      get orchestratorSecret() { return testSecret; },
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    } as RouteContext;

    const router = createRouter(ctx);
    await scratchIndexerState.create!(db, { log: () => {} }).runOnce();
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    if (prevProjectRenderRoots !== undefined) {
      process.env['PROJECT_RENDER_ROOTS'] = prevProjectRenderRoots;
    } else {
      delete process.env['PROJECT_RENDER_ROOTS'];
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    testSecret = null;
  });

  async function getHtml(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    const resp = await fetch(`http://localhost:${port}${path}`, { method: 'GET', headers });
    return { status: resp.status, body: await resp.text() };
  }

  async function getJson(path: string, headers: Record<string, string> = {}): Promise<{ status: number; data: any }> {
    const resp = await fetch(`http://localhost:${port}${path}`, { method: 'GET', headers });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  }

  it('GET /scratch renders a light shell and /api/scratch/list pages the files', async () => {
    const { status, body } = await getHtml('/scratch');
    assert.equal(status, 200);
    assert.match(body, /Total: 6 files across 3 projects/);
    assert.match(body, /Latest 10/);
    assert.match(body, /id="q"/);
    const { data } = await getJson('/api/scratch/list?limit=200');
    const hrefs = data.items.map((i: any) => i.href);
    assert.deepEqual([...hrefs].sort(), [
      '/scratch/project-a/sub/deep.md', '/scratch/project-a/top.md', '/scratch/project-b/b.md',
      '/scratch/project-c/c-top.md', '/scratch/project-c/subapp/nested.md', '/scratch/project-c/subapp/pr-1500-review/comments.md',
    ]);
    assert.equal(data.total, 6);
    // Non-markdown sibling must not appear in the index.
    assert.ok(!JSON.stringify(data).includes('secret.txt'), 'non-.md files must not be listed');
  });

  it('GET /scratch/:project/:path+ renders a .md file as HTML', async () => {
    const { status, body } = await getHtml('/scratch/project-a/top.md');
    assert.equal(status, 200);
    assert.match(body, /Project A top-level note/);
    // Should be wrapped in the markdown-page HTML shell.
    assert.match(body, /<!DOCTYPE html>/);
  });

  it('GET /scratch/:project/:path+ resolves nested paths', async () => {
    const { status, body } = await getHtml('/scratch/project-a/sub/deep.md');
    assert.equal(status, 200);
    assert.match(body, /Project A nested note/);
  });

  it('returns 404 for an unknown project', async () => {
    const { status, data } = await getJson('/scratch/no-such-project/whatever.md');
    assert.equal(status, 404);
    assert.match(String(data.error), /Unknown project/);
  });

  it('returns 404 when the file does not exist', async () => {
    const { status, data } = await getJson('/scratch/project-a/does-not-exist.md');
    assert.equal(status, 404);
    assert.match(String(data.error), /File not found/);
  });

  it('returns 400 for non-.md files', async () => {
    const { status, data } = await getJson('/scratch/project-a/secret.txt');
    assert.equal(status, 400);
    assert.match(String(data.error), /Only \.md files/);
  });

  it('rejects path traversal at the URL level (..) — normalizes off-route', async () => {
    // Both `..` and URL-encoded `%2e%2e` get folded by Node's URL parser before
    // reaching the route, so the request lands on a path that either doesn't
    // match `/scratch/:project/:path+` (→ 404) or matches with a different
    // project segment whose path component fails the `.md` check (→ 400).
    // Either way the server never serves `/etc/passwd` via this route. The
    // explicit `relPath.includes('..')` guard in resolveScratchFile is
    // defense-in-depth for unusual clients that don't normalize at the URL layer.
    const { status } = await getJson('/scratch/project-a/../../../etc/passwd');
    assert.ok(status === 400 || status === 404, `expected traversal to be rejected (400 or 404), got ${status}`);
  });

  it('rejects symlink escape (file is a symlink to outside the project scratch dir)', async () => {
    // Create a symlink inside scratch that points at a file outside the project.
    const outside = join(tmpDir, 'outside.md');
    writeFileSync(outside, '# OUTSIDE\nSensitive content that should not be reachable.');
    const linkPath = join(projectA, 'scratch', 'escape.md');
    // symlinkSync may fail in restricted filesystems — guard with try/catch.
    try {
      const { symlinkSync } = await import('node:fs');
      symlinkSync(outside, linkPath);
    } catch {
      // Skip the assertion path if symlinks can't be created in this env.
      return;
    }

    const { status, data } = await getJson('/scratch/project-a/escape.md');
    assert.equal(status, 400);
    assert.match(String(data.error), /escapes project scratch dir/);
  });

  it('returns 401 when secret is set and no auth header is provided', async () => {
    testSecret = 'shh';
    const { status } = await getJson('/scratch');
    assert.equal(status, 401);
  });

  it('returns 401 when secret is set and the wrong bearer is provided', async () => {
    testSecret = 'shh';
    const { status } = await getJson('/scratch', { authorization: 'Bearer wrong' });
    assert.equal(status, 401);
  });

  it('returns 200 when the correct bearer is provided', async () => {
    testSecret = 'correct-token';
    const { status } = await getHtml('/scratch', { authorization: 'Bearer correct-token' });
    assert.equal(status, 200);
  });

  it('returns 200 when the correct token is provided via conductor_token cookie', async () => {
    // The dashboard mirrors its bearer token into a cookie so browser-direct
    // navigation (e.g. clicking the Scratch header link) works without an
    // Authorization header. authorize() falls back to the cookie when the
    // header is absent.
    testSecret = 'cookie-token';
    const { status } = await getHtml('/scratch', { cookie: 'other=foo; conductor_token=cookie-token; bar=baz' });
    assert.equal(status, 200);
  });

  it('returns 401 when the conductor_token cookie holds the wrong value', async () => {
    testSecret = 'cookie-token';
    const { status } = await getJson('/scratch', { cookie: 'conductor_token=wrong-value' });
    assert.equal(status, 401);
  });

  it('tells a browser to reload the dashboard when a scratch link arrives without auth', async () => {
    // A link click sends Accept: text/html and cannot carry a bearer header, so a
    // missing cookie should explain the fix rather than show raw JSON.
    testSecret = 'shh';
    for (const path of ['/scratch', '/scratch/project-a/top.md']) {
      const { status, body } = await getHtml(path, { accept: 'text/html,application/xhtml+xml' });
      assert.equal(status, 401, path);
      assert.match(body, /reload the dashboard/i, path);
      assert.match(body, /href="\/dashboard"/, path);
    }
  });

  it('still answers API clients with JSON when scratch auth is missing', async () => {
    testSecret = 'shh';
    const { status, data } = await getJson('/scratch', { accept: 'application/json' });
    assert.equal(status, 401);
    assert.equal(data.error, 'Unauthorized');
  });

  it('returns 401 on the per-file route when secret is set and no auth header is provided', async () => {
    testSecret = 'shh';
    const { status } = await getJson('/scratch/project-a/top.md');
    assert.equal(status, 401);
  });

  it('renders a friendly empty-state when PROJECT_RENDER_ROOTS is empty', async () => {
    delete process.env['PROJECT_RENDER_ROOTS'];
    try {
      const { status, body } = await getHtml('/scratch');
      assert.equal(status, 200);
      assert.match(body, /No projects are configured/);
    } finally {
      process.env['PROJECT_RENDER_ROOTS'] = `${projectA},${projectB},${projectC}`;
    }
  });

  // ── nested-scratch discovery (monorepo layouts like project-a/retail-react-app/scratch) ──

  it('the list API surfaces nested-scratch files with the subdir as a URL prefix', async () => {
    const { status, data } = await getJson('/api/scratch/list?limit=200');
    assert.equal(status, 200);
    const paths: string[] = data.items.map((i: any) => i.path);
    // Top-level project-c file still appears at the bare path.
    assert.ok(paths.includes('project-c/c-top.md'));
    // Nested file appears with the `subapp/` prefix, NOT `subapp/scratch/`
    // (the inner `scratch/` is implicit; the discoverScratchRoots root strips it).
    assert.ok(paths.includes('project-c/subapp/nested.md'));
    assert.ok(paths.includes('project-c/subapp/pr-1500-review/comments.md'));
    // Sibling dir without its own scratch/ must not be scanned.
    assert.ok(!paths.some((p) => p.includes('should-not-appear')), 'subdir without scratch/ must not be walked');
  });

  it('GET /scratch/:project/subapp/<file> renders a nested-scratch .md file', async () => {
    const { status, body } = await getHtml('/scratch/project-c/subapp/nested.md');
    assert.equal(status, 200);
    assert.match(body, /Project C nested-scratch note/);
  });

  it('GET /scratch/:project/subapp/<deep>/<file> resolves deep paths under nested scratch', async () => {
    const { status, body } = await getHtml('/scratch/project-c/subapp/pr-1500-review/comments.md');
    assert.equal(status, 200);
    assert.match(body, /Review comments/);
  });

  it('returns 404 for a nested-scratch path under a subdir that has no scratch/ child', async () => {
    const { status, data } = await getJson('/scratch/project-c/unrelated-dir/should-not-appear.md');
    assert.equal(status, 404);
    assert.match(String(data.error), /File not found/);
  });

  it('attributes pr-NNNN-* nested-scratch dirs to prev (canonical PR-reviewer)', async () => {
    // Not the project-a primary fallback of `pwa`.
    const { data } = await getJson('/api/scratch/list?persona=prev');
    assert.deepEqual(data.items.map((i: any) => i.path), ['project-c/subapp/pr-1500-review/comments.md']);
  });

  it('path-traversal `..` is rejected on nested-scratch URLs too', async () => {
    const { status } = await getJson('/scratch/project-c/subapp/../scratch/c-top.md');
    assert.ok(status === 400 || status === 404, `expected traversal to be rejected, got ${status}`);
  });
});

describe('API Routes — /api/preferences (MM: server-side dashboard prefs)', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;

  before(async () => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-prefs-routes-')));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.rawDb.exec('DELETE FROM preferences');
  });

  it('should return empty object when no preferences are stored', async () => {
    const res = await fetch(`http://localhost:${port}/api/preferences`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {});
  });

  it('should round-trip an object body through PUT then GET', async () => {
    const putRes = await fetch(`http://localhost:${port}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitMode: 'enter', closeKeyboardOnSend: true }),
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.deepEqual(putBody, { submitMode: 'enter', closeKeyboardOnSend: true });

    const getRes = await fetch(`http://localhost:${port}/api/preferences`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.deepEqual(getBody, { submitMode: 'enter', closeKeyboardOnSend: true });
  });

  it('should merge — PUT preserves keys not in the payload', async () => {
    await fetch(`http://localhost:${port}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitMode: 'enter', closeKeyboardOnSend: true }),
    });
    // PUT with only one key — the other should survive.
    await fetch(`http://localhost:${port}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitMode: 'cmd-enter' }),
    });
    const getRes = await fetch(`http://localhost:${port}/api/preferences`);
    const body = await getRes.json();
    assert.deepEqual(body, { submitMode: 'cmd-enter', closeKeyboardOnSend: true });
  });

  it('should reject non-object PUT bodies', async () => {
    for (const bad of ['null', '[]', '"string"', '42']) {
      const res = await fetch(`http://localhost:${port}/api/preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: bad,
      });
      assert.equal(res.status, 400, `bad payload ${bad} should 400`);
    }
  });

  it('should handle nested object values without flattening', async () => {
    await fetch(`http://localhost:${port}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ui: { theme: 'dark', density: 'compact' }, voice: { wake: 'hey-conductor' } }),
    });
    const getRes = await fetch(`http://localhost:${port}/api/preferences`);
    const body = await getRes.json();
    assert.deepEqual(body, { ui: { theme: 'dark', density: 'compact' }, voice: { wake: 'hey-conductor' } });
  });

  it('should delete a specific key via DELETE /api/preferences/:key', async () => {
    await fetch(`http://localhost:${port}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ submitMode: 'enter', closeKeyboardOnSend: true }),
    });
    const delRes = await fetch(`http://localhost:${port}/api/preferences/submitMode`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    const getRes = await fetch(`http://localhost:${port}/api/preferences`);
    const body = await getRes.json();
    assert.deepEqual(body, { closeKeyboardOnSend: true });
  });

  it('should return 404 when deleting a non-existent key', async () => {
    const res = await fetch(`http://localhost:${port}/api/preferences/nonexistent`, { method: 'DELETE' });
    assert.equal(res.status, 404);
  });
});

describe('API Routes — /pages/<slug> base href injection (relative-link fix)', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let pagesDir: string;

  before(async () => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-pages-basehref-')));
    pagesDir = join(tmpDir, 'pages');
    // Seed a bundle with an index.md that links to a sibling file, mirroring
    // the operator's INSTALLER-DESIGN.md case.
    mkdirSync(join(pagesDir, 'sandbox-automation', 'runbooks'), { recursive: true });
    writeFileSync(join(pagesDir, 'sandbox-automation', 'index.md'),
      '# Sandbox automation\n\nSee [INSTALLER-DESIGN.md](INSTALLER-DESIGN.md) and [runbook](runbooks/foo.md).');
    writeFileSync(join(pagesDir, 'sandbox-automation', 'INSTALLER-DESIGN.md'),
      '# Installer design\n\nDesign content.');
    writeFileSync(join(pagesDir, 'sandbox-automation', 'runbooks', 'foo.md'),
      '# Runbook\n\nWith a relative link to [sibling](bar.md).');

    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir,
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should inject <base href="/pages/<slug>/"> when serving a bundle index.md', async () => {
    const res = await fetch(`http://localhost:${port}/pages/sandbox-automation`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /<base href="\/pages\/sandbox-automation\/"/, 'index.md render must include base href with bundle URL + trailing slash');
  });

  it('should inject <base href> matching subdir when serving a nested .md file', async () => {
    const res = await fetch(`http://localhost:${port}/pages/sandbox-automation/runbooks/foo.md`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /<base href="\/pages\/sandbox-automation\/runbooks\/"/, 'nested render must base href against the file dir');
  });

  it('should still serve sibling files correctly via the per-file route (regression check)', async () => {
    const res = await fetch(`http://localhost:${port}/pages/sandbox-automation/INSTALLER-DESIGN.md`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Installer design/);
  });
});

describe('recoverFailedAgents (HH — refuse to heal when CLI gone but pane alive)', () => {
  let db: Database;
  let wss: WebSocketServer;
  let tmpDir: string;
  let proxyCalls: ProxyCommand[];
  /** Set by each test to control proxy responses. */
  let captureResponse: string;
  let hasSessionResponse: boolean;

  // Import recoverFailedAgents from the module under test
  let recoverFailedAgents: (ctx: any, proxyId: string) => Promise<void>;

  before(async () => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-hh-')));
    const mod = await import('./routes.ts');
    recoverFailedAgents = (mod as any).recoverFailedAgents;
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = new Database(join(tmpDir, `test-${Date.now()}-${Math.random()}.db`));
    wss = new WebSocketServer();
    proxyCalls = [];
    captureResponse = '';
    hasSessionResponse = true;
  });

  function makeCtx(): any {
    const proxyDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      proxyCalls.push(command);
      if (command.action === 'has_session') return { ok: true, data: hasSessionResponse };
      if (command.action === 'capture') return { ok: true, data: captureResponse };
      return { ok: true };
    };
    return { db, wss, proxyDispatch, orchestratorHost: 'http://localhost:3000' };
  }

  function seedFailedAgent(name: string, proxyId: string): void {
    db.registerProxy(proxyId, 'tok', 'localhost:3100');
    db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId });
    const a = db.getAgent(name)!;
    db.updateAgentState(name, 'failed', a.version, {
      failedAt: new Date().toISOString(),
      failureReason: 'tmux pane was killed externally',
    });
  }

  it('should heal a failed agent when pane shows live Claude TUI', async () => {
    seedFailedAgent('healthy-tl', 'proxy-x');
    captureResponse = [
      '────────────────────────────── tl ──',
      '❯ ',
      '──────────────────────────────────────',
      '  ~/dev  Opus 4.7  ctx: 12%',
      '  ⏵⏵ bypass permissions on',
    ].join('\n');

    await recoverFailedAgents(makeCtx(), 'proxy-x');

    const after = db.getAgent('healthy-tl');
    assert.equal(after?.state, 'active', 'agent should be healed (state=active)');
    assert.equal(after?.failureReason, null, 'failureReason should clear on heal');
  });

  it('should REFUSE to heal when pane shows bare zsh prompt (HH bug — today\'s tl incident)', async () => {
    seedFailedAgent('dead-tl', 'proxy-x');
    captureResponse = [
      'zsh: bad pattern: [from:',
      "user.name@host-shape dev % [from: dashboard]: 'hi'",
      'zsh: bad pattern: [from:',
      'user.name@host-shape dev %',
    ].join('\n');

    await recoverFailedAgents(makeCtx(), 'proxy-x');

    const after = db.getAgent('dead-tl');
    assert.equal(after?.state, 'failed', 'agent must STAY failed when pane has bare shell prompt');
    assert.match(after?.failureReason ?? '', /tmux pane was killed externally/,
      'original failure reason should be preserved (we did not heal-then-refail)');
  });

  it('should skip agents whose tmux session is no longer alive', async () => {
    seedFailedAgent('vanished', 'proxy-x');
    hasSessionResponse = false;

    await recoverFailedAgents(makeCtx(), 'proxy-x');

    const after = db.getAgent('vanished');
    assert.equal(after?.state, 'failed', 'agent stays failed when no session');
    // capture should NOT have been called since has_session was false
    assert.ok(!proxyCalls.some(c => c.action === 'capture'),
      'capture must not be called when has_session returned false');
  });

  it('should not call proxy at all when no failed agents exist', async () => {
    db.registerProxy('proxy-x', 'tok', 'localhost:3100');
    db.createAgent({ name: 'happy', engine: 'claude', cwd: '/tmp', proxyId: 'proxy-x' });
    // No state change — defaults to void/idle, not failed

    await recoverFailedAgents(makeCtx(), 'proxy-x');

    assert.equal(proxyCalls.length, 0,
      'no proxy calls when there are no failed agents on this proxy');
  });

  it('should only process failed agents on the given proxy', async () => {
    seedFailedAgent('on-x', 'proxy-x');
    seedFailedAgent('on-y', 'proxy-y');
    captureResponse = '  ~/dev  Opus 4.7  ctx: 12%\n  ⏵⏵ bypass permissions on';

    await recoverFailedAgents(makeCtx(), 'proxy-x');

    assert.equal(db.getAgent('on-x')?.state, 'active', 'failed agent on proxy-x healed');
    assert.equal(db.getAgent('on-y')?.state, 'failed', 'failed agent on proxy-y untouched');
  });
});

describe('unwedgeAgent (NN — operator escape hatch for stuck panes)', () => {
  let db: Database;
  let wss: WebSocketServer;
  let tmpDir: string;
  let proxyCalls: ProxyCommand[];
  let hasSessionResponse: boolean;

  let unwedgeAgent: (ctx: any, name: string) => Promise<void>;

  before(async () => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-nn-')));
    const mod = await import('./lifecycle.ts');
    unwedgeAgent = (mod as any).unwedgeAgent;
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = new Database(join(tmpDir, `test-${Date.now()}-${Math.random()}.db`));
    wss = new WebSocketServer();
    proxyCalls = [];
    hasSessionResponse = true;
  });

  function makeCtx(): any {
    const proxyDispatch = async (_proxyId: string, command: ProxyCommand): Promise<ProxyResponse> => {
      proxyCalls.push(command);
      if (command.action === 'has_session') return { ok: true, data: hasSessionResponse };
      return { ok: true };
    };
    const locks = new LockManager(db.rawDb);
    return { db, locks, proxyDispatch, orchestratorHost: 'http://localhost:3000' };
  }

  function seedAgent(name: string): void {
    db.registerProxy('proxy-x', 'tok', 'localhost:3100');
    db.createAgent({ name, engine: 'claude', cwd: '/tmp', proxyId: 'proxy-x' });
  }

  it('should send the canonical 5-keystroke escape sequence to the pane', async () => {
    seedAgent('stuck');

    await unwedgeAgent(makeCtx(), 'stuck');

    const sendKeysCalls = proxyCalls.filter(c => c.action === 'send_keys');
    const keys = sendKeysCalls.map((c: any) => c.keys);
    assert.deepEqual(keys, ['Escape', 'Escape', 'C-c', 'C-c', 'Enter'],
      'sequence must be exactly Esc Esc C-c C-c Enter — empirically proven against Claude rewind dialog + zsh continuation');
  });

  it('should target the agent\'s tmux session by name', async () => {
    seedAgent('stuck');

    await unwedgeAgent(makeCtx(), 'stuck');

    const sendKeysCalls = proxyCalls.filter(c => c.action === 'send_keys');
    assert.ok(sendKeysCalls.every((c: any) => c.sessionName === 'agent-stuck'),
      'all keystrokes must target the agent\'s tmux session');
  });

  it('should refuse when tmux session does not exist (caller should Recover/Recycle)', async () => {
    seedAgent('vanished');
    hasSessionResponse = false;

    await assert.rejects(
      () => unwedgeAgent(makeCtx(), 'vanished'),
      /not found/,
      'unwedge must fail fast if pane is gone — sending keystrokes to nothing is misleading',
    );

    const sendKeysCalls = proxyCalls.filter(c => c.action === 'send_keys');
    assert.equal(sendKeysCalls.length, 0,
      'no send_keys calls should fire when the session check failed');
  });

  it('should not change agent state', async () => {
    seedAgent('healthy');
    const before = db.getAgent('healthy')!;

    await unwedgeAgent(makeCtx(), 'healthy');

    const after = db.getAgent('healthy')!;
    assert.equal(after.state, before.state,
      'unwedge is stateless — does not flip the agent state, no DB writes other than the event log');
  });

  it('should throw on unknown agent', async () => {
    await assert.rejects(
      () => unwedgeAgent(makeCtx(), 'nonexistent'),
      /not found/,
    );
  });

  it('should log an unwedged event with the keystroke list', async () => {
    seedAgent('stuck');

    await unwedgeAgent(makeCtx(), 'stuck');

    const events = db.rawDb.prepare("SELECT event, meta FROM events WHERE agent_name='stuck' AND event='unwedged'").all() as Array<{event: string; meta: string}>;
    assert.equal(events.length, 1, 'one unwedged event logged');
    const meta = JSON.parse(events[0]!.meta);
    assert.deepEqual(meta.keys, ['Escape', 'Escape', 'C-c', 'C-c', 'Enter']);
  });
});

describe('POST /api/dashboard/reply auto-forwards to Telegram when route active', () => {
  let server: Server;
  let db: Database;
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let telegramSends: Array<{ botToken: string; chatId: string; text: string }>;
  let telegramRouting: typeof import('./telegram-routing.ts');

  before(async () => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentic-tg-fwd-')));
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();
    telegramSends = [];

    telegramRouting = await import('./telegram-routing.ts');

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const recordingTelegramDispatcher = {
      send: async (botToken: string, chatId: string, text: string) => {
        telegramSends.push({ botToken, chatId, text });
        return true;
      },
    } as any;

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: recordingTelegramDispatcher,
      pagesDir: join(tmpDir, 'pages'),
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });

    // Seed a telegram destination
    db.createDestination({ name: 'cmCollab', type: 'telegram', config: { botToken: 'fake-token', chatId: '999', defaultAgent: 'tl' } });
    db.createAgent({ name: 'tl', engine: 'claude', cwd: '/tmp', proxyId: 'p1' });
    db.registerProxy('p1', 'tok', 'localhost:3100');
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    telegramSends = [];
    telegramRouting._resetTelegramRoutes();
  });

  async function dashboardReply(agent: string, message: string, topic = 'telegram'): Promise<{ status: number }> {
    const res = await fetch(`http://localhost:${port}/api/dashboard/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, message, topic }),
    });
    return { status: res.status };
  }

  it('should NOT auto-forward when there is no active Telegram route', async () => {
    const { status } = await dashboardReply('tl', 'no remote context — should stay dashboard-only');
    assert.equal(status, 200);
    // Tiny wait — fire-and-forget could race
    await new Promise(r => setTimeout(r, 50));
    assert.equal(telegramSends.length, 0, 'no Telegram send without an active route');
  });

  it('should auto-forward to Telegram when a route is active for this agent', async () => {
    telegramRouting.recordTelegramInbound('tl', 'cmCollab', '999');
    const { status } = await dashboardReply('tl', 'reply that should land on Telegram');
    assert.equal(status, 200);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(telegramSends.length, 1, 'one Telegram send fired');
    assert.equal(telegramSends[0]?.chatId, '999');
    assert.match(telegramSends[0]?.text ?? '', /\[tl\] reply that should land on Telegram/);
  });

  it('should NOT forward when only OTHER agents have routes (per-agent isolation)', async () => {
    telegramRouting.recordTelegramInbound('sfcc', 'cmCollab', '999');
    const { status } = await dashboardReply('tl', 'tl reply with sfcc on remote');
    assert.equal(status, 200);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(telegramSends.length, 0, 'tl reply must not leak to sfcc\'s route');
  });

  it('should not forward when the destination is disabled', async () => {
    telegramRouting.recordTelegramInbound('tl', 'cmCollab', '999');
    db.updateDestination('cmCollab', { enabled: false });
    try {
      const { status } = await dashboardReply('tl', 'should be blocked');
      assert.equal(status, 200);
      await new Promise(r => setTimeout(r, 50));
      assert.equal(telegramSends.length, 0, 'disabled destinations must not receive auto-forwards');
    } finally {
      db.updateDestination('cmCollab', { enabled: true });
    }
  });
});

/**
 * AppleDouble / macOS sidecar guards on the pages surface.
 *
 * `._foo.md` is a binary AppleDouble resource fork whose name ends in `.md`,
 * so any `*.md` glob picks it up. Handing one to `renderMarkdown` pins the
 * event loop and wedges the whole orchestrator (HTTP stops, CPU 100%, log
 * silence). A sweep on 2026-08-06 found 655 such files across 212 published
 * bundles — 194 of them `._index.md` — every one a latent wedge trigger.
 *
 * Each serving test carries an explicit timeout so a regression surfaces as a
 * failed assertion rather than a hung suite.
 */
describe('routes: pages AppleDouble guards', () => {
  let db: Database;
  let wss: WebSocketServer;
  let server: Server;
  let port: number;
  let tmpDir: string;
  let pagesDir: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentic-pages-appledouble-'));
    pagesDir = join(tmpDir, 'pages');
    db = new Database(join(tmpDir, 'test.db'));
    wss = new WebSocketServer();

    const mockProxyDispatch = async (_proxyId: string, _command: ProxyCommand): Promise<ProxyResponse> => ({ ok: true });
    const locks = new LockManager(db.rawDb);

    const ctx: RouteContext = {
      db,
      wss,
      locks,
      proxyDispatch: mockProxyDispatch,
      getDashboardHtml: () => '<html></html>',
      orchestratorHost: 'http://localhost:3000',
      orchestratorSecret: null,
      messageDispatcher: makeTestDispatcher(db, locks, mockProxyDispatch),
      usagePoller: { getUsageData: () => ({}), pollNow: async () => {} } as any,
      voiceEnabled: false,
      accountStore: new AccountStore({ accountsDir: join(tmpDir, 'accounts'), agentHomesDir: join(tmpDir, 'agent-homes'), skipAutoRegister: true }),
      telegramDispatcher: makeStubTelegramDispatcher(),
      pagesDir,
      storesDir: join(tmpDir, 'stores'),
      filesDir: join(tmpDir, 'files'),
    };

    const router = createRouter(ctx);
    server = createServer(async (req, res) => { await router(req, res); });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(() => {
    wss.close();
    server.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A minimal AppleDouble header — the byte shape that wedges the renderer. */
  const APPLEDOUBLE = Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00, 0x4d, 0x61, 0x63, 0x20, 0x4f, 0x53, 0x20, 0x58]);

  it('should prune ._* and .DS_Store from an extracted bundle, recursively', () => {
    const d = join(tmpDir, 'prune-target');
    mkdirSync(join(d, 'nested'), { recursive: true });
    writeFileSync(join(d, 'index.md'), '# real page\n');
    writeFileSync(join(d, '._index.md'), APPLEDOUBLE);
    writeFileSync(join(d, '.DS_Store'), Buffer.from([0x00, 0x01]));
    writeFileSync(join(d, 'nested', 'notes.md'), '# nested\n');
    writeFileSync(join(d, 'nested', '._notes.md'), APPLEDOUBLE);

    const removed = pruneJunkFiles(d);

    assert.equal(removed, 3, 'must remove both sidecars and the .DS_Store');
    assert.ok(existsSync(join(d, 'index.md')), 'real index.md must survive');
    assert.ok(existsSync(join(d, 'nested', 'notes.md')), 'nested real file must survive');
    assert.ok(!existsSync(join(d, '._index.md')));
    assert.ok(!existsSync(join(d, '.DS_Store')));
    assert.ok(!existsSync(join(d, 'nested', '._notes.md')), 'must recurse into subdirectories');
  });

  it('should classify sidecar names without touching ordinary dotfiles', () => {
    assert.ok(isJunkFile('._index.md'));
    assert.ok(isJunkFile('.DS_Store'));
    assert.ok(!isJunkFile('index.md'));
    assert.ok(!isJunkFile('.gitignore'), 'ordinary dotfiles are not sidecars');
  });

  it('should reject a single-file upload named ._something', async () => {
    const resp = await fetch(`http://localhost:${port}/api/pages?slug=single-junk&filename=._index.md`, { method: 'POST', body: APPLEDOUBLE });
    assert.equal(resp.status, 400);
    assert.ok(!existsSync(join(pagesDir, 'single-junk', '._index.md')));
  });

  it('should not render ._index.md when it is the only file in a bundle', { timeout: 5000 }, async () => {
    mkdirSync(join(pagesDir, 'only-junk'), { recursive: true });
    writeFileSync(join(pagesDir, 'only-junk', '._index.md'), APPLEDOUBLE);
    const resp = await fetch(`http://localhost:${port}/pages/only-junk`);
    const body = await resp.text();
    // The bundle has no servable file, so an empty listing is the correct
    // outcome. What matters is that the sidecar was never fed to the renderer:
    // the response returns promptly and mentions neither the junk filename nor
    // its contents.
    assert.ok(!body.includes('._index.md'), 'sidecar must not appear in output');
    assert.ok(!body.includes('Mac OS'), 'AppleDouble contents must not be rendered');
  });

  it('should 404 a ._*.md file requested directly by subpath', { timeout: 5000 }, async () => {
    mkdirSync(join(pagesDir, 'subpath-junk'), { recursive: true });
    writeFileSync(join(pagesDir, 'subpath-junk', 'index.md'), '# real\n');
    writeFileSync(join(pagesDir, 'subpath-junk', '._index.md'), APPLEDOUBLE);
    const resp = await fetch(`http://localhost:${port}/pages/subpath-junk/._index.md`);
    await resp.text();
    assert.equal(resp.status, 404);
  });

  it('should still serve a normal single-file bundle alongside a sidecar', { timeout: 5000 }, async () => {
    mkdirSync(join(pagesDir, 'mixed'), { recursive: true });
    writeFileSync(join(pagesDir, 'mixed', 'index.md'), '# hello world\n');
    writeFileSync(join(pagesDir, 'mixed', '._index.md'), APPLEDOUBLE);
    const resp = await fetch(`http://localhost:${port}/pages/mixed`);
    const html = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(html.includes('hello world'), 'real index.md must still render');
  });
});
