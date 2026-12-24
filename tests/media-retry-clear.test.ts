import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entries, setup } from './fixtures/media-retry.ts';

for (const kind of ['image', 'video'] as const) {
  test(kind + ' all entry points submit fresh keys on a clear node', async t => {
    const f = await setup(t, kind, 2);
    for (const [name, run] of Object.entries(await entries(f))) {
      const before = f.keys();
      await run();
      const id = f.keys()[before.length]!.split('-b0-')[0];
      assert.deepEqual(f.keys(), [...before, id + '-b0-r0', id + '-b1-r0'], name);
      assert.equal(new Set(f.keys()).size, before.length + 2);
    }
  });
}
