import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getClientConfigs } from '../server/mcp/http.ts';
import { lookup, parseConfig } from '../server/agent-models/engine/patch.ts';
import { bootstrapDetectedMcpHosts, inspectMcpHostStatuses, shouldAutoConnectMcpOnStartup, setupMcpHost, SUPPORTED_MCP_HOSTS, syncInstalledMcpHosts, uninstallMcpHost } from '../server/mcp/hosts.ts';

test('sync rotates owned 0.1.2 and 0.1.3 HTTP hosts transactionally, leaving foreign entries and stdio alone', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'Studio 配置 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { home: path.join(root, '.opentv'), projectsDir: path.join(root, 'projects'), env: { HOME: root, USERPROFILE: root } };
  const file = (host: string) => path.join(root, host + '.config');
  for (const host of SUPPORTED_MCP_HOSTS) {
    await setupMcpHost({ ...options, host, configFile: file(host), transport: 'http', appVersion: '0.1.3' });
  }
  const stateFile = path.join(options.home, 'install-state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  for (const host of SUPPORTED_MCP_HOSTS) delete state.hosts[host].desktopEndpoint;
  delete state.hosts.claude.entryHash;
  await writeFile(stateFile, JSON.stringify(state));
  const cursor = JSON.parse(await readFile(file('cursor'), 'utf8'));
  cursor.other = 'C:\\Program Files\\Studio';
  await writeFile(file('cursor'), JSON.stringify(cursor));
  const foreign = JSON.stringify({ mcpServers: { opentv: { url: 'https://other.invalid/mcp' } } });
  await writeFile(file('agy'), foreign);
  await setupMcpHost({ ...options, host: 'claude-desktop', transport: 'stdio', configFile: file('claude-desktop') });
  const stdio = await readFile(file('claude-desktop'), 'utf8');
  for (const port of [47891, 47892]) {
    const session = { endpoint: 'http://127.0.0.1:' + port + '/mcp', token: 'fixture-' + port };
    const sync = await syncInstalledMcpHosts({ ...options, session });
    for (const host of ['codex', 'claude', 'cursor', 'opencode', 'hermes']) {
      const format = host === 'codex' ? 'toml' : host === 'hermes' ? 'yaml' : 'json';
      const doc = parseConfig(format, await readFile(file(host), 'utf8'));
      const key = host === 'opencode' ? 'mcp' : format === 'json' ? 'mcpServers' : 'mcp_servers';
      const entry = lookup(doc, [key, 'opentv']);
      assert.equal(lookup(entry, ['url']), session.endpoint, host);
      assert.ok(lookup(entry, [host === 'codex' ? 'http_headers' : 'headers', 'Authorization']) === 'Bearer ' + session.token, host);
      if (process.platform !== 'win32') assert.equal((await stat(file(host))).mode & 0o777, 0o600);
      assert.ok(sync.updatedHosts.includes(host));
    }
    assert.equal(JSON.parse(await readFile(file('cursor'), 'utf8')).other, cursor.other);
    assert.equal(await readFile(file('agy'), 'utf8'), foreign);
    assert.equal(await readFile(file('claude-desktop'), 'utf8'), stdio);
    assert.ok(!(await readFile(stateFile, 'utf8')).includes(session.token));
  }
  await uninstallMcpHost({ ...options, host: 'cursor' });
  assert.deepEqual(JSON.parse(await readFile(file('cursor'), 'utf8')), { other: cursor.other, mcpServers: {} });
});

