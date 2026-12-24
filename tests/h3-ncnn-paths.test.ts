import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolveH3NcnnConfig } from '../server/providers/h3-ncnn.ts';

test('ncnn uses the same paths for readiness checks and generation from the binary directory', t => {
  t.mock.method(os, 'homedir', () => path.resolve('fixture-home'));
  const bin = path.join('local tools', 'h3-ncnn-vulkan');
  const lora = path.join('style files', 'a.safetensors');
  const absolute = path.resolve('b.safetensors');
  const notes = `engine=h3-ncnn;h3ncnnBin=${bin};h3ncnnWeightTmpDir=weight cache;h3ncnnLora=${lora}, , ${absolute}`;
  for (const config of [
    resolveH3NcnnConfig('h3ncnn://model files', notes),
    resolveH3NcnnConfig(undefined, notes + ';h3ncnnModelDir=model files'),
  ]) {
    assert.equal(config.bin, path.resolve(bin));
    assert.equal(config.modelDir, path.resolve('model files'));
    assert.equal(config.weightTmpDir, path.resolve('weight cache'));
    assert.deepEqual(config.loras, [path.resolve(lora), absolute]);
  }
  assert.equal(resolveH3NcnnConfig(undefined, 'h3ncnnBin=ncnn-on-path').bin, 'ncnn-on-path');
});

test('ncnn registration keeps relative paths usable from a different working directory', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ncnn setup-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const file = path.join(root, 'config.json');
  const register = path.resolve('scripts/local-h3/register-h3.mjs');
  const bin = path.join('tools', 'ncnn');
  for (const [command, ...args] of [
    [bin, '--h3ncnn-model-dir', 'weights'],
    [bin, '--base-url', 'h3ncnn://weights'],
    ['ncnn-on-path', '--base-url', 'h3ncnn://weights', '--h3ncnn-model-dir', 'weights'],
  ]) {
    await promisify(execFile)(process.execPath, [
      register, '--config', file, '--engine', 'h3-ncnn', '--h3ncnn-bin', command, ...args,
      '--h3ncnn-lora', 'a.safetensors, b.safetensors',
    ], { cwd: root, env: { HOME: root, USERPROFILE: root, OPENTV_HOME: root, TEMP: root, TMP: root } });
    const [provider] = JSON.parse(await readFile(file, 'utf8')).providers;
    const config = resolveH3NcnnConfig(provider.baseUrl, provider.notes);
    assert.equal(provider.baseUrl, 'h3ncnn://' + path.join(root, 'weights'));
    assert.equal(config.bin, command === bin ? path.join(root, bin) : command);
    assert.equal(config.modelDir, path.join(root, 'weights'));
    assert.deepEqual(config.loras, ['a.safetensors', 'b.safetensors'].map(name => path.join(root, name)));
  }
});
