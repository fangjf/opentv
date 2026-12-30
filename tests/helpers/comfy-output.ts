import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';

export const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
export const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
export type Candidate = [
  filename: string, body: Buffer, mime?: string, status?: number | 'disconnect' | 'truncated',
  type?: string | null, format?: string, response?: { range?: string; gzip?: boolean; chunked?: boolean; cutAt?: number },
];

export async function workflow(t: TestContext, files: Candidate[], onView?: () => void, duplicate = false) {
  const outputs = Object.fromEntries(files.map(([filename, , , , type, format], index) => [
    index, { [filename.endsWith('.png') ? 'images' : 'videos']: [{ filename, type, format }] },
  ]));
  if (duplicate && files[0]) {
    const first = Object.values(outputs[0])[0];
    outputs.duplicate = { videos: first, gifs: first };
  }
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/object_info') return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
    if (url.pathname === '/object_info/MiniMaxH3ImageGenerate') return res.end(JSON.stringify({ MiniMaxH3ImageGenerate: {} }));
    if (url.pathname === '/view') {
      onView?.();
      const [, body, mime, status = 200, , , response] = files.find(([name]) => name === url.searchParams.get('filename'))!;
      if (response?.range) res.setHeader('Content-Range', response.range);
      if (response?.gzip) res.setHeader('Content-Encoding', 'gzip');
      if (status === 'disconnect') return res.destroy();
      if (status === 'truncated') {
        res.writeHead(200, { 'Content-Length': body.length + 1, Connection: 'close' });
      } else {
        res.statusCode = status;
      }
      if (mime) res.setHeader('Content-Type', mime);
      if (response?.cutAt !== undefined) {
        res.setHeader('Content-Length', body.length);
        res.setHeader('Connection', 'close');
        return res.end(body.subarray(0, response.cutAt));
      }
      if (response?.chunked) res.flushHeaders();
      res.end(body);
      return;
    }
    res.end(JSON.stringify(url.pathname === '/prompt' ? { prompt_id: 'job' }
      : url.pathname === '/history/job' ? { job: { status: { completed: true }, outputs } } : {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: 'http://127.0.0.1:' + address.port, notes: 'engine=comfyui', model: 'local-h3', prompt: 'blue' };
}

export function setCompleteResponse(files: Candidate[], status: number) {
  for (const file of files) {
    file[3] = status;
    file[6] = status === 206 ? { range: 'bytes 0-' + (file[1].length - 1) + '/' + file[1].length } : undefined;
  }
}