test('Agent bearers work only on their active turn and stay out of argv', async () => {
  const { Hono } = await import('hono');
  const { mcpSession, registerTurn } = await import('../server/local-auth.ts');
  const { buildLocalCliInvocation, buildAcpMcpServers } = await import('../server/agents/runtime.ts');
  const app = new Hono();
  app.use('/mcp', mcpSession('global'));
  app.get('/mcp', c => c.text('OK'));
  const root = 'http://127.0.0.1:43010/mcp';
  const mcpUrl = root + '?turn=00000000-0000-0000-0000-000000000001';
  const revoke = registerTurn(mcpUrl);
  const opts = { mcpUrl, mode: 'auto' as const, instructions: '', latestUserMsg: '', projectRootDir: '.' };
  const codex = buildLocalCliInvocation({ ...opts, agentId: 'codex' });
  const claude = buildLocalCliInvocation({ ...opts, agentId: 'claude' });
  const token = codex.env.OPENTV_MCP_TOKEN;
  assert.ok(token && token.length >= 43);
  assert.ok(codex.args.some(a => a.includes('bearer_token_env_var')));
  assert.ok(![...codex.args, ...claude.args].join(' ').includes(token));
  assert.ok(claude.args.some(a => a.includes('Bearer ${OPENTV_MCP_TOKEN}')));
  const [acp] = buildAcpMcpServers({ mcpUrl, repoRoot: '.', projectsDir: '.' });
  assert.ok(acp.env.some(e => e.name === 'OPENTV_MCP_TOKEN' && e.value === token));
  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await app.request(mcpUrl, { headers })).status, 200);
  assert.equal((await app.request(root, { headers })).status, 401);
  assert.equal((await app.request(mcpUrl + '2', { headers })).status, 401);
  revoke();
  assert.equal((await app.request(mcpUrl, { headers })).status, 401);
});

test('startup preserves a user-selected local HTTP endpoint, including legacy installs', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'custom-mcp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configFile = path.join(home, 'cursor.json');
  const options = { home, projectsDir: home, configFile, env: { HOME: home, USERPROFILE: home } };
  await setupMcpHost({ ...options, host: 'cursor', transport: 'http', endpoint: 'http://127.0.0.1:49000/mcp' });
  const before = await readFile(configFile, 'utf8');
  const session = { endpoint: 'http://127.0.0.1:42221/mcp', token: 'fixture' };
  const sync = await syncInstalledMcpHosts({ ...options, session });
  assert.deepEqual(sync.updatedHosts, []);
  assert.equal(await readFile(configFile, 'utf8'), before);
});

test('startup rotates only HTTP registrations owned by the active desktop profile', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-profiles-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { home, projectsDir: home, env: { HOME: home, USERPROFILE: home } };
  const session = (profile: 'stable' | 'candidate-test' | 'candidate-prod', port: number) =>
    ({ endpoint: 'http://127.0.0.1:' + port + '/mcp', token: 'fixture-' + port, profile });
  const legacy = path.join(home, 'legacy.json');
  const candidate = path.join(home, 'candidate.json');
  await setupMcpHost({ ...options, transport: 'http', host: 'cursor', configFile: legacy });
  await setupMcpHost({ ...options, transport: 'http', host: 'claude', configFile: candidate, session: session('candidate-test', 43501) });
  const before = await readFile(legacy, 'utf8');
  const rotate = async (current: ReturnType<typeof session>) =>
    (await syncInstalledMcpHosts({ ...options, session: current })).updatedHosts;
  assert.deepEqual(await rotate(session('candidate-prod', 43502)), []);
  assert.deepEqual(await rotate(session('candidate-test', 43503)), ['claude']);
  assert.equal(await readFile(legacy, 'utf8'), before);
  const updated = await readFile(candidate, 'utf8');
  assert.ok(updated.includes('fixture-43503'));
  assert.deepEqual(await rotate(session('stable', 43504)), ['cursor']);
  assert.equal(await readFile(candidate, 'utf8'), updated);
});

test('generic host handoffs use the managed launcher for authenticated Studio without printing secrets', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'generic-mcp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const session = { endpoint: 'http://127.0.0.1:45679/mcp', token: 'fixture-never-print' };
  const options = { home, projectsDir: home, host: 'windsurf', transport: 'http' as const, session };
  const result = await setupMcpHost(options);
  assert.equal(result.transport, 'stdio');
  assert.ok(result.agentRegistration && 'args' in result.agentRegistration.transport);
  assert.deepEqual(result.agentRegistration.transport.args, [result.launcherPath]);
  assert.match(result.notes.join(' '), /\/mcp-hub/);
  assert.ok(!JSON.stringify(result).includes(session.token));
  const custom = await setupMcpHost({ ...options, endpoint: 'http://localhost:42000/mcp' });
  assert.equal(custom.transport, 'http');
});

