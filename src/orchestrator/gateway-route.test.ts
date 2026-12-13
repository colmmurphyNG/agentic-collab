import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  applyRoute, gatewayConfigured, hostConfigDir, isAgentRoute, materialiseGatewaySettings, modelFamily,
  rewriteForGateway, routeLaunchEnv, routeModels, seatSettingsPath,
} from './gateway-route.ts';

// The shape of a real persona resume line, with the seat settings file and a pinned model.
const SEAT_CMD = 'claude --resume $SESSION_ID --dangerously-skip-permissions --model claude-haiku-4-5 $ADD_DIR_FLAGS --settings /cfg/agent-plugin-settings.json --append-system-prompt-file $PERSONA_PROMPT_FILEPATH';

describe('modelFamily', () => {
  it('maps model ids to their family alias', () => {
    assert.equal(modelFamily('claude-opus-5-5[1m]'), 'opus');
    assert.equal(modelFamily('claude-sonnet-5'), 'sonnet');
    assert.equal(modelFamily('claude-haiku-4-5'), 'haiku');
    assert.equal(modelFamily('opus'), 'opus');
  });

  it('returns null for an id with no known family', () => {
    assert.equal(modelFamily('gpt-5.4'), null);
  });
});

describe('isAgentRoute', () => {
  it('accepts only seat, gateway and openrouter', () => {
    assert.equal(isAgentRoute('seat'), true);
    assert.equal(isAgentRoute('gateway'), true);
    assert.equal(isAgentRoute('openrouter'), true);
    assert.equal(isAgentRoute('bedrock'), false);
    assert.equal(isAgentRoute(undefined), false);
  });
});

describe('seatSettingsPath', () => {
  it('reads bare and quoted values', () => {
    assert.equal(seatSettingsPath(SEAT_CMD), '/cfg/agent-plugin-settings.json');
    assert.equal(seatSettingsPath("claude --settings '/a b/s.json' -p x"), '/a b/s.json');
  });

  it('returns null when there is no --settings flag', () => {
    assert.equal(seatSettingsPath('claude --model opus'), null);
  });
});

describe('rewriteForGateway', () => {
  it('swaps the settings file and the model, and keeps everything else', () => {
    const out = rewriteForGateway(SEAT_CMD, '/cfg/gateway-settings/drone.json');
    assert.equal(
      out,
      "claude --resume $SESSION_ID --dangerously-skip-permissions --model haiku $ADD_DIR_FLAGS --settings '/cfg/gateway-settings/drone.json' --append-system-prompt-file $PERSONA_PROMPT_FILEPATH",
    );
  });

  it('adds --settings right after claude when the command has none', () => {
    assert.equal(
      rewriteForGateway('claude --model opus --effort max', '/g.json'),
      "claude --settings '/g.json' --model opus --effort max",
    );
  });

  it('leaves a model with no known family alone', () => {
    const out = rewriteForGateway('claude --model custom-model --settings /s.json', '/g.json');
    assert.match(out, /--model custom-model/);
  });

  it('leaves a command that does not launch claude unchanged', () => {
    const cmd = 'codex --model gpt-5.4 --settings /s.json';
    assert.equal(rewriteForGateway(cmd, '/g.json'), cmd);
  });

  it('does not treat a word containing "claude" as the claude command', () => {
    const cmd = 'claude-code-helper --settings /s.json';
    assert.equal(rewriteForGateway(cmd, '/g.json'), cmd);
  });
});

describe('rewriteForGateway with a route model', () => {
  it('adds --model when the launch line has none', () => {
    assert.equal(rewriteForGateway('claude -p x', '/g.json', 'moonshotai/kimi-k2.7-code'), "claude --model 'moonshotai/kimi-k2.7-code' --settings '/g.json' -p x");
  });
});

