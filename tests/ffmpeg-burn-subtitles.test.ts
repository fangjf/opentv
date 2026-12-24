import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { resolveMediaBinaries, stitchClips, videoEncoderArgs, type StitchOptions } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const tools = await resolveMediaBinaries();
const ffmpeg = tools.ffmpeg!;
const ffprobe = tools.ffprobe!;
const missingTools = !ffmpeg || !ffprobe;
const canBurn = !missingTools && (process.platform === 'darwin' ||
  /\bsubtitles\s+V->V/.test((await exec(ffmpeg, ['-hide_banner', '-filters'])).stdout));
const dir = await mkdtemp(path.join(os.tmpdir(), "opentv 字幕 'test-"));
const clip = path.join(dir, 'gray.mp4');
const voice = path.join(dir, 'voice.wav');
const width = 360;
const height = 640;
const fps = 24;
const cues = [
  { startSec: 0.25, endSec: 1, text: '雨停了我们走吧' },
  { startSec: 1.5, endSec: 2.25, text: '你听见了吗\n有人在敲门' },
];

before(async () => {
  if (missingTools) return;
  await exec(ffmpeg, [
    '-f', 'lavfi', '-i', `color=c=gray:s=${width}x${height}:r=${fps}:d=2.75`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.75',
    ...await videoEncoderArgs(ffmpeg, width, height, fps), '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip,
  ]);
  await exec(ffmpeg, ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', voice]);
});
after(async () => { await rm(dir, { force: true, recursive: true }); });

async function render(name: string, options: Partial<StitchOptions>) {
  const outputPath = path.join(dir, name + '.mp4');
  const result = await stitchClips({
    clips: [{ path: clip }], audioTracks: [{ path: voice, startSec: 0.8, role: 'voiceover' }],
    width, height, fps, outputPath, ...options,
  });
  assert.equal(result.hasAudio, true);
  assert.ok(Math.abs(result.durationSec - 2.75) < 0.1);
  const { stdout } = await exec(ffprobe, [
    '-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', outputPath,
  ]);
  assert.match(stdout, /h264/);
  assert.match(stdout, /aac/);
  if (options.burnSubtitles) assert.doesNotMatch(stdout, /mov_text/);
  else assert.match(stdout, /mov_text/);
  assert.equal(result.srtPath, path.join(dir, name + '.srt'));
  assert.match(await readFile(result.srtPath!, 'utf8'), /有人在敲门/);
  return outputPath;
}

async function audioHash(file: string) {
  const { stdout } = await exec(ffmpeg, [
    '-v', 'error', '-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-hash', 'sha256', '-',
  ]);
  return stdout.trim();
}

// Decode the video stream alone. A selectable track cannot satisfy the pixel checks.
async function textPixels(file: string, time: number) {
  const { stdout } = await exec(ffmpeg, [
    '-v', 'error', '-ss', String(time), '-i', file, '-map', '0:v:0', '-frames:v', '1',
    '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' });
  assert.equal(stdout.length, width * height);
  let white = 0, black = 0, left = width, right = 0, top = height, bottom = 0;
  for (const [i, value] of stdout.entries()) {
    if (value > 210) white++;
    else if (value < 55) black++;
    else continue;
    left = Math.min(left, i % width);
    right = Math.max(right, i % width);
    top = Math.min(top, Math.floor(i / width));
    bottom = Math.max(bottom, Math.floor(i / width));
  }
  return { white, black, left, right, top, bottom };
}

test('stitch burns timed Chinese cues with a white fill and black outline, preserving the mixed AAC packets',
  { skip: !canBurn }, async () => {
    const hard = await render('hard', { burnSubtitles: true, subtitles: cues });
    const soft = await render('soft', { burnSubtitles: false, subtitles: cues });
    assert.equal(await audioHash(hard), await audioHash(soft));
    assert.equal((await textPixels(soft, 0.6)).white, 0);
    for (const time of [0.1, 1.25, 2.55]) {
      const { white, black } = await textPixels(hard, time);
      assert.equal(white + black, 0, 'caption visible outside its cue at ' + time);
    }
    const single = await textPixels(hard, 0.6);
    const multi = await textPixels(hard, 1.8);
    for (const pixels of [single, multi]) {
      assert.ok(pixels.white > 50 && pixels.black > 30, JSON.stringify(pixels));
      assert.ok(Math.abs((pixels.left + pixels.right) / 2 - width / 2) < width * 0.05);
      assert.ok(pixels.top > height * 0.7 && pixels.bottom < height * 0.97);
    }
    assert.ok(multi.bottom - multi.top > 1.5 * (single.bottom - single.top));
  });

test('an incoming fade starts at the cut and leaves the final caption in the movie and sidecar',
  { skip: !canBurn }, async () => {
    const outputPath = path.join(dir, 'fade.mp4');
    const result = await stitchClips({
      width, height, fps, outputPath, burnSubtitles: true,
      clips: [{ path: clip }, { path: clip, transitionIn: 'fade', transitionDurationSec: 1 }],
      subtitles: [{ startSec: 5, endSec: 5.5, text: 'Final' }],
    });
    assert.ok(Math.abs(result.durationSec - 5.5) < 1 / fps);
    assert.match(await readFile(result.srtPath!, 'utf8'), /00:00:05,000 --> 00:00:05,500\nFinal/);
    assert.equal((await textPixels(outputPath, 2.25)).black, 0);
    assert.ok((await textPixels(outputPath, 3.25)).black > width * height * 0.9);
    assert.ok((await textPixels(outputPath, 5.25)).white > 50);
  });

test('burn uses the supplied SRT in preference to cues and handles CRLF, BOM and adjacent subtitles',
  { skip: !canBurn }, async () => {
    const subtitlesSrt = '\uFEFF1\r\n00:00:00,000 --> 00:00:00,750\r\n有人在敲门\r\n\r\n' +
      '2\r\n00:00:00,750 --> 00:00:01,500\r\n门外是谁';
    const hard = await render('srt', { subtitlesSrt, subtitles: cues, burnSubtitles: true });
    assert.ok((await textPixels(hard, 0.1)).white > 50);
    assert.ok((await textPixels(hard, 1.2)).white > 50);
    assert.equal((await textPixels(hard, 1.8)).white, 0);
  });

test('stitch without burnSubtitles preserves the selectable track and clean video pixels',
  { skip: missingTools }, async () => {
    const soft = await render('default', { subtitles: cues });
    const { white, black } = await textPixels(soft, 0.6);
    assert.equal(white + black, 0);
  });

test('long Chinese dialogue wraps inside the frame without modifying the sidecar text',
  { skip: !canBurn }, async () => {
    const text = '暴雨倾盆的霓虹巷道，记忆芯片在积水中闪烁微光。';
    const hard = await render('long', {
      subtitles: [{ ...cues[0], text }, cues[1]], burnSubtitles: true,
    });
    assert.ok((await readFile(path.join(dir, 'long.srt'), 'utf8')).includes(text));
    const pixels = await textPixels(hard, 0.5);
    assert.ok(pixels.left > width * 0.04 && pixels.right < width * 0.96);
    assert.ok(pixels.bottom - pixels.top > 30);
  });

for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`selectable subtitles respect the cut across multiple ${name} blank lines`, { skip: missingTools }, async () => {
    const subtitlesSrt = [
      '1', '00:00:00,000 --> 00:00:01,000', '有人在敲门', '', '',
      '2', '00:00:02,000 --> 00:00:08,000', '<i>At the end</i>', '', '  ', '',
      '3', '00:00:09,000 --> 00:00:10,000', 'Past the end',
    ].join(newline);
    const movie = await render(name, { subtitlesSrt });
    const srt = await readFile(path.join(dir, name + '.srt'), 'utf8');
    assert.match(srt, /00:00:02,000 --> 00:00:02,750\r?\n<i>At the end<\/i>/);
    assert.doesNotMatch(srt, /Past the end/);
    const { stdout } = await exec(ffprobe, [
      '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=duration', '-of', 'csv=p=0', movie,
    ]);
    assert.equal(Number(stdout.trim()), 2.75);
  });
}