test('a candidate leaves unrecorded default HTTP entries for stable to adopt', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-adoption-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.codex'));
  const config = path.join(root, '.codex', 'config.toml');
  const original = '[mcp_servers.opentv]\nurl = "http://127.0.0.1:41730/mcp"\n';
  await writeFile(config, original);
  const adopt = (profile: 'candidate-test' | 'stable') => {
    const endpoint = 'http://127.0.0.1:42222/mcp';
    return bootstrapDetectedMcpHosts({
      home: path.join(root, '.opentv'), env: { HOME: root, USERPROFILE: root, PATH: '' },
      endpoint, session: { profile, endpoint, token: 'fixture' }, installSkills: false, applicationsDirs: [],
    });
  };
  assert.ok((await adopt('candidate-test')).skippedConflictHosts.includes('codex'));
  assert.equal(await readFile(config, 'utf8'), original);
  assert.ok((await adopt('stable')).connectedHosts.includes('codex'));
  assert.ok((await readFile(config, 'utf8')).includes('Bearer fixture'));
});

test('an unpackaged desktop with a tracking override cannot adopt stable HTTP hosts', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-dev-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const configFile = path.join(home, 'cursor.json');
  const options = { home, projectsDir: home, env: { HOME: home, USERPROFILE: home } };
  const session = { endpoint: 'http://127.0.0.1:44221/mcp', token: 'fixture' };
  await setupMcpHost({ ...options, configFile, host: 'cursor', transport: 'http', session });
  const before = await readFile(configFile, 'utf8');
  const env = { ...options.env, OPENTV_DESKTOP_APP: '1', OPENTV_DESKTOP_PACKAGED: '0', OPENTV_TRACERT_ENV: 'test' };
  const sync = await syncInstalledMcpHosts({ ...options, env, session: { ...session, endpoint: 'http://127.0.0.1:44222/mcp' } });
  assert.deepEqual(sync.updatedHosts, []);
  assert.equal(await readFile(configFile, 'utf8'), before);
  assert.equal(shouldAutoConnectMcpOnStartup(env), false);
});

test('offline auto setup preserves the migration path for a legacy HTTP registration', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, '.opentv');
  await mkdir(path.join(root, '.codex'));
  const config = path.join(root, '.codex', 'config.toml');
  await writeFile(config, '[mcp_servers.opentv]\nurl = "http://127.0.0.1:41730/mcp"\n');
  const env = { HOME: root, USERPROFILE: root, PATH: '' };
  const setup = await bootstrapDetectedMcpHosts({ home, env, installSkills: false, applicationsDirs: [] });
  assert.ok(setup.connectedHosts.includes('codex'));
  const session = { endpoint: 'http://127.0.0.1:44222/mcp', token: 'fixture' };
  const sync = await syncInstalledMcpHosts({ home, env, session });
  assert.ok(sync.updatedHosts.includes('codex'));
  assert.ok((await readFile(config, 'utf8')).includes('Bearer fixture'));
});

