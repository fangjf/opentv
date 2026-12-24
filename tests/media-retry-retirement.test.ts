import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ImageGenerationRequest, VideoGenerationRequest } from '../server/providers/store.ts';
import { imageLedger, readImageBatches } from '../server/workflows/image-batches.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';
import { entries, setup } from './fixtures/media-retry.ts';

type Kind = 'image' | 'video';
type Outcome = 'refused' | 'charged' | 'unknown';
const platformKeys = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + '-b' + i + '-r0');
const otherKeys = (job: string, count: number) => Array.from({ length: count }, (_, i) => job + ':shot' + (count > 1 ? '-b' + i : ''));

async function switched(t: TestContext, kind: Kind, count: number, outcome: Outcome, enabled = true) {
  const f = await setup(t, kind, count, enabled);
  const { args, state, store, project, studio: { providers } } = f;
  const data = async () => (await store.getCanvas(args[0], args[1])).nodes[0].data;
  const { providerId, model: original, resolution } = await data();
  if (outcome === 'charged') {
    state.imageFailureCost = 0.26;
    state.imageTerminal = 'failed';
    state.pollHandler = () => ({ status: 'failed', actual_cost_usd: 0.26 });
  } else f.fault(count - 1, outcome === 'unknown');
  assert.ok(!(await f.submit()).ok);
  f.clear();
  state.pollHandler = state.imageTerminal = undefined;
  const before = f.keys();
  const first = before[0]!.split('-b0-')[0];
  if (enabled) assert.deepEqual(before, platformKeys(first, outcome === 'charged' ? 1 : count));
  const file = imageLedger(project.rootDir, args[1], args[2]);
  const rows = async () => kind === 'image' ? readImageBatches(file) : (await store.getProject(args[0])).videoOrders;
  const orders = await rows();
  const model = findCuratedModel(kind === 'image' ? 'google/nano-banana-3/text-to-image' : 'minimax/h3-developer/text-to-video')!;
  const provider = { id: 'atlascloud', kind: 'atlascloud', name: 'Mock', enabled: true, hasApiKey: true };
  const calls: string[] = [];
  const behavior = { empty: false, send: async () => {} };
  t.mock.method(providers, 'listProviders', async () => [provider]);
  t.mock.method(providers, 'resolveModel', async () => ({ model, provider }));
  t.mock.method(providers, 'listModelsWithWarnings', async () => ({ models: [model], warnings: [] }));
  t.mock.method(providers, kind === 'image' ? 'generateImage' : 'generateVideo',
    async (input: ImageGenerationRequest | VideoGenerationRequest) => {
      await input.beforeDispatch?.();
      calls.push(input.idempotencyKey!);
      await behavior.send();
      const output = kind === 'image' ? { buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }
        : { buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' };
      return { modelId: model.id, providerId: provider.id, outputs: behavior.empty ? [] : [output] };
    });
  await store.updateNode(...args, { data: { providerId: provider.id, model: model.id, ...(kind === 'video' && { resolution: '720p' }) } });
  const back = async () => {
    t.mock.restoreAll();
    await store.updateNode(...args, { data: { model: original, providerId, resolution } });
    assert.equal(await f.view(), null);
    assert.deepEqual(f.keys(), before);
    const result = await f.submit();
    assert.equal(result.status, 200, await result.text());
    const next = f.keys()[before.length]!.split('-b0-')[0];
    assert.notEqual(first, next);
    assert.deepEqual(f.keys(), [...before, ...platformKeys(next, count)]);
    assert.equal(await f.view(), null);
  };
  const child = async (mode: 'crash' | 'restart') => {
    const root = path.dirname(project.rootDir);
    const process = fork(new URL('./fixtures/retirement-process.ts', import.meta.url), [root, ...args, mode],
      { execArgv: ['--experimental-strip-types'], signal: t.signal });
    assert.deepEqual(await once(process, 'exit'), [mode === 'crash' ? 42 : 0, null]);
    const keys = readFileSync(path.join(root, mode), 'utf8').trim().split('\n');
    assert.deepEqual(keys, otherKeys((await data()).lastJobId!, count));
    assert.deepEqual(f.keys(), before);
  };
  return { ...f, calls, before, data, rows, orders, file, back, child, behavior };
}

// Use the original reader's exact query. The auxiliary table must not change a single order byte.
function legacy(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT data FROM batches ORDER BY rowid DESC LIMIT 1').get()!.data; }
  finally { db.close(); }
}

for (const kind of ['image', 'video'] as const) {
  for (const count of [1, 2]) for (const outcome of ['refused', 'charged'] as const) {
    test(kind + ' ' + count + ' ' + outcome + ' retires only after a confirmed full replacement', async t => {
      const f = await switched(t, kind, count, outcome);
      const old = kind === 'image' && legacy(f.file);
      assert.equal((await f.view())?.state, outcome === 'refused' ? 'changed' : 'charged');
      const all = await f.choose('all');
      assert.equal((await f.submit()).status, 409);
      assert.equal((await f.submit(await f.choose('fill'))).status, 409);
      assert.equal(f.calls.length, 0);
      const response = await f.submit(all);
      assert.equal(response.status, 200, await response.text());
      const data = await f.data();
      assert.equal(data.status, 'completed');
      assert.equal(data.outputAssets?.length, count);
      assert.equal(await f.view(), null);
      assert.equal((await f.submit(all)).status, 409);
      assert.deepEqual(f.calls, otherKeys(data.lastJobId!, count));
      if (kind === 'image') {
        assert.equal(legacy(f.file), old);
        assert.deepEqual(await f.rows(), f.orders);
        assert.deepEqual(readImageBatches(f.file, true), []);
      } else {
        const orders = (await f.store.getProject(f.args[0])).videoOrders!;
        assert.deepEqual(orders, f.orders!.map(order => ({ ...order, supersededBy: data.lastJobId })));
      }
      await f.child('restart');
      if (count === 2 && outcome === 'charged') {
        for (const [name, run] of Object.entries(await entries(f))) {
          const start: number = f.calls.length;
          await run();
          const base: string = f.calls[start]?.split(':shot')[0];
          assert.ok(base, name);
          assert.deepEqual(f.calls.slice(start), otherKeys(base, count), name);
          assert.equal((await f.data()).status, 'completed', name);
          assert.equal(await f.view(), null);
        }
        assert.equal(new Set(f.calls).size, f.calls.length);
      }
      await f.back();
    });
  }

  test(kind + ' unknown submission survives a channel switch', async t => {
    const f = await switched(t, kind, 2, 'unknown');
    assert.equal((await f.view())?.state, 'check');
    for (const action of ['all', 'fill', 'recover'] as const) assert.equal((await f.submit(await f.choose(action))).status, 409);
    assert.equal((await f.submit()).status, 409);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.keys(), f.before);
    assert.deepEqual(await f.rows(), f.orders);
  });

  test(kind + ' failure, cancellation and process exit preserve prior orders', async t => {
    const f = await switched(t, kind, 2, 'refused');
    for (const mode of ['failure', 'cancel', 'empty', 'crash'] as const) {
      const start: number = f.calls.length;
      const controller = new AbortController();
      f.behavior.send = async () => {
        if (f.calls.length === start + 2) {
          if (mode === 'empty') f.behavior.empty = true;
          else if (mode === 'cancel') controller.abort();
          else throw new Error('second request failed');
        }
      };
      if (mode === 'crash') await f.child('crash');
      else {
        await assert.rejects(f.reopen().runNode(...f.args, { mediaChoice: await f.choose('all'), signal: controller.signal }));
        assert.deepEqual(f.calls.slice(start), otherKeys((await f.data()).lastJobId!, 2));
      }
      assert.deepEqual(await f.rows(), f.orders);
      assert.equal((await f.view())?.state, 'changed');
      assert.deepEqual(f.keys(), f.before);
    }
    assert.equal(new Set(f.calls).size, f.calls.length);
  });

  test(kind + ' lost canvas ownership cannot retire a paid failure', async t => {
    const f = await switched(t, kind, 1, 'charged');
    f.behavior.send = async () => {
      await f.store.updateNode(...f.args, { data: { lastJobId: 'other-job' } });
    };
    const response = await f.submit(await f.choose('all'));
    assert.ok(!response.ok);
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0], /^job-.+:shot$/);
    assert.equal((await f.view())?.state, 'charged');
    assert.deepEqual(f.keys(), f.before);
    assert.deepEqual(await f.rows(), f.orders);
  });

  test(kind + ' flag off switches provider without a retirement write', async t => {
    const f = await switched(t, kind, 1, 'charged', false);
    assert.equal((await f.submit()).status, 200);
    assert.deepEqual(f.calls, otherKeys((await f.data()).lastJobId!, 1));
    assert.deepEqual(f.keys(), f.before);
    assert.equal(f.before.length, 1);
    assert.match(f.before[0]!, /^job-.+:shot$/);
    assert.equal(existsSync(f.file), false);
    assert.deepEqual(await f.rows(), f.orders);
  });
}

