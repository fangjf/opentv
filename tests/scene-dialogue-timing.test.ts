import assert from 'node:assert/strict';
import test from 'node:test';
import { dialogueText, editedLines, lineProblem } from '../shared/scene-dialogue.ts';

const line = { speakerName: 'A', text: 'Hi', startSec: 5, endSec: 5.35 };

test('a 350 ms line keeps its timing when shifted into a longer take', () => {
  assert.equal(lineProblem([{ ...line, startSec: 0, endSec: 0.35 }], 5), undefined);
  assert.equal(lineProblem([line], 10), undefined);
  assert.deepEqual(editedLines(dialogueText([line]), [line], 10), [line]);
});

test('scene validation still rejects short, overlapping and out-of-bounds lines', () => {
  const longer = { ...line, endSec: 5.5 };
  assert.ok(lineProblem([{ ...line, endSec: 5.3499 }], 10));
  assert.ok(lineProblem([longer, { ...line, startSec: 5.4999, endSec: 6 }], 10));
  assert.ok(lineProblem([longer], 5.4999));
});
