import type { ScriptShot } from './types.ts';

export type SceneLine = { speakerName: string; text: string; startSec: number; endSec: number };

export function dialogueText(lines: SceneLine[]) {
  return lines.map(l => l.speakerName + '：' + l.text).join('\n');
}

// Subtracting shifted timestamps can put an exact 350 ms line just below the minimum.
const DURATION_TOLERANCE_SEC = 1e-12;

// Validate before the draft is committed or a project/paid job is created.
export function lineProblem(lines: SceneLine[], seconds: number): string | undefined {
  let last = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.speakerName.trim() || !line.text.trim() || /[\r\n]/.test(line.speakerName + line.text)) {
      return '第 ' + (i + 1) + ' 句缺少说话人、台词或包含换行。';
    }
    if (!Number.isFinite(line.startSec) || !Number.isFinite(line.endSec) || line.startSec < last ||
        line.endSec > seconds || line.endSec - line.startSec < 0.35 - DURATION_TOLERANCE_SEC) {
      return '第 ' + (i + 1) + ' 句时间超出拍摄范围或与前句重叠。';
    }
    last = line.endSec;
  }
}

export function speechUnits(text: string) {
  return (text.match(/[a-z]+(?:['’][a-z]+)*/gi)?.length ?? 0) * 1.6 +
    (text.replace(/[a-z]+/gi, '').match(/[\p{L}\p{N}]/gu)?.length ?? 0);
}

export function editedLines(dialogue: string, original: SceneLine[], seconds: number) {
  if (!dialogue.trim()) return [];
  const rows = dialogue.split(/\r?\n/).map(t => t.trim()).filter(Boolean).map((line, i) => {
    const fields = /^([^:：]{1,64})[:：]\s*(.+)$/.exec(line);
    const speakerName = fields?.[1].trim() || original[i]?.speakerName;
    if (!speakerName) throw new Error('请按每行“角色：台词”填写。');
    return { speakerName, text: fields?.[2].trim() || line };
  });
  const timed = rows.map((line, i) => ({ ...original[i], ...line }));
  if (rows.length === original.length && !lineProblem(timed, seconds) &&
      timed.every((line, i) => line.text === original[i].text ||
        speechUnits(line.text) <= 6 * (line.endSec - line.startSec))) return timed;
  const weights = rows.map(line => Math.max(3, speechUnits(line.text)));
  const total = weights.reduce((s, x) => s + x, 0);
  const window = seconds - 0.5 - 0.15 * (rows.length - 1);
  if (total > window * 5.5) throw new Error('这段对白在当前时长内说不完，请精简台词。');
  let cursor = 0.25;
  return rows.map((row, i) => {
    const startSec = cursor;
    cursor += window * weights[i] / total;
    const endSec = cursor;
    cursor += 0.15;
    return { ...row, startSec: +startSec.toFixed(2), endSec: +endSec.toFixed(2) };
  });
}

export function sceneSound(lines: SceneLine[]) {
  return [
    '整段统一现场收音，保留脚步、呼吸、环境底声，不要配乐、叠加字幕或水印。剧本指定的道具文字和数字须按原文及出现顺序呈现。',
    lines.length ? '下面是普通话对白时间表。逐句照读一次，保留原有称呼，不念角色标签。按时间表绑定说话人与声线，画内只有说话人动嘴，内心独白和画外音不动嘴，其余人以动作回应。' : '无对白、无旁白。',
    ...lines.map(l => l.startSec + '–' + l.endSec + '秒 ' + l.speakerName + '：“' + l.text + '”'),
  ].join('\n');
}

export function shotScene(shot: { scene?: string; visualPrompt: string }) {
  // Older shots may omit the field. An empty string is an explicitly cleared scene.
  return shot.scene ?? shot.visualPrompt;
}

export function shotDialogue(shot: ScriptShot) {
  return shot.lines?.length ? dialogueText(shot.lines) : shot.dialogue ?? '';
}

export function storyboardText(shots: readonly ScriptShot[]) {
  return shots.map(shot => [
    '#' + shot.index + ' ' + shot.title + ' (' + shot.durationSec + 's)',
    shot.camera?.trim(), shotScene(shot).trim(), shotDialogue(shot).trim(),
  ].filter(Boolean).join(' · ')).join('\n');
}