test('a legacy image writer changing the original row cannot hide an unconfirmed order', async t => {
  const f = await switched(t, 'image', 2, 'refused');
  assert.equal((await f.submit(await f.choose('all'))).status, 200);
  assert.deepEqual(f.calls, otherKeys((await f.data()).lastJobId!, 2));
  assert.equal(await f.view(), null);
  const db = new DatabaseSync(f.file);
  try { db.exec("UPDATE batches SET data=json_set(data,'$.items[1].status','unknown')"); }
  finally { db.close(); }
  assert.equal((await f.view())?.state, 'check');
  const before = legacy(f.file);
  assert.equal((await f.submit(await f.choose('all'))).status, 409);
  assert.equal(legacy(f.file), before);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.keys(), f.before);
});

for (const kind of ['image', 'video'] as const) {
  test(kind + ' a single unknown order cannot be retired by a forged choice', async t => {
    const f = await switched(t, kind, 1, 'unknown');
    const response = await f.submit({ action: 'all', version: '0'.repeat(64) });
    assert.ok(!response.ok);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.keys(), f.before);
    assert.deepEqual(await f.rows(), f.orders);
  });
}

for (const interruption of ['canvas crash', 'receipt write failure', 'task ID write failure'] as const) {
  test('image retirement after ' + interruption + ' uses the untouched ledger row', async t => {
    const f = await setup(t, 'image', 2);
    const { project, args, store } = f;
    const root = path.dirname(project.rootDir);
    const file = imageLedger(project.rootDir, args[1], args[2]);
    const run = async (script: string, phase: string, code: number) => {
      const child = fork(new URL('./fixtures/' + script + '.ts', import.meta.url), [root, ...args, phase],
        { execArgv: ['--experimental-strip-types'], signal: t.signal });
      assert.deepEqual(await once(child, 'exit'), [code, null]);
    };
    if (interruption === 'canvas crash') {
      await run('image-process', 'canvas-first', 42);
    } else {
      f.state.onImageSubmitted = () => {
        const db = new DatabaseSync(file);
        try {
          const when = interruption === 'receipt write failure' ? "WHEN json_extract(NEW.data,'$.items[0].status')='saved'" : '';
          db.exec(`CREATE TRIGGER full BEFORE UPDATE ON batches ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
        } finally { db.close(); }
      };
      assert.ok(!(await f.submit()).ok);
    }
    const raw = legacy(file);
    const [original] = readImageBatches(file);
    const key = original.id + '-b0-r0';
    const status = interruption === 'task ID write failure' ? 'unknown' : 'submitted';
    assert.deepEqual(original.items.map(i => i.status), [status, 'unsubmitted']);
    const canvas = await f.reopen().reconcileCanvasExecutionState(await store.getCanvas(args[0], args[1]));
    assert.equal(canvas.nodes[0].data.takeHistory?.[0].id, 'take-' + key);
    await store.updateNode(...args, { data: { providerId: 'atlascloud', model: 'google/nano-banana-3/text-to-image' } });
    assert.equal((await f.view())?.state, 'changed');
    const calls = [key];
    for (const phase of ['replace', 'restart']) {
      await run('retirement-process', phase, 0);
      const data = (await store.getCanvas(args[0], args[1])).nodes[0].data;
      const posts = readFileSync(path.join(root, phase), 'utf8').trim().split('\n');
      assert.deepEqual(posts, otherKeys(data.lastJobId!, 2));
      calls.push(...posts);
      assert.equal(data.outputAssets?.length, 2);
      assert.equal(legacy(file), raw);
      assert.equal(await f.view(), null);
    }
    const initial = interruption === 'canvas crash' ? readFileSync(path.join(root, 'posts'), 'utf8').trim().split('\n') : [];
    assert.deepEqual([...initial, ...f.keys()], [key]);
    assert.equal(new Set(calls).size, 5);
    assert.deepEqual(f.state.imageLookups, interruption === 'canvas crash' ? [] : ['img-1']);
  });
}

test('a ledger change during replacement cannot retire the reviewed image row', async t => {
  const f = await switched(t, 'image', 2, 'refused');
  f.behavior.send = async () => {
    if (f.calls.length !== 2) return;
    const db = new DatabaseSync(f.file);
    try { db.exec("UPDATE batches SET data=json_set(data,'$.items[1].status','unknown')"); }
    finally { db.close(); }
  };
  await f.submit(await f.choose('all'));
  assert.deepEqual(f.calls, otherKeys((await f.data()).lastJobId!, 2));
  assert.deepEqual(f.keys(), f.before);
  assert.equal((await f.view())?.state, 'check');
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT 1 FROM retired').get(), undefined); }
  finally { db.close(); }
});
