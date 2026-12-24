import { existsSync } from 'node:fs';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import { startupSpans, type StartupSpan } from '../shared/startup-spans.ts';

// The desktop owns the files. Never send a URL, file name, request, or error.
export function sidecarStartupLog(parent: NodeJS.Process) {
  if (parent.env.OPENTV_DESKTOP_APP !== '1' || !parent.connected || !parent.send) return;
  const counts = new Map<string, number>();
  const trace = startupSpans((span: StartupSpan) => {
    const { stage, durationMs } = span;
    const count = counts.get(stage) ?? 0;
    if (count >= 8 || !parent.connected) return;
    if (stage === 'asset' && count && durationMs < 250) return;
    if ((stage === 'file_check' || stage === 'file_stat') && durationMs < 100) return;
    counts.set(stage, count + 1);
    try { parent.send?.({ type: 'opentv:startup-timing', ...span }, () => {}); }
    catch { /* fail-open: A disconnected logger cannot delay shutdown or readiness. */ }
  });
  trace.record('modules');
  function watch(server: Server) {
    // Capture handler queueing and stream completion, including slow asset
    // reads after the route has returned its Response. Ignore unrelated APIs.
    function request(req: IncomingMessage, res: ServerResponse) {
      const route = req.url?.split('?', 1)[0];
      const stage = route === '/' ? 'document' : route === standaloneApiPrefix + '/health' ? 'health'
        : route?.startsWith('/assets/') ? 'asset' : undefined;
      if (!stage) return;
      const end = trace.begin(stage);
      res.once('finish', end);
    }
    server.prependListener('request', request);
    const stop = () => {
      server.off('request', request);
      server.off('close', stop);
      clearTimeout(timer);
      trace.stop();
    };
    const timer = setTimeout(stop, 90_000).unref();
    server.once('close', stop);
  }
  function exists(file: string) {
    const checked = trace.begin('file_check');
    const found = existsSync(file);
    checked();
    return found;
  }
  return { ...trace, watch, exists };
}
