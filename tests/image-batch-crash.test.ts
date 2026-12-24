import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AssetRef } from '../shared/types.ts';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { imageLedger, readImageBatches, reserveImage } from '../server/workflows/image-batches.ts';

async function setup(t: TestContext, batchCount = 4, route = 'node') {
  const root = await mkdtemp(path.join(tmpdir(), 'image-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await createQuotaFixture(t, { mediaBatches: true });
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'run', tags: route === 'adaptation' ? ['adaptation'] : [] });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: {
    model: 'fixture', providerId: 'opendesign-account', prompt: 'run', batchCount,
  } });
  await store.addNode(project.id, canvas.id, { id: 'consumer', type: 'image', data: {
    model: 'fixture', providerId: 'custom', prompt: 'downstream', mode: 'image-to-image',
  } });
  await store.updateCanvas(project.id, canvas.id, { edges: [{ id: 'link', source: node.id, target: 'consumer' }] });
  const logs = ['lookups', 'downstream', 'reconciled'];
  for (const log of logs) await writeFile(path.join(root, log), '');
  const readLog = async (name: string) => (await readFile(path.join(root, name), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const file = imageLedger(project.rootDir, canvas.id, node.id);
  const child = (phase: string, entry = route, operation = 'op-1') => fork(new URL('./fixtures/image-process.ts', import.meta.url),
    [root, project.id, canvas.id, node.id, phase, entry, operation], { execArgv: ['--experimental-strip-types'], signal: t.signal });
  const reopen = async () => {
    reserveImage(file)();
    const [batch] = readImageBatches(file);
    const posts = (await readFile(path.join(root, 'posts'), 'utf8')).split('\n').filter(Boolean);
    const result = (await store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
    const [lookups, downstream, reconciled] = await Promise.all(logs.map(readLog));
    const paths = result.data.outputAssets?.map(a => path.join(project.rootDir, a.relativePath));
    return { batch, posts, result, lookups, downstream, reconciled, paths };
  };
  const edit = () => store.updateNode(project.id, canvas.id, node.id, { data: { prompt: 'edited' } });
  return { child, reopen, project, edit };
}

for (const route of ['node', 'workflow', 'adaptation', 'mcp', 'guarded-workflow']) {
  const guarded = route === 'mcp' || route === 'guarded-workflow';
  for (const phase of ['posted', 'accepted', 'remote', 'file', 'canvas', 'ledger', 'cancel', 'cancel-before']) {
    test(route + ' restart after ' + phase + ' on image two keeps all four results and four unique keys', async t => {
      const { child, reopen, project } = await setup(t, 4, route);
      assert.deepEqual(await once(child(phase), 'exit'), [phase.startsWith('cancel') ? 46 : 42, null]);
      const initial = await reopen();
      const keys = Array.from({ length: 4 }, (_, i) => initial.batch.id + '-b' + i + '-r0');
      const before = phase === 'cancel-before';
      assert.deepEqual(initial.posts, keys.slice(0, before ? 1 : 2));
      assert.deepEqual(initial.downstream, []);
      assert.deepEqual(initial.lookups, []);
      const attached = phase === 'canvas' || phase === 'ledger';
      assert.equal(initial.result.data.takeHistory?.length, attached ? 2 : 1);
      assert.equal(initial.batch.items[1].status, before ? 'unsubmitted' : phase === 'posted' ? 'unknown' : phase === 'ledger' ? 'saved' : 'submitted');
      const manual = route !== 'node';
      if (manual) {
        assert.deepEqual(await once(child('blocked'), 'exit'), [44, null]);
        const blocked = await reopen();
        assert.deepEqual(blocked.posts, initial.posts);
        assert.deepEqual(blocked.downstream, []);
        assert.deepEqual(blocked.lookups, []);
      }
      const lookupOnly = !before && !attached && phase !== 'posted';
      assert.deepEqual(await once(child('resume', 'node'), 'exit'), [0, null]);
      if (lookupOnly || phase === 'posted') {
        const lookup = await reopen();
        assert.deepEqual(lookup.posts, lookupOnly ? initial.posts : [...initial.posts, keys[1]]);
        assert.deepEqual(lookup.lookups, lookupOnly ? [keys[1]] : []);
        assert.deepEqual(lookup.downstream, []);
        assert.equal(lookup.result.data.stale, true);
        assert.deepEqual(await once(child('continue', 'node'), 'exit'), [0, null]);
      }
      const { batch, posts, result, downstream, paths, lookups, reconciled } = await reopen();
      assert.deepEqual(reconciled[1], ['completed', 1, false]);
      assert.deepEqual(lookups, lookupOnly ? [keys[1]] : []);
      assert.deepEqual(downstream, [paths]);
      if (guarded) {
        assert.deepEqual(await once(child('duplicate'), 'exit'), [47, null]);
        assert.deepEqual((await reopen()).posts, posts);
      }
      assert.equal(batch.id, initial.batch.id);
      assert.deepEqual(posts, phase === 'posted' ? [keys[0], keys[1], ...keys.slice(1)] : keys);
      assert.equal(result.data.status, 'completed');
      assert.equal(result.data.takeHistory?.length, 4);
      assert.equal(result.data.outputAssets?.length, 4);
      for (const item of batch.items) {
        assert.equal(item.taskId, 'task-' + item.index);
        assert.equal(item.status, 'saved');
        const asset: AssetRef = result.data.outputAssets![item.index];
        assert.equal(item.outputs?.[0]?.id, asset.id);
        assert.ok((await readFile(path.join(project.rootDir, asset.relativePath))).length);
      }
    });
  }

  test(route + ' changed input recovers only the old operation and keeps the new key usable', async t => {
    const { child, reopen, edit } = await setup(t, 2, route);
    assert.deepEqual(await once(child('accepted'), 'exit'), [42, null]);
    const initial = await reopen();
    assert.equal(initial.posts.length, 2);
    await edit();
    const run = (phase: string) => once(child(phase, route, 'op-2'), 'exit');
    if (route !== 'node') assert.deepEqual(await run('blocked'), [44, null]);
    assert.deepEqual(await once(child('resume', 'node'), 'exit'), [0, null]);
    const restored = await reopen();
    assert.deepEqual(restored.reconciled[1], ['completed', 1, false]);
    assert.deepEqual(restored.posts, initial.posts);
    assert.deepEqual(restored.lookups, [initial.posts[1]]);
    assert.deepEqual(restored.downstream, []);
    assert.equal(restored.result.data.stale, true);
    if (guarded) assert.deepEqual(await once(child('duplicate'), 'exit'), [47, null]);
    assert.deepEqual(await run('continue'), [0, null]);
    const completed = await reopen();
    assert.deepEqual(completed.posts, [...initial.posts, ...completed.batch.items.map(i => i.key)]);
    assert.equal(new Set(completed.posts).size, 4);
    assert.deepEqual(completed.lookups, restored.lookups);
    assert.equal(completed.paths?.length, 2);
    assert.ok(completed.paths?.every(file => !restored.paths?.includes(file)));
    assert.deepEqual(completed.downstream, [completed.paths]);
    if (guarded) {
      assert.deepEqual(await run('duplicate'), [47, null]);
      assert.deepEqual((await reopen()).posts, completed.posts);
    }
  });
}

test('two processes submit the same image node once', async t => {
  const { child, reopen } = await setup(t, 1);
  const first = child('hold');
  const exit = once(first, 'exit');
  assert.equal((await Promise.race([once(first, 'message'), exit]))[0], 'submitted');
  try { assert.deepEqual(await once(child('contender'), 'exit'), [43, null]); }
  finally { first.send('release'); }
  assert.deepEqual(await exit, [0, null]);
  const { batch, posts } = await reopen();
  assert.deepEqual(posts, [batch.id + '-b0-r0']);
});


for (const phase of ['accepted-first', 'posted-first']) {
  test('adaptation checks ' + phase + ' before using an earlier complete single image', async t => {
    const { child, reopen } = await setup(t, 1, 'adaptation');
    assert.deepEqual(await once(child('seed', 'node'), 'exit'), [0, null]);
    const prior = await reopen();
    assert.deepEqual(await once(child(phase, 'node'), 'exit'), [42, null]);
    const interrupted = await reopen();
    assert.deepEqual(interrupted.paths, prior.paths);
    assert.equal(interrupted.posts.length, 2);
    const known = phase === 'accepted-first';
    assert.deepEqual(await once(child('blocked'), 'exit'), [44, null]);
    if (known) assert.deepEqual(await once(child('resume', 'node'), 'exit'), [0, null]);
    const result = await reopen();
    assert.deepEqual(result.reconciled.at(-1), ['completed', 1, false]);
    assert.deepEqual(result.posts, interrupted.posts);
    assert.deepEqual(result.lookups, known ? [interrupted.posts[1]] : []);
    assert.deepEqual(result.downstream, known ? [result.paths] : []);
    if (known) assert.notDeepEqual(result.paths, prior.paths);
  });
}

test('cancellation while saving the final file publishes the entire batch before settling', async t => {
  const { child, reopen } = await setup(t, 4, 'adaptation');
  assert.deepEqual(await once(child('cancel-final'), 'exit'), [46, null]);
  const saved = await reopen();
  assert.equal(saved.posts.length, 4);
  const ids = saved.batch.items.map(item => {
    assert.equal(item.status, 'saved');
    assert.equal(item.outputs?.length, 1);
    return item.outputs![0].id;
  });
  assert.deepEqual(saved.result.data.outputAssets?.map(ref => ref.id), ids);
  assert.deepEqual(saved.result.data.takeHistory?.at(-1)?.outputAssets?.map(ref => ref.id), ids);
  assert.deepEqual(await once(child('resume'), 'exit'), [0, null]);
  const next = await reopen();
  assert.deepEqual(next.reconciled.at(-1), ['completed', 4, false]);
  assert.deepEqual(next.posts, saved.posts);
  assert.deepEqual(next.lookups, []);
  assert.deepEqual(next.downstream, [saved.paths]);
});

for (const route of ['mcp', 'guarded-workflow']) {
  test(route + ' only the original operation is consumed by a full manual recovery', async t => {
    const { child, reopen } = await setup(t, 2, route);
    assert.deepEqual(await once(child('accepted'), 'exit'), [42, null]);
    assert.deepEqual(await once(child('blocked', route, 'op-2'), 'exit'), [44, null]);
    assert.deepEqual(await once(child('resume', 'node'), 'exit'), [0, null]);
    assert.deepEqual(await once(child('duplicate', route, 'op-1'), 'exit'), [47, null]);
    const result = await reopen();
    assert.equal(result.posts.length, 2);
    assert.deepEqual(result.lookups, [result.posts[1]]);
    assert.deepEqual(result.downstream, [result.paths]);
    assert.equal(result.paths?.length, 2);
  });
}
