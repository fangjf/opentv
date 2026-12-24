import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_SKILLS_DIR, syncSkillCatalog, validateRepositorySkillCatalog } from '../scripts/skills-catalog.ts';
import { setupMcpHost, syncInstalledMcpHosts } from '../server/mcp/hosts.ts';
import { SkillStore } from '../server/skills/store.ts';
import { DEFAULT_HOSTED_SKILLS_CATALOG_URL, type SkillCatalogManifest } from '../shared/skill-catalog.ts';

const bundled: SkillCatalogManifest = JSON.parse(await readFile(path.join(DEFAULT_SKILLS_DIR, 'catalog.json'), 'utf8'));
const desktop = { OPENTV_DESKTOP_APP: '1', OPENTV_DESKTOP_PACKAGED: '1' };
const hosted = { ...desktop, OPENTV_SKILLS_SOURCE: 'hosted' };
const offline = async () => { throw new Error('offline'); };
const newer = {
  ...bundled,
  generatedAt: new Date(Date.parse(bundled.generatedAt) + 1000).toISOString(),
  catalogVersion: 'new',
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-desktop-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { homeDir: path.join(root, '.opentv'), env: { HOME: root, ...hosted } };
}

test('packaged desktop pins the release catalog, while development and repository overrides stay local', async t => {
  const { homeDir } = await fixture(t);
  const requests: string[] = [];
  const fetcher: typeof fetch = async url => {
    requests.push(String(url));
    return Response.json(bundled);
  };
  for (const env of [{}, { ...desktop, OPENTV_DESKTOP_PACKAGED: '0' }, { ...desktop, OPENTV_SKILLS_SOURCE: ' Repository ' }]) {
    assert.equal((await new SkillStore({ homeDir, env, fetcher }).listCatalog()).source.mode, 'repository');
  }
  assert.deepEqual(requests, []);
  for (const env of [desktop, { ...desktop, OPENTV_SKILLS_CATALOG_URL: 'https://other.invalid/catalog.json' }]) {
    const store = new SkillStore({ homeDir, env, fetcher });
    assert.equal((await store.listCatalog()).source.mode, 'hosted');
  }
  assert.deepEqual(requests, [DEFAULT_HOSTED_SKILLS_CATALOG_URL, DEFAULT_HOSTED_SKILLS_CATALOG_URL]);
});

test('cold offline desktop lists every bundled skill and reads its files', async t => {
  const store = new SkillStore({ ...await fixture(t), env: desktop, fetcher: offline });
  const result = await store.listCatalog();
  assert.equal(result.source.mode, 'bundled-fallback');
  assert.deepEqual(result.skills.filter(s => s.origin !== 'community').map(s => s.id), bundled.skills.filter(s => s.author?.official === true).map(s => s.id));
  assert.ok((await store.readSkillFileBytes(result.skills[0]!.id)).bytes.length);
});

test('offline startup filters community entries from an unfiltered legacy disk snapshot', async t => {
  const options = await fixture(t);
  const catalogUrl = DEFAULT_HOSTED_SKILLS_CATALOG_URL;
  const key = createHash('sha256').update(catalogUrl).digest('hex').slice(0, 16);
  const cache = path.join(options.homeDir, 'skills-cache');
  await mkdir(cache, { recursive: true });
  const community = newer.skills.find(skill => skill.author?.official === false);
  assert.ok(community);
  const legacy = { ...newer, skills: [...newer.skills, {
    ...community, id: 'cached-only-community', resourceSlug: 'cached-only-community', slashCommand: '/cached-only-community',
  }] };
  await writeFile(path.join(cache, 'catalog-' + key + '.json'), JSON.stringify({
    catalogUrl, fetchedAt: newer.generatedAt, manifest: legacy,
  }));
  const store = new SkillStore({ ...options, fetcher: offline });
  const result = await store.listCatalog();
  assert.equal(result.source.mode, 'cached');
  assert.equal(result.source.catalogVersion, newer.catalogVersion);
  assert.deepEqual(result.skills.filter(s => s.origin !== 'community').map(s => s.id), newer.skills.filter(s => s.author?.official === true).map(s => s.id));
  assert.deepEqual(
    result.skills.filter(s => s.origin === 'community').map(s => s.id).sort(),
    bundled.skills.filter(s => s.author?.official === false).map(s => s.id).sort(),
  );
});

test('slow automatic catalog reads share one short deadline and reuse the fallback', async t => {
  let attempts = 0;
  let aborted = false;
  const store = new SkillStore({ ...await fixture(t), fetcher: async (_, init) => {
    attempts++;
    return new Promise<Response>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('long stall')), 3500);
      init!.signal!.addEventListener('abort', () => {
        clearTimeout(timer);
        aborted = true;
        reject(init!.signal!.reason);
      }, { once: true });
    });
  } });
  const [first, second] = await Promise.all([store.listCatalog(), store.listCatalog()]);
  assert.equal(aborted, true);
  assert.equal(first.source.mode, 'bundled-fallback');
  assert.deepEqual(first.source, second.source);
  await store.listCatalog();
  assert.equal(attempts, 1);
});