describe('gateway settings on disk', () => {
  let dir: string;
  let savedConfigDir: string | undefined;
  let savedHostHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gateway-route-'));
    savedConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    savedHostHome = process.env['HOST_HOME'];
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = dir;
    delete process.env['HOST_HOME'];
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    else process.env['AGENTIC_COLLAB_CONFIG_DIR'] = savedConfigDir;
    if (savedHostHome === undefined) delete process.env['HOST_HOME'];
    else process.env['HOST_HOME'] = savedHostHome;
    rmSync(dir, { recursive: true, force: true });
  });

  const overlay = {
    apiKeyHelper: 'python3 /x/gateway-token.py',
    env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-5' },
  };

  it('is not configured, and writes nothing, without an overlay', () => {
    assert.equal(gatewayConfigured(), false);
    assert.equal(materialiseGatewaySettings('drone', SEAT_CMD), null);
    assert.equal(existsSync(join(dir, 'gateway-settings')), false);
  });

  it('is not configured when the overlay is not a JSON object', () => {
    writeFileSync(join(dir, 'gateway-settings.json'), '[1, 2]');
    assert.equal(materialiseGatewaySettings('drone', SEAT_CMD), null);
  });

  it('merges the overlay onto the seat settings file, keeping plugins and seat env', () => {
    writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
    const seatPath = join(dir, 'agent-plugin-settings.json');
    writeFileSync(seatPath, JSON.stringify({ enabledPlugins: { 'a@b': true }, env: { KEEP_ME: '1', ANTHROPIC_BASE_URL: 'seat' } }));

    const out = materialiseGatewaySettings('drone', `claude --settings ${seatPath}`);
    assert.equal(out, join(dir, 'gateway-settings', 'drone.json'));
    const merged = JSON.parse(readFileSync(out!, 'utf-8'));
    assert.deepEqual(merged.enabledPlugins, { 'a@b': true });
    assert.equal(merged.apiKeyHelper, overlay.apiKeyHelper);
    assert.deepEqual(merged.env, { KEEP_ME: '1', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-5' });
    assert.equal(statSync(out!).mode & 0o777, 0o600);
  });

  it('uses the overlay alone when the seat file is outside the config dir', () => {
    writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
    const out = materialiseGatewaySettings('drone', 'claude --settings /elsewhere/s.json');
    const merged = JSON.parse(readFileSync(out!, 'utf-8'));
    assert.deepEqual(merged, overlay);
  });

  it('maps the container config dir to the host one when running in Docker', () => {
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = '/config/agentic-collab';
    process.env['HOST_HOME'] = '/Users/someone';
    assert.equal(hostConfigDir(), '/Users/someone/.config/agentic-collab');
  });

  describe('applyRoute', () => {
    const agent = (route: string | null, engine = 'claude') => ({ name: 'drone', engine, route });

    it('passes seat agents through untouched', () => {
      writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
      assert.equal(applyRoute(agent(null), SEAT_CMD), SEAT_CMD);
    });

    it('rewrites a gateway agent once the gateway is set up', () => {
      writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
      const out = applyRoute(agent('gateway'), SEAT_CMD);
      assert.match(out, new RegExp(`--settings '${join(dir, 'gateway-settings', 'drone.json')}'`));
      assert.match(out, /--model haiku /);
    });

    it('launches a gateway agent on the seat when the gateway is not set up', () => {
      assert.equal(applyRoute(agent('gateway'), SEAT_CMD), SEAT_CMD);
    });

    it('ignores the route for non-claude engines', () => {
      writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
      assert.equal(applyRoute(agent('gateway', 'codex'), SEAT_CMD), SEAT_CMD);
    });

    it('rewrites an openrouter agent from its own overlay, apart from the gateway', () => {
      writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
      const orOverlay = { env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic/claude-haiku-4.5' } };
      writeFileSync(join(dir, 'openrouter-settings.json'), JSON.stringify(orOverlay));
      const out = applyRoute(agent('openrouter'), SEAT_CMD);
      const path = join(dir, 'openrouter-settings', 'drone.json');
      assert.match(out, new RegExp(`--settings '${path}'`));
      assert.match(out, /--model haiku /);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf-8')), orOverlay);
      assert.equal(existsSync(join(dir, 'gateway-settings', 'drone.json')), false);
    });

    it('uses the per-agent route model instead of the family alias, and keeps the models list out of the settings', () => {
      const orOverlay = { models: ['moonshotai/kimi-k2.7-code', '~deepseek/deepseek-flash-latest', 7], env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' } };
      writeFileSync(join(dir, 'openrouter-settings.json'), JSON.stringify(orOverlay));
      assert.deepEqual(routeModels('openrouter'), ['moonshotai/kimi-k2.7-code', '~deepseek/deepseek-flash-latest']);
      assert.deepEqual(routeModels('gateway'), []);

      const out = applyRoute({ name: 'drone', engine: 'claude', route: 'openrouter', routeModel: '~deepseek/deepseek-flash-latest' }, SEAT_CMD);
      assert.match(out, /--model '~deepseek\/deepseek-flash-latest' /);
      assert.doesNotMatch(out, /claude-haiku-4-5|--model haiku/);
      const written = JSON.parse(readFileSync(join(dir, 'openrouter-settings', 'drone.json'), 'utf-8'));
      assert.equal('models' in written, false);
    });

    it('applies agentEnv to the named agent only, after the shared env, and keeps it out of the settings', () => {
      const orOverlay = {
        env: { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', CLAUDE_CODE_SUBAGENT_MODEL: 'anthropic/claude-sonnet-5.5' },
        agentEnv: { 'pwa-3840': { CLAUDE_CODE_SUBAGENT_MODEL: '@preset/kimi-code-cheap', BAD: 7 }, other: 'not-an-object' },
      };
      writeFileSync(join(dir, 'openrouter-settings.json'), JSON.stringify(orOverlay));

      applyRoute({ name: 'pwa-3840', engine: 'claude', route: 'openrouter' }, SEAT_CMD);
      const mine = JSON.parse(readFileSync(join(dir, 'openrouter-settings', 'pwa-3840.json'), 'utf-8'));
      assert.deepEqual(mine.env, { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', CLAUDE_CODE_SUBAGENT_MODEL: '@preset/kimi-code-cheap' });
      assert.equal('agentEnv' in mine, false);

      applyRoute({ name: 'qa', engine: 'claude', route: 'openrouter' }, SEAT_CMD);
      const theirs = JSON.parse(readFileSync(join(dir, 'openrouter-settings', 'qa.json'), 'utf-8'));
      assert.deepEqual(theirs.env, orOverlay.env);
      assert.equal('agentEnv' in theirs, false);

      applyRoute({ name: 'other', engine: 'claude', route: 'openrouter' }, SEAT_CMD);
      const other = JSON.parse(readFileSync(join(dir, 'openrouter-settings', 'other.json'), 'utf-8'));
      assert.deepEqual(other.env, orOverlay.env);
    });

    it('launches an openrouter agent on the seat when only the gateway is set up', () => {
      writeFileSync(join(dir, 'gateway-settings.json'), JSON.stringify(overlay));
      assert.equal(applyRoute(agent('openrouter'), SEAT_CMD), SEAT_CMD);
    });
  });
});

describe('scripts/openrouter-key.sh (apiKeyHelper for the openrouter route)', () => {
  const script = join(import.meta.dirname, '..', '..', 'scripts', 'openrouter-key.sh');
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'or-key-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const run = (envBody: string | null) => {
    const file = join(dir, '.env');
    if (envBody !== null) writeFileSync(file, envBody);
    return spawnSync('bash', [script], { env: { PATH: process.env['PATH'], OPENROUTER_ENV_FILE: file }, encoding: 'utf-8' });
  };

  it('prints only the key, from plain, export and quoted forms', () => {
    for (const body of ['A=1\nOPENROUTER_API_KEY=sk-or-test\nB=2\n', 'export OPENROUTER_API_KEY="sk-or-test"\n', "OPENROUTER_API_KEY='sk-or-test'\r\n"]) {
      const r = run(body);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, 'sk-or-test\n');
    }
  });

  it('fails, without printing anything, when the key or the file is missing', () => {
    for (const body of ['OTHER=1\n', null]) {
      const r = run(body);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout, '');
    }
  });
});

describe('route models with context windows', () => {
  let dir: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'route-window-'));
    savedConfigDir = process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    process.env['AGENTIC_COLLAB_CONFIG_DIR'] = dir;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env['AGENTIC_COLLAB_CONFIG_DIR'];
    else process.env['AGENTIC_COLLAB_CONFIG_DIR'] = savedConfigDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (route: string, models: unknown) => writeFileSync(join(dir, `${route}-settings.json`), JSON.stringify({ models }));
  const WINDOW_ENV = [['CLAUDE_CODE_AUTO_COMPACT_WINDOW', '262144']];

  it('routeModels returns ids for string and object entries and skips invalid ones', () => {
    write('openrouter', ['a/one', { id: 'b/two', window: 262144 }, { id: 'c/three' }, { window: 5 }, { id: '' }, '', 7, null]);
    assert.deepEqual(routeModels('openrouter'), ['a/one', 'b/two', 'c/three']);
  });

  it('routeLaunchEnv returns the compact window for a listed model on an overlay route', () => {
    write('openrouter', ['a/one', { id: 'b/two', window: 262144 }]);
    write('gateway', [{ id: 'b/two', window: 262144 }]);
    assert.deepEqual(routeLaunchEnv({ route: 'openrouter', routeModel: 'b/two' }), WINDOW_ENV);
    assert.deepEqual(routeLaunchEnv({ route: 'gateway', routeModel: 'b/two' }), WINDOW_ENV);
  });

  it('routeLaunchEnv returns nothing for a seat route, no model, or an unlisted model', () => {
    write('openrouter', [{ id: 'b/two', window: 262144 }]);
    assert.deepEqual(routeLaunchEnv({ route: null, routeModel: 'b/two' }), []);
    assert.deepEqual(routeLaunchEnv({ route: 'seat', routeModel: 'b/two' }), []);
    assert.deepEqual(routeLaunchEnv({ route: 'openrouter', routeModel: null }), []);
    assert.deepEqual(routeLaunchEnv({ route: 'openrouter' }), []);
    assert.deepEqual(routeLaunchEnv({ route: 'openrouter', routeModel: 'z/unlisted' }), []);
  });

  it('routeLaunchEnv returns nothing for a string entry or a window that is not a positive integer', () => {
    write('openrouter', ['a/str', { id: 'b/zero', window: 0 }, { id: 'c/neg', window: -5 }, { id: 'd/frac', window: 1.5 }, { id: 'e/text', window: '262144' }, { id: 'f/none' }]);
    for (const m of ['a/str', 'b/zero', 'c/neg', 'd/frac', 'e/text', 'f/none']) {
      assert.deepEqual(routeLaunchEnv({ route: 'openrouter', routeModel: m }), [], m);
    }
  });

  it('routeLaunchEnv returns nothing when the overlay file is missing', () => {
    assert.deepEqual(routeLaunchEnv({ route: 'openrouter', routeModel: 'b/two' }), []);
  });
});