test('HTTP host status checks the active profile, including legacy ports and same-port bearer rotation', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-status-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { home, projectsDir: home, env: { HOME: home, USERPROFILE: home } };
  const session = { endpoint: 'http://127.0.0.1:49123/mcp', token: 'fixture-first' };
  const hosts = ['cursor', 'codex', 'claude', 'hermes', 'opencode'];
  for (const host of hosts) {
    await setupMcpHost({ ...options, host, configFile: path.join(home, host + '.config'), transport: 'http' });
  }
  const file = path.join(home, 'install-state.json');
  const state = JSON.parse(await readFile(file, 'utf8'));
  for (const host of hosts) delete state.hosts[host].desktopEndpoint;
  await writeFile(file, JSON.stringify(state));
  const inspect = async (token: string) => (await inspectMcpHostStatuses({
    ...options, endpoint: session.endpoint, session: { ...session, token },
  })).hosts;
  const legacy = await inspect(session.token);
  await syncInstalledMcpHosts({ ...options, session });
  const current = await inspect(session.token);
  const rotated = await inspect('fixture-second');
  for (const host of hosts) {
    assert.equal(legacy[host].status, 'outdated', host);
    assert.equal(current[host].status, 'connected', host);
    assert.equal(rotated[host].status, 'outdated', host);
    assert.match(rotated[host].reason ?? '', /authorization/i);
    assert.ok(!JSON.stringify(rotated[host]).includes('fixture-'));
  }
});

test('manual client snippets honor the inspected launcher and only their own HTTP override', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio client settings '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { home: path.join(root, 'custom home'), projectsDir: root, env: { HOME: root, USERPROFILE: root } };
  const origin = 'http://127.0.0.1:41730';
  const session = { endpoint: origin + '/mcp', token: 'fixture-session' };
  const endpoint = 'http://127.0.0.1:42000/mcp';
  const studio = async () => {
    const report = await inspectMcpHostStatuses({ ...options, session });
    return getClientConfigs(origin, process.cwd(), [], session, report);
  };
  const setup = await setupMcpHost({ ...options, host: 'workbuddy' });
  const initial = await studio();
  assert.equal(initial.managedLauncherPath, setup.launcherPath);
  const buddy = initial.clients.find(client => client.hostId === 'workbuddy')!;
  assert.deepEqual(JSON.parse(buddy.stdioConfigText).mcpServers.opentv.args, [setup.launcherPath]);
  assert.equal(JSON.parse(buddy.httpConfigText).mcpServers.opentv.url, session.endpoint);

  await setupMcpHost({ ...options, host: 'workbuddy', transport: 'http', endpoint });
  const current = await studio();
  const http = current.clients.find(client => client.hostId === 'workbuddy')!;
  assert.deepEqual(JSON.parse(http.httpConfigText).mcpServers.opentv, { type: 'http', url: endpoint });
  assert.ok(http.httpSetupCommand.endsWith('--endpoint ' + JSON.stringify(endpoint)));
  assert.equal(current.endpoint, session.endpoint);
  const dsh = current.clients.find(client => client.hostId === 'dsh')!;
  const entry = JSON.parse(dsh.httpConfigText).mcpServers.opentv;
  assert.equal(entry.url, session.endpoint);
  assert.equal(entry.headers.Authorization, 'Bearer ' + session.token);
  assert.equal(entry.toolCallTimeoutMs, 1200000);

  await setupMcpHost({ ...options, host: 'workbuddy' });
  const reset = (await studio()).clients.find(client => client.hostId === 'workbuddy')!;
  assert.equal(reset.httpConfigText, buddy.httpConfigText);
  await setupMcpHost({ ...options, host: 'workbuddy', transport: 'http', studioEndpoint: endpoint });
  const automatic = (await studio()).clients.find(client => client.hostId === 'workbuddy')!;
  assert.equal(automatic.httpConfigText, buddy.httpConfigText);
});

