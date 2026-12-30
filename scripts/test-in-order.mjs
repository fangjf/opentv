import { createWriteStream } from 'node:fs';
import { resolve } from 'node:path';
import { run } from 'node:test';
import { spec, tap } from 'node:test/reporters';

// `node --test` sorts its files alphabetically. This starts them in the order given.
const { files, tapFile, skip, ...options } = JSON.parse(process.argv[2]);
const pending = new Map(files.map(file => [resolve(file), file]));
const events = run({
  ...options,
  files: [...pending.keys()],
  execArgv: [
    '--test-force-exit',
    '--import', new URL('./test-worker-stdio.mjs', import.meta.url).href,
    ...skip.map(pattern => '--test-skip-pattern=' + pattern),
  ],
});
events.on('test:summary', ({ file, success }) => {
  if (!success) process.exitCode = 1;
  // The aggregate summary has no file and only counts results that reached the parent.
  if (file) {
    pending.delete(file);
  } else if (pending.size) {
    // A file that registers no tests also has no summary. Flag it without
    // changing the exit status of an otherwise successful run.
    console.warn('::warning::Incomplete Node test report:', ...pending.values());
  }
});
events.compose(new spec()).pipe(process.stdout);
if (tapFile) events.compose(tap).pipe(createWriteStream(tapFile));