test('newer hosted skills survive restart with custom skills, disabled state and local install targets', async t => {
  const options = await fixture(t);
  const store = new SkillStore({ ...options, fetcher: async () => Response.json(newer) });
  assert.equal((await store.listCatalog()).source.catalogVersion, 'new');
  const sourceDir = path.join(options.env.HOME, 'local');
  await mkdir(sourceDir);
  await writeFile(path.join(sourceDir, 'SKILL.md'), '# Local playbook');
  await store.importCustomSkill({ sourceDir });
  await store.setSkillEnabled('local', false);
  const staleResponse = new SkillStore({
    ...options,
    fetcher: async () => Response.json({ ...bundled, generatedAt: '2000-01-01T00:00:00Z' }),
  });
  assert.equal((await staleResponse.listCatalog()).source.mode, 'cached');
  const restarted = new SkillStore({ ...options, fetcher: offline });
  const result = await restarted.listCatalog();
  assert.equal(result.source.mode, 'cached');
  assert.equal(result.source.catalogVersion, 'new');
  assert.equal(result.skills.find(s => s.origin === 'custom')?.enabled, false);
  assert.equal(result.hosts.length, 2);
  await restarted.setSkillEnabled('local', true);
  await restarted.installSkillsToHost({ host: 'agents', skillIds: ['local'] });
  assert.equal(await readFile(path.join(options.env.HOME, '.agents/skills/local/SKILL.md'), 'utf8'), '# Local playbook');
});

test('older, ambiguous and invalid timestamps cannot replace the bundle over the network or from disk', async t => {
  for (const generatedAt of ['2000-01-01T00:00:00Z', bundled.generatedAt, 'invalid']) {
    const options = await fixture(t);
    const old = { ...bundled, generatedAt, skills: bundled.skills.slice(1) };
    const fetcher = async () => Response.json(old);
    // Seed an old disk cache as if the app has just been upgraded.
    await new SkillStore({ ...options, env: {}, sourceMode: 'hosted', fetcher }).listCatalog();
    for (const load of [offline, fetcher]) {
      const result = await new SkillStore({ ...options, fetcher: load }).listCatalog();
      assert.equal(result.source.mode, 'bundled-fallback');
      assert.equal(result.skills.length, bundled.skills.length);
    }
  }
});

test('desktop rejects same-origin prefix changes and cross-origin bases before caching', async t => {
  for (const hostedBaseUrl of ['https://releases.open-design.ai/other', 'https://other.invalid/open-tv/skills']) {
    const options = await fixture(t);
    const store = new SkillStore({ ...options, fetcher: async () => Response.json({ ...newer, hostedBaseUrl }) });
    assert.equal((await store.listCatalog()).source.mode, 'bundled-fallback');
    assert.equal((await new SkillStore({ ...options, fetcher: offline }).listCatalog()).source.mode, 'bundled-fallback');
  }
});

test('install reuses only matching bundled hashes and verifies changed objects before writing', async t => {
  const options = await fixture(t);
  const manifest = structuredClone(newer);
  const skill = manifest.skills[0]!;
  const file = skill.files.find(f => f.path === 'SKILL.md')!;
  const content = '# Online revision';
  file.bytes = Buffer.byteLength(content);
  file.sha256 = createHash('sha256').update(content).digest('hex');
  file.objectKey = 'objects/' + file.sha256;
  const requests: string[] = [];
  let tamper = true;
  const store = new SkillStore({ ...options, fetcher: async url => {
    if (String(url) === DEFAULT_HOSTED_SKILLS_CATALOG_URL) return Response.json(manifest);
    requests.push(String(url));
    return new Response(tamper ? 'tampered' : content);
  } });
  const install = () => store.installSkillsToHost({ host: 'agents', skillIds: [skill.id] });
  await assert.rejects(install, /SHA-256 verification failed/);
  tamper = false;
  const result = await install();
  const target = path.join(result.skillsDirectory, skill.id);
  assert.equal(await readFile(path.join(target, 'SKILL.md'), 'utf8'), content);
  const objectUrl = manifest.hostedBaseUrl + '/' + file.objectKey;
  assert.deepEqual(requests, [objectUrl, objectUrl]);
  assert.deepEqual(await readFile(path.join(target, 'assets/cover.webp')),
    await readFile(path.join(DEFAULT_SKILLS_DIR, skill.id, 'assets/cover.webp')));
});

