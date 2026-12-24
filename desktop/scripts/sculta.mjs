import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function stageSculta(stage) {
  const source = join(import.meta.dirname, '../node_modules/sculta-3d');
  const destination = join(stage, 'sculta');
  for (const dir of ['bin', 'lib', 'wasm']) await mkdir(join(destination, dir), { recursive: true });
  for (const file of ['package.json', 'LICENSE', 'bin/sculta.mjs', 'bin/blend-bridge.mjs',
    'lib/index.mjs', 'lib/edge.mjs', 'wasm/sculta.wasm']) {
    await copyFile(join(source, file), join(destination, file));
  }
  const { version, license } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  if (version !== '0.4.7' || license !== 'GPL-3.0-or-later') throw new Error('Review Sculta source and license before upgrading');
  const notice = [
    'sculta-3d@0.4.7 (standalone CLI and WASM, GPL-3.0-or-later). See app-server/sculta/LICENSE.',
    'Corresponding source: https://github.com/wrong-nebula/sculta/archive/refs/tags/v0.4.7.tar.gz',
    'Build scripts: https://github.com/wrong-nebula/sculta/blob/v0.4.7/package.json',
    'Upstream: https://github.com/wrong-nebula/sculta/tree/v0.4.7',
    '',
  ].join('\n');
  await writeFile(join(destination, 'NOTICE.txt'), notice);
  return '\n' + notice + await readFile(join(source, 'LICENSE'), 'utf8');
}