test('editor styles burn independently as yellow, white bar and transparent cinema', { skip: !canBurn }, async () => {
  const movie = await render('styles', { burnSubtitles: true, subtitles: [
    { startSec: 0, endSec: 0.8, text: '有人在敲门', style: 'vivid' },
    { startSec: 0.8, endSec: 1.6, text: '有人在敲门', style: 'classic' },
    { startSec: 1.6, endSec: 2.4, text: '有人在敲门', style: 'cinema' },
  ] });
  const counts = [];
  for (const t of ['0.4', '1.2', '2.0']) {
    const { stdout } = await exec(ffmpeg, ['-v', 'error', '-ss', t, '-i', movie, '-frames:v', '1',
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    let yellow = 0, white = 0, black = 0;
    for (let i = 0; i < stdout.length; i += 3) {
      const r = stdout[i], g = stdout[i + 1], b = stdout[i + 2];
      if (r > 180 && g > 150 && b < 130) yellow++;
      if (Math.min(r, g, b) > 200) white++;
      if (Math.max(r, g, b) < 75) black++;
      if (r > 180 || r < 75) assert.ok(i / 3 / width > height * 0.75 && i / 3 / width < height * 0.96);
    }
    counts.push({ yellow, white, black });
  }
  const [vivid, classic, cinema] = counts;
  assert.ok(vivid.yellow > 40 && vivid.black > 300, JSON.stringify(counts));
  assert.ok(classic.white > 50 && cinema.white > 50 && !classic.yellow && !cinema.yellow, JSON.stringify(counts));
  assert.ok(classic.black > cinema.black + 300, JSON.stringify(counts));
});