test('skills sync advances generatedAt on changes and preserves it on repeat runs', async t => {
  const { homeDir } = await fixture(t);
  await cp(DEFAULT_SKILLS_DIR, homeDir, { recursive: true });
  const before = '2000-01-01T00:00:00.000Z';
  await writeFile(path.join(homeDir, 'catalog.json'), JSON.stringify({ ...bundled, generatedAt: before }));
  await writeFile(path.join(homeDir, bundled.skills[0]!.id, 'SKILL.md'), '# Updated');
  const updated = await syncSkillCatalog(homeDir);
  assert.ok(Date.parse(updated.generatedAt) > Date.parse(before));
  assert.equal((await syncSkillCatalog(homeDir)).generatedAt, updated.generatedAt);
});

test('Codex startup sync and app upgrades preserve a hosted marketplace installation', async t => {
  const options = await fixture(t);
  const mcp = {
    home: options.homeDir,
    projectsDir: path.join(options.env.HOME, 'projects'),
    env: { ...options.env, USERPROFILE: options.env.HOME },
    appVersion: '1.0.0',
    nodeBinary: process.execPath,
  };
  await setupMcpHost({ ...mcp, host: 'codex', installSkills: true });
  const manifest = structuredClone(newer);
  const skill = manifest.skills.find(s => s.id === 'opentv-director')!;
  const file = skill.files.find(f => f.path === 'SKILL.md')!;
  const content = '# Hosted director';
  file.bytes = Buffer.byteLength(content);
  file.sha256 = createHash('sha256').update(content).digest('hex');
  file.objectKey = 'objects/' + file.sha256;
  const store = new SkillStore({
    ...options,
    env: { ...options.env, OPENTV_APP_VERSION: mcp.appVersion },
    fetcher: async url => String(url) === DEFAULT_HOSTED_SKILLS_CATALOG_URL
      ? Response.json(manifest) : new Response(content),
  });
  const { skillsDirectory } = await store.installSkillsToHost({ host: 'codex', skillIds: [skill.id] });
  const target = path.join(skillsDirectory, skill.id);
  for (const appVersion of ['1.0.0', '2.0.0']) {
    const sync = await syncInstalledMcpHosts({ ...mcp, appVersion });
    assert.ok(sync.skippedSkills.includes(skill.id));
    assert.equal(await readFile(path.join(target, 'SKILL.md'), 'utf8'), content);
    assert.ok(!sync.updatedSkills.includes(skill.id));
    if (appVersion === '2.0.0') assert.ok(sync.updatedSkills.includes('cinematic-shot-designer'));
  }
  const marker = JSON.parse(await readFile(path.join(target, 'opentv-install.json'), 'utf8'));
  assert.equal(marker.origin, 'hosted');
  assert.equal(marker.catalogVersion, manifest.catalogVersion);
  assert.equal(marker.generatedAt, manifest.generatedAt);
  assert.equal(marker.appVersion, mcp.appVersion);
  assert.equal(marker.repoRoot, path.dirname(DEFAULT_SKILLS_DIR));
});

const latest = {
  ...newer,
  generatedAt: new Date(Date.parse(newer.generatedAt) + 1000).toISOString(),
  catalogVersion: 'latest',
};

test('a response between the bundle and disk revisions or conflicting on a tie cannot overwrite disk', async t => {
  const options = await fixture(t);
  const from = (manifest: SkillCatalogManifest) =>
    new SkillStore({ ...options, fetcher: async () => Response.json(manifest) }).listCatalog();
  assert.equal((await from(latest)).source.mode, 'hosted');
  for (const older of [newer, { ...latest, skills: latest.skills.slice(1) }]) {
    const list = await from(older);
    assert.equal(list.source.mode, 'cached');
    assert.equal(list.source.catalogVersion, 'latest');
    assert.equal(list.skills.length, bundled.skills.length);
  }
  const offlineList = await new SkillStore({ ...options, fetcher: offline }).listCatalog();
  assert.equal(offlineList.source.catalogVersion, 'latest');
});

test('a late response from a second store cannot roll back a completed catalog write', async t => {
  const options = await fixture(t);
  const late = Promise.withResolvers<Response>();
  const pending = new SkillStore({ ...options, fetcher: () => late.promise }).listCatalog();
  await new SkillStore({ ...options, fetcher: async () => Response.json(latest) }).listCatalog();
  late.resolve(Response.json(newer));
  assert.equal((await pending).source.catalogVersion, 'latest');
  const restarted = new SkillStore({ ...options, fetcher: offline });
  assert.equal((await restarted.listCatalog()).source.catalogVersion, 'latest');
});