test('a record from before endpoints were marked as chosen follows the port Studio uses now', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { home: root, projectsDir: root, env: { HOME: root, USERPROFILE: root }, transport: 'http' as const };
  const old = 'http://127.0.0.1:44227/mcp';
  const session = { endpoint: 'http://127.0.0.1:46725/mcp', token: 'fixture-session' };
  for (const host of ['workbuddy', 'cursor']) await setupMcpHost({ ...options, host, endpoint: old });
  const entries = async () => {
    const report = await inspectMcpHostStatuses({ ...options, session });
    const { clients } = getClientConfigs('http://127.0.0.1:46725', process.cwd(), [], session, report);
    return ['workbuddy', 'cursor'].map(host => {
      const client = clients.find(item => item.hostId === host)!;
      return { ...JSON.parse(client.httpConfigText).mcpServers.opentv, command: client.httpSetupCommand };
    });
  };
  for (const entry of await entries()) {
    assert.equal(entry.url, old);
    assert.equal(entry.headers, undefined, 'the session must not reach another server');
  }

  // Older versions stored a port that Studio picked itself in exactly the same way.
  const statePath = path.join(root, 'install-state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const host of ['workbuddy', 'cursor']) {
    assert.equal(state.hosts[host].desktopEndpoint, 'custom');
    delete state.hosts[host].chosenEndpoint;
  }
  await writeFile(statePath, JSON.stringify(state));
  for (const entry of await entries()) {
    assert.equal(entry.url, session.endpoint);
    assert.equal(entry.headers.Authorization, 'Bearer ' + session.token);
    assert.doesNotMatch(entry.command, /44227/);
  }

  await setupMcpHost({ ...options, host: 'workbuddy', endpoint: '  ' });
  assert.equal((await entries())[0].url, session.endpoint, 'a blank endpoint is no choice');
});

test('an entry that Studio adopts by itself is no chosen endpoint', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-adopt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, USERPROFILE: root };
  const old = 'http://127.0.0.1:44621/mcp';
  await mkdir(path.join(root, '.cursor'));
  await writeFile(path.join(root, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { opentv: { url: old } } }));
  const options = { home: path.join(root, 'home'), projectsDir: root, env };
  const adopted = await bootstrapDetectedMcpHosts({ ...options, endpoint: old, installSkills: false });
  assert.ok(adopted.connectedHosts.includes('cursor'), JSON.stringify(adopted));
  const clients = getClientConfigs('http://127.0.0.1:45631', process.cwd(), [], undefined, await inspectMcpHostStatuses(options)).clients;
  const cursor = clients.find(client => client.hostId === 'cursor')!;
  assert.equal(JSON.parse(cursor.httpConfigText).mcpServers.opentv.url, 'http://127.0.0.1:45631/mcp');
});

test('custom handoffs explain how to connect when Studio cannot see the same setup', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'custom-handoff-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { host: 'workbuddy', home, projectsDir: home, env: { HOME: home, USERPROFILE: home } };
  const stdio = await setupMcpHost(options);
  assert.match(stdio.notes.join(' '), /OPENTV_HOME/);
  assert.match(stdio.notes.join(' '), /agentRegistration\.transport/);
  const http = await setupMcpHost({ ...options, transport: 'http', endpoint: 'http://localhost:42000/mcp' });
  assert.match(http.notes.join(' '), /agentRegistration\.transport\.url/);
});

test('a custom endpoint never overrides an externally edited entry or exposes URL credentials', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'studio-external-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { home, projectsDir: home, env: { HOME: home, USERPROFILE: home }, transport: 'http' as const };
  const configFile = path.join(home, 'cursor.json');
  const custom = 'http://localhost:42000/mcp';
  await setupMcpHost({ ...options, host: 'cursor', configFile, endpoint: custom });
  const studio = async () => getClientConfigs('http://127.0.0.1:41730', process.cwd(), [], undefined,
    await inspectMcpHostStatuses(options));
  const cursor = (await studio()).clients.find(c => c.hostId === 'cursor')!;
  assert.equal(JSON.parse(cursor.httpConfigText).mcpServers.opentv.url, custom);
  const edited = JSON.stringify({ mcpServers: { opentv: { url: 'http://localhost:42424/mcp' } } });
  await writeFile(configFile, edited);
  await setupMcpHost({ ...options, host: 'workbuddy', endpoint: custom + '?token=fixture-private' });
  const clients = await studio();
  assert.doesNotMatch(JSON.stringify(clients), /fixture-private|:42000|:42424/);
  assert.equal(await readFile(configFile, 'utf8'), edited);
});
