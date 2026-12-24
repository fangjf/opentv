import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { appendFileSync, createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { PNG } from 'pngjs';

export function checkModel(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const scene = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)));
  assert.ok(scene.meshes.some(mesh => mesh.primitives.some(p =>
    scene.accessors[p.attributes.POSITION].count >= 3)), 'Missing mesh geometry');
}

export function checkRender(bytes) {
  const { data, width, height } = PNG.sync.read(bytes);
  let foreground = 0;
  // Sculta shades the background vertically. The centered model leaves the left edge clear.
  const stride = width * 4;
  for (let row = 0; row < data.length; row += stride) {
    for (let i = row + 4; i < row + stride; i += 4) {
      if (data[i + 3] && Math.max(
        Math.abs(data[i] - data[row]),
        Math.abs(data[i + 1] - data[row + 1]),
        Math.abs(data[i + 2] - data[row + 2]),
      ) > 16) foreground++;
    }
  }
  assert.ok(foreground >= Math.max(100, width * height * 0.01), 'Insufficient Sculta foreground pixels: ' + foreground);
  return { width, height, foreground };
}

async function model({ origin, apiToken }, project, client, dir, log) {
  async function request(path, body) {
    const response = await client.fetch(origin + standaloneApiPrefix + '/' + path, {
      method: body ? 'POST' : 'GET', maxRedirects: 0, timeout: 90_000,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(apiToken && { 'X-OpenTV-Token': apiToken }) },
      data: body,
    });
    assert.ok(response.ok(), path + ' HTTP ' + response.status());
    return response.json();
  }
  const status = await request('3d/sculta/status');
  log(`Sculta ${status.version || status.issue} mode=${status.mode} npx=${status.npxAvailable}`);
  assert.equal(status.mode, 'bundled');
  assert.equal(status.available, true);
  assert.equal(status.npxAvailable, false);
  const { presets } = await request('3d/sculta/presets');
  const { code, unit, id } = presets.find(p => p.id === 'cyber-street-lamp');
  const base = 'projects/' + project.id + '/3d/sculta/';
  const { glbAsset } = await request(base + 'build?wait=1', { code, unit, name: id, views: 'front' });
  const glb = await readFile(join(project.rootDir, glbAsset.relativePath));
  await writeFile(join(dir, id + '.glb'), glb);
  checkModel(glb);
  log(`Built ${id} GLB with mesh geometry (${glb.length} bytes)`);
  const { previewAsset } = await request(base + 'render?wait=1', { glbRelativePath: glbAsset.relativePath, views: 'iso' });
  const png = await readFile(join(project.rootDir, previewAsset.relativePath));
  await writeFile(join(dir, id + '.png'), png);
  const { width, height, foreground } = checkRender(png);
  log(`Rendered iso PNG ${width}x${height} (${png.length} bytes), ${foreground} foreground pixels`);
}

export async function offlineSculta(target, installer, reports, version, env, install, launch) {
  const dir = join(reports, 'sculta');
  await mkdir(dir, { recursive: true });
  function log(line) {
    console.log(line);
    appendFileSync(join(dir, 'smoke.log'), line + '\n');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(installer)) hash.update(chunk);
  log(`OpenTV ${version} installer SHA-256 ${hash.digest('hex')}`);
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^(path|node_path|node_options|pythonhome|pythonpath|sculta_bin|opentv_sculta_dir)$/i.test(key)) delete clean[key];
  }
  clean.PATH = join(env.SystemRoot || env.SYSTEMROOT, 'System32');
  for (const name of ['node', 'npm', 'npx', 'python', 'python3', 'py', 'sculta']) {
    const result = spawnSync(join(clean.PATH, 'where.exe'), [name], { env: clean, cwd: target.work });
    assert.equal(result.status, 1, name + ' visible or PATH check failed');
  }
  log('PATH restricted to System32. No Node, npm, npx, Python or native Sculta found.');
  const { address } = await lookup('github.com', { family: 4 });
  const control = join(target.work, 'control.exe');
  await copyFile(process.execPath, control);
  function probe(executable) {
    const code = `const s=require('node:net').connect(443,'${address}',()=>process.exit(0));
      s.on('error',e=>process.exit(['EACCES','EPERM','ETIMEDOUT'].includes(e.code)?42:1));
      s.setTimeout(5000,()=>process.exit(42));`;
    return spawnSync(executable, ['-e', code], {
      env: { ...clean, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15_000,
    }).status;
  }
  const group = 'OpenTV-Sculta-' + randomUUID();
  function firewall(action) {
    return execFileSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'sculta-firewall.ps1'),
      action, target.root, group, installer, control], { encoding: 'utf8', timeout: 90_000 }).trim();
  }
  assert.equal(probe(control), 0, 'Control must reach GitHub before firewall isolation');
  log(`Control connected to ${address}:443`);
  try {
    log(firewall('Block'));
    assert.equal(probe(control), 42, 'Outbound control connection was not blocked');
    log('Control blocked. Installing candidate silently.');
    await install();
    log(firewall('Children'));
    assert.equal(probe(target.executable), 42, 'Installed Electron was not blocked');
    log(`Installed Electron blocked at ${address}:443. Checking loopback API.`);
    await launch(clean, (runtime, project, client) => model(runtime, project, client, dir, log));
  } catch (error) {
    log('FAILED ' + error.message);
    throw error;
  } finally {
    firewall('Remove');
  }
}