test('future, unzoned and impossible revisions cannot become the desktop baseline', async t => {
  for (const generatedAt of ['2099-01-01T00:00:00Z', newer.generatedAt.slice(0, -1), '2027-02-30T00:00:00Z']) {
    const options = await fixture(t);
    const fetcher = async () => Response.json({ ...newer, generatedAt });
    // An older app may have cached a future timestamp before the skew guard existed.
    if (generatedAt.startsWith('2099')) {
      await new SkillStore({ ...options, env: {}, sourceMode: 'hosted', fetcher }).listCatalog();
    }
    const list = await new SkillStore({ ...options, fetcher }).listCatalog();
    assert.equal(list.source.mode, 'bundled-fallback');
    const cache = await new SkillStore({ ...options, fetcher: offline }).listCatalog();
    assert.equal(cache.source.mode, 'bundled-fallback');
    const recovered = new SkillStore({ ...options, fetcher: async () => Response.json(newer) });
    assert.equal((await recovered.listCatalog()).source.mode, 'hosted');
  }
});

test('rolling the clock back can hide a verified snapshot but cannot lower its revision', async t => {
  const options = await fixture(t);
  const verified = Date.parse(bundled.generatedAt) + 3_600_000;
  let now = verified;
  t.mock.method(Date, 'now', () => now);
  const current = { ...bundled, catalogVersion: '2.0.0', generatedAt: new Date(verified).toISOString() };
  const older = { ...bundled, catalogVersion: '1.9.0', generatedAt: new Date(verified - 120_000).toISOString() };
  const restart = async (manifest?: SkillCatalogManifest) => {
    const fetcher = manifest ? async () => Response.json(manifest) : offline;
    return (await new SkillStore({ ...options, fetcher }).listCatalog()).source;
  };
  assert.equal((await restart(current)).mode, 'hosted');
  now = verified - 300_000;
  assert.equal((await restart()).mode, 'cached');
  now = verified - 301_000;
  assert.equal((await restart()).mode, 'bundled-fallback');
  now = verified - 360_000;
  const slow = await restart(older);
  now = verified;
  const restored = await restart();
  assert.equal(restored.mode, 'cached');
  assert.equal(restored.catalogVersion, '2.0.0');
  assert.equal(slow.mode, 'bundled-fallback');
});

test('repository checks reject future revisions and sync refuses to move the timestamp backwards', async t => {
  const { homeDir } = await fixture(t);
  await cp(DEFAULT_SKILLS_DIR, homeDir, { recursive: true });
  const file = path.join(homeDir, 'catalog.json');
  const future = { ...bundled, generatedAt: '2099-01-01T00:00:00Z' };
  await writeFile(file, JSON.stringify(future));
  const checked = await validateRepositorySkillCatalog(homeDir);
  assert.ok(!checked.ok && checked.errors.some(e => e.includes('generatedAt')));
  await writeFile(path.join(homeDir, bundled.skills[0]!.id, 'SKILL.md'), '# Changed');
  for (const generatedAt of [future.generatedAt, new Date(Date.now() + 60_000).toISOString()]) {
    const raw = JSON.stringify({ ...bundled, generatedAt });
    await writeFile(file, raw);
    await assert.rejects(syncSkillCatalog(homeDir), /generatedAt/);
    assert.equal(await readFile(file, 'utf8'), raw);
  }
});

test('a late offline read cannot replace the successful manual refresh in memory', async t => {
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  let attempts = 0;
  const store = new SkillStore({ ...await fixture(t), fetcher: async () => {
    if (++attempts > 1) return Response.json(latest);
    started.resolve();
    return late.promise;
  } });
  const automatic = store.listCatalog();
  await started.promise;
  const timer = setTimeout(() => late.reject(new Error('shared a pending request')), 2000);
  const manual = await store.listCatalog({ refresh: true });
  clearTimeout(timer);
  late.reject(new Error('offline'));
  assert.equal(manual.source.mode, 'hosted');
  assert.deepEqual((await automatic).source, manual.source);
  assert.deepEqual((await store.listCatalog()).source, manual.source);
});

for (const manualFirst of [false, true]) {
  test(`overlapping reads keep independent timeouts (${manualFirst ? 'manual' : 'automatic'} first)`, async t => {
    const started = Promise.withResolvers<void>();
    let attempts = 0;
    const store = new SkillStore({ ...await fixture(t), fetcher: async (_, init) => {
      attempts++;
      started.resolve();
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(latest)), 2000);
        init!.signal!.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init!.signal!.reason);
        }, { once: true });
      });
    } });
    const first = store.listCatalog({ refresh: manualFirst });
    await started.promise;
    const second = store.listCatalog({ refresh: !manualFirst });
    const [manual, automatic] = await Promise.all(manualFirst ? [first, second] : [second, first]);
    assert.equal(automatic.source.mode, 'bundled-fallback');
    assert.equal(manual.source.mode, 'hosted');
    assert.equal(attempts, 2);
    assert.equal((await store.listCatalog()).source.catalogVersion, 'latest');
  });
}
