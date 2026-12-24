import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { OPENTV_PRISM_PUBLIC_ORIGIN } from '../shared/prism-templates.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

it('records a root route failure once and sends only the sanitized fault to the desktop host', async (t) => {
  const vite = await createTestViteModuleLoader(t);
  const { RootRouteErrorBoundary } = await vite.ssrLoadModule('/src/components/common/RootRouteErrorBoundary.tsx');
  const { getClientDiagnosticsSnapshot } = await vite.ssrLoadModule('/src/diagnostics/clientDiagnostics.ts');
  const { bindHost, createStandaloneHost } = await vite.ssrLoadModule('/src/host.ts');
  Object.assign(globalThis, {
    window: { location: { pathname: '/private/project' }, matchMedia: () => ({ matches: false }) },
    document: { documentElement: { setAttribute() {}, style: {} } },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  });
  const { initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const mount = initializeStore({ get: () => null, set() {} });
  t.after(() => mount.dispose());
  const reports: unknown[] = [];
  const unbind = bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: {
    exportDiagnostics: async () => {},
    openLogsDir: async () => {},
    rendererError: async (reason: unknown, fault: unknown) => { reports.push({ reason, fault }); },
  } }));
  t.after(unbind);
  const error = new Error('Loading chunk failed /private/project test@example.org token=secret');
  error.name = 'test@example.org';
  error.stack = 'Error\n    at render (/private/project/view.js:12:3)';
  const { renderRouteError } = await vite.ssrLoadModule('/@fs/' + fileURLToPath(new URL('./fixtures/route-error.ts', import.meta.url)));
  // SSR skips effects. Replay the committed effect twice as React StrictMode does.
  const effects: React.EffectCallback[] = [];
  t.mock.method(React, 'useEffect', (effect: React.EffectCallback, deps?: unknown[]) => {
    if (deps?.includes(error)) effects.push(effect);
  });
  assert.match(renderRouteError(RootRouteErrorBoundary, error), /root-route-error-boundary/);
  assert.equal(effects.length, 1);
  const [effect] = effects;
  effect();
  effect();
  const { errors } = getClientDiagnosticsSnapshot();
  assert.deepEqual(errors, [{
    ts: errors[0]?.ts, kind: 'route_boundary', routeTemplate: '/', errorName: 'Error', chunkFailed: true,
  }]);
  assert.deepEqual(reports, [{
    reason: 'route_boundary', fault: { name: 'Error', locations: [{ file: 'view.js', line: 12, column: 3 }] },
  }]);
});

it('keeps expected rejections in local diagnostics without marking online failures or route errors local-only', async t => {
  const vite = await createTestViteModuleLoader(t);
  const { recordClientDiagnosticError, getClientDiagnosticsSnapshot } = await vite.ssrLoadModule('/src/diagnostics/clientDiagnostics.ts');
  const { bindHost, createStandaloneHost } = await vite.ssrLoadModule('/src/host.ts');
  const { ApiError, JobCancelledError } = await vite.ssrLoadModule('/src/api/job-poll.ts');
  Object.assign(globalThis, { window: { location: { pathname: '/' } } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const reports: boolean[] = [];
  t.after(bindHost(createStandaloneHost({ __OPENTV_DESKTOP__: {
    exportDiagnostics: async () => {},
    openLogsDir: async () => {},
    rendererError: async (_: string, fault: { localOnly?: boolean }) => { reports.push(!!fault.localOnly); },
  } })));
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
  });
  const { apiFetch, fetchPublicJson } = await vite.ssrLoadModule('/src/api/transport.ts');
  const signal = new AbortController().signal;
  const report = (error: unknown) => recordClientDiagnosticError({ kind: 'unhandled_rejection', error });
  const rejected = async (send: () => Promise<Response>, expected: boolean) => {
    const failure = new TypeError('fetch rejected');
    const mock = t.mock.method(globalThis, 'fetch', async () => { throw failure; });
    await assert.rejects(send(), (error: unknown) => error === failure);
    mock.mock.restore();
    report(failure);
    assert.equal(reports.at(-1), expected);
  };
  await rejected(() => apiFetch('/test'), false);
  await rejected(() => fetchPublicJson('http://127.0.0.1/test', signal), false);
  await rejected(() => fetchPublicJson('/api/test', signal), false);
  await rejected(() => fetchPublicJson(OPENTV_PRISM_PUBLIC_ORIGIN, {}), false);
  await rejected(() => fetchPublicJson(OPENTV_PRISM_PUBLIC_ORIGIN, signal), true);
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true } });
  await rejected(() => fetchPublicJson(OPENTV_PRISM_PUBLIC_ORIGIN, signal), false);
  for (const error of [new ApiError('', 401), new ApiError('', 402), new JobCancelledError(),
    new DOMException('deadline', 'AbortError'), new ApiError('', 503), new TypeError('bug')]) report(error);
  recordClientDiagnosticError({ kind: 'route_boundary', error: new ApiError('', 401) });
  recordClientDiagnosticError({ kind: 'api_error', status: 401 });
  assert.deepEqual(reports.slice(6), [true, true, true, false, false, false, false]);
  assert.equal(getClientDiagnosticsSnapshot().errors.length, 14);
});
