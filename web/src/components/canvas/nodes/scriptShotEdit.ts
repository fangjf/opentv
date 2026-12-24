import { MAX_SHOT_SEC as MAX_ADAPTED_SHOT_SEC } from '../../../../../shared/adapt-timing.ts';
import { dialogueText, editedLines } from '../../../../../shared/scene-dialogue.ts';
import type { ScriptShot } from '../../../../../shared/types.ts';

export function shotScene(shot: { scene?: string; visualPrompt: string }) {
  // Older shots may omit the field. An empty string is an explicitly cleared scene.
  return shot.scene ?? shot.visualPrompt;
}

export function shotDialogue(shot: ScriptShot) {
  return shot.lines?.length ? dialogueText(shot.lines) : shot.dialogue ?? '';
}

const manualDuration = { min: 2, max: 12 };

export function shotDurationBounds(durationSec: number, originalSec?: number) {
  // Adapted shots may keep their duration, but new durations use the manual range.
  if (durationSec === originalSec && durationSec >= 1 && durationSec <= MAX_ADAPTED_SHOT_SEC) {
    return { min: Math.min(manualDuration.min, durationSec), max: Math.max(manualDuration.max, durationSec) };
  }
  return manualDuration;
}

export function validShot(scene: string, dialogue: string, durationSec: number, originalSec?: number) {
  const { min, max } = shotDurationBounds(durationSec, originalSec);
  return durationSec >= min && durationSec <= max && Boolean(scene.trim() || dialogue.trim());
}

export function editShot(shot: ScriptShot, fields: Pick<ScriptShot, 'title' | 'scene' | 'camera' | 'durationSec' | 'dialogue'>) {
  const { durationSec } = fields;
  const scene = fields.scene.trim();
  const dialogue = fields.dialogue?.trim() ?? '';
  const camera = fields.camera?.trim() ?? '';
  if (!validShot(scene, dialogue, durationSec, shot.durationSec)) return;
  const title = fields.title.trim() || shot.title;
  const timingChanged = dialogue !== shotDialogue(shot) || durationSec !== shot.durationSec;
  if (!timingChanged && title === shot.title && scene === shotScene(shot) &&
      camera === (shot.camera ?? '')) return shot;
  const next = { ...shot, title, scene, camera, dialogue, durationSec };
  // Keep a distinct image prompt and all downstream node bindings intact.
  if (!shot.visualPrompt || shot.visualPrompt === shotScene(shot)) next.visualPrompt = scene;
  if (shot.lines && timingChanged) {
    next.lines = editedLines(dialogue, shot.lines, durationSec);
    next.dialogue = dialogueText(next.lines);
  }
  return next;
}

type ShotEditor = { shot: ScriptShot; position?: number };

function shotValue(shot: ScriptShot) {
  // A canvas reload can reorder object keys without changing the shot or its timed lines.
  return JSON.stringify(shot, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value);
}

export function hasShotConflict(shots: ScriptShot[], editor: ShotEditor) {
  if (editor.position === undefined) return false;
  const current = shots[editor.position];
  return !current || (current !== editor.shot && shotValue(current) !== shotValue(editor.shot));
}

export function scriptShotPatch(shots: ScriptShot[], editor: ShotEditor, next: ScriptShot) {
  if (editor.position === undefined) return manualScript([...shots, next]);
  if (next === editor.shot || hasShotConflict(shots, editor)) return;
  return manualScript(shots.with(editor.position, next));
}

export function manualScript(shots: ScriptShot[]) {
  const outputText = shots.map(shot => [
    '#' + shot.index + ' ' + shot.title + ' (' + shot.durationSec + 's)',
    shot.camera?.trim(), shotScene(shot).trim(), shotDialogue(shot).trim(),
  ].filter(Boolean).join(' · ')).join('\n');
  return { mode: 'manual', scriptShots: shots, outputText };
}
