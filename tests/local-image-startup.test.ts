import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('local image outputs defer Undici until a download needs it', async t => {
  let requested = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'undici') requested = true;
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { localImageDownloadInit } = await import('../server/providers/local-image-output.ts');
  assert.equal(requested, false);
  await localImageDownloadInit({}, new AbortController().signal);
  assert.equal(requested, true);
});
