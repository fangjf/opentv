import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { probeMedia, resolveMediaBinaries, stitchClips, videoEncoderArgs, type StitchOptions } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();

test('clip audio and transitions stay aligned with the picture',
  { skip: !ffmpeg || !ffprobe }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-clip-audio-'));
    t.after(() => rm(root, { force: true, recursive: true }));
    const width = 160, height = 120, fps = 24, rate = 8000;
    const source = async (name: string, videoSec: number, audioSec: number, sourceFps = fps) => {
      const file = path.join(root, name + '.mp4');
      await exec(ffmpeg!, [
        '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${sourceFps}:d=${videoSec}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${audioSec}`,
        ...await videoEncoderArgs(ffmpeg!, width, height, sourceFps), '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
      ]);
      return file;
    };
    const short = await source('short', 3, 1);
    const full = await source('full', 3, 3);
    const music = path.join(root, 'music.wav');
    await exec(ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=200:sample_rate=44100:duration=2', music]);
    const audioTracks = [{ path: music, role: 'bgm' as const, loop: true, volume: 1 }];

    const render = async (name: string, options: Pick<StitchOptions, 'clips' | 'audioTracks'>) => {
      const outputPath = path.join(root, name + '-export.mp4');
      await stitchClips({ ...options, outputPath, width, height, fps });
      const { stdout: frames } = await exec(ffprobe!, [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames',
        '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', outputPath,
      ]);
      const { stdout: pcm } = await exec(ffmpeg!, [
        '-v', 'error', '-i', outputPath, '-map', '0:a', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-',
      ], { encoding: 'buffer' });
      const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
      const peak = (from: number, to: number) =>
        samples.subarray(from * rate, to * rate).reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
      return { frames: Number(frames), peak, samples, outputPath };
    };

    await t.test('added music keeps every frame and plays to the end', async () => {
      const clips = [{ path: short }];
      const plain = await render('short', { clips });
      const { frames, peak } = await render('short-music', { clips, audioTracks });
      assert.equal(plain.frames, 3 * fps);
      assert.equal(frames, plain.frames);
      assert.ok(peak(2.8, 2.95) > 1000);
    });

    await t.test('added music keeps the last frames of a trimmed clip', async () => {
      const clips = [{ path: full, trimStartSec: 0, trimEndSec: 2.4, durationSec: 2.4 }];
      const plain = await render('trimmed', { clips });
      const mixed = await render('trimmed-music', { clips, audioTracks });
      assert.equal(mixed.frames, plain.frames);
    });

    await t.test('the next clip is heard with its own picture after a transition', async () => {
      const { frames, peak } = await render('transition', {
        clips: [{ path: short }, { path: full, transitionIn: 'fade', transitionDurationSec: 0.5 }],
      });
      assert.equal(frames, 6 * fps);
      assert.ok(peak(0.2, 0.8) > 1000);
      assert.ok(peak(1.2, 2.95) < 50, 'the second clip must not be audible before its cut');
      assert.ok(peak(3.05, 3.2) > 1000);
      assert.ok(peak(5.8, 5.95) > 1000);
    });

    await t.test('audio longer than the picture fades out before the video cut', async () => {
      const longAudio = await source('long-audio', 1, 1.1);
      const { peak } = await render('long-audio', {
        clips: [{ path: longAudio }, { path: full, muted: true, transitionIn: 'fade' }],
      });
      const beforeFade = peak(0.98, 0.99);
      assert.ok(beforeFade > 1000);
      assert.ok(peak(0.998, 1) < beforeFade * 0.4, 'the final 2 ms should be attenuated');
    });

    await t.test('a 30 fps clip fades out at the actual 24 fps cut', async () => {
      const input = await source('converted', 1.1, 1.2, 30);
      const { frames, peak } = await render('converted', {
        clips: [{ path: input }, { path: full, muted: true, transitionIn: 'fade' }],
      });
      assert.equal(frames, 26 + 3 * fps);
      const cut = 26 / fps;
      const beforeFade = peak(cut - 0.02, cut - 0.01);
      assert.ok(beforeFade > 1000);
      assert.ok(peak(cut - 0.002, cut) < beforeFade * 0.4, 'fade must finish at the converted frame boundary');
    });

    await t.test('dissolve blends both pictures uniformly at the midpoint', async () => {
      const clip = { path: full, muted: true };
      const { outputPath } = await render('dissolve', {
        clips: [
          { ...clip, brightness: -1 },
          { ...clip, brightness: 1, transitionIn: 'dissolve', transitionDurationSec: 0.5 },
        ],
      });
      // The black and white clips should yield solid gray, not a mix of black and white pixels.
      const { stdout: pixels } = await exec(ffmpeg!, [
        '-v', 'error', '-ss', '3.25', '-i', outputPath, '-frames:v', '1',
        '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
      ], { encoding: 'buffer' });
      assert.equal(pixels.length, width * height);
      const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
      const variance = pixels.reduce((sum, value) => sum + (value - mean) ** 2, 0) / pixels.length;
      assert.ok(Math.abs(mean - 127.5) < 8, `expected mid-gray, got mean ${mean}`);
      assert.ok(variance < 16, `expected a uniform blend, got variance ${variance}`);
    });

    await t.test('a fast short clip skips both adjacent transitions but preserves a later wipe', async () => {
      const clip = { path: full, muted: true, trimEndSec: 1, brightness: -1 };
      const { frames, outputPath } = await render('short-cuts', {
        clips: [
          clip,
          { ...clip, durationSec: 0.2, trimEndSec: 0.2, speed: 2, brightness: 1, transitionIn: 'fade' },
          { ...clip, transitionIn: 'fade' },
          { ...clip, brightness: 1, transitionIn: 'wipeleft' },
        ],
      });
      const shortFrames = frames - 3 * fps;
      assert.ok(shortFrames === 2 || shortFrames === 3);
      const { stdout: pixels } = await exec(ffmpeg!, [
        '-v', 'error', '-i', outputPath, '-vf', 'scale=2:1:flags=area',
        '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
      ], { encoding: 'buffer' });
      assert.ok(pixels[2 * fps] > 200, 'the short clip starts on white');
      assert.ok(pixels[2 * (fps + shortFrames)] < 50, 'the following clip starts on black');
      const wipe = 2 * (2 * fps + shortFrames + 5);
      assert.ok(Math.abs(pixels[wipe] - pixels[wipe + 1]) > 150, 'the later wipe still blends both clips');
    });

    await t.test('consecutive transitions and a hard cut keep a late voiceover on the timeline', async () => {
      const clip = { path: full, muted: true, trimStartSec: 0.5, trimEndSec: 1.5 };
      const { frames, peak, outputPath } = await render('mixed-cuts', {
        clips: [
          clip,
          { ...clip, brightness: 1, transitionIn: 'dissolve' },
          { ...clip, brightness: -1, transitionIn: 'wipeleft', transitionDurationSec: 2 },
          clip,
          { ...clip, transitionIn: 'slideleft', transitionDurationSec: 0.2 },
        ],
        audioTracks: [{ path: music, role: 'voiceover', startSec: 4.5 }],
      });
      assert.equal(frames, 5 * fps);
      assert.ok(peak(0, 4.45) < 50);
      assert.ok(peak(4.55, 4.95) > 1000);
      const { stdout: halves } = await exec(ffmpeg!, [
        '-v', 'error', '-ss', '2.2', '-i', outputPath, '-frames:v', '1',
        '-vf', 'scale=2:1:flags=area', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
      ], { encoding: 'buffer' });
      assert.ok(Math.abs(halves[0] - halves[1]) > 150, 'both clips must be visible during the wipe');
    });

    await t.test('fractional trims keep the final cut and sound on the cumulative timeline', async () => {
      const trims = Array.from({ length: 10 }, () => ({
        path: full, muted: true, trimStartSec: 0.1, trimEndSec: 0.9, brightness: -1, transitionIn: 'wipeleft',
      }));
      const { frames, samples, outputPath } = await render('fractional', {
        clips: [...trims, { path: full, trimEndSec: 1, brightness: 1 }],
      });
      const { stdout: pixels } = await exec(ffmpeg!, [
        '-v', 'error', '-i', outputPath, '-vf', 'scale=1:1:flags=area',
        '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
      ], { encoding: 'buffer' });
      const cutFrame = pixels.findIndex(value => value > 200);
      const onset = samples.findIndex(sample => Math.abs(sample) > 1000) / rate;
      const { durationSec } = await probeMedia(outputPath);
      const timing = `cut ${cutFrame / fps}s, audio ${onset}s, duration ${durationSec}s (${frames} frames)`;
      assert.ok(Math.abs(cutFrame - 8 * fps) <= 1, timing);
      assert.ok(Math.abs(onset - 8) <= 1 / fps, timing);
      assert.ok(Math.abs(frames - 9 * fps) <= 1, timing);
      assert.ok(Math.abs(durationSec - 9) <= 1 / fps, timing);
    });

    await t.test('a trim keeps the whole selection when the video starts after the sound', async () => {
      for (const offset of [0.25, 1]) {
        const delayed = path.join(root, `delayed-${offset}.mp4`);
        // Only the last quarter second before the end of the selection is white.
        await exec(ffmpeg!, [
          '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4',
          '-itsoffset', String(offset), '-f', 'lavfi', '-i',
          `color=black:s=${width}x${height}:r=${fps}:d=2,drawbox=color=white:t=fill:enable='gte(t,1.75)'`,
          '-map', '1:v', '-map', '0:a', ...await videoEncoderArgs(ffmpeg!, width, height, fps),
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', delayed,
        ]);
        const trimEndSec = offset + 2;
        for (const muted of [true, false]) {
          const { frames, outputPath } = await render(`delayed-${offset}-${muted}`, {
            clips: [{ path: delayed, trimStartSec: trimEndSec - 1, trimEndSec, muted }],
          });
          assert.equal(frames, fps);
          const { stdout: pixels } = await exec(ffmpeg!, [
            '-v', 'error', '-i', outputPath, '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
          ], { encoding: 'buffer' });
          assert.ok(Math.abs(pixels.findIndex(value => value > 200) - 18) <= 1, `white from ${pixels.findIndex(value => value > 200)}`);
          assert.ok(pixels[fps - 1] > 200, 'the last selected frame must be kept');
        }
      }
    });

    await t.test('selected sound past the last frame is kept, and the next clip starts after it', async () => {
      for (const tail of [0.125, 0.5, 2]) {
        const input = await source(`tail-${tail}`, 1, 1 + tail);
        const { durationSec } = await probeMedia(input);
        const { frames, peak, outputPath } = await render(`tail-${tail}-export`, {
          clips: [{ path: input, trimStartSec: 0, trimEndSec: durationSec }, { path: full, muted: true, trimEndSec: 1 }],
        });
        assert.ok(peak(1.02, 1 + tail - 0.02) > 1000, `the ${tail}s of sound after the picture must play`);
        assert.ok(peak(1 + tail + 0.1, 1.9 + tail) < 50);
        assert.ok(Math.abs(frames - Math.round((2 + tail) * fps)) <= 1, `${frames} frames`);
        const { durationSec: exported } = await probeMedia(outputPath);
        assert.ok(Math.abs(exported - 2 - tail) <= 2 / fps, `${exported}s`);
      }
    });

    await t.test('sound that starts late and outlasts the picture does not move the next clip', async () => {
      const late = path.join(root, 'late.mp4');
      await exec(ffmpeg!, [
        '-v', 'error', '-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=${fps}:d=2`,
        '-itsoffset', '0.5', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2.5',
        '-map', '0:v', '-map', '1:a', ...await videoEncoderArgs(ffmpeg!, width, height, fps),
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', late,
      ]);
      const { durationSec } = await probeMedia(late);
      for (const speed of [1, 2]) {
        const clip = { path: late, trimStartSec: 0, trimEndSec: durationSec, speed };
        const { peak, outputPath } = await render(`late-${speed}`, {
          clips: [clip, clip, { path: full, muted: true, trimEndSec: 1 }],
        });
        for (const start of [0, 3 / speed]) {
          assert.ok(peak(start + 0.1, start + 0.4 / speed) < 50, 'the sound must keep its delay');
          assert.ok(peak(start + 0.6 / speed, start + 0.9 / speed) > 1000);
          assert.ok(peak(start + 2.2 / speed, start + 2.9 / speed) > 1000);
        }
        const { durationSec: exported } = await probeMedia(outputPath);
        assert.ok(Math.abs(exported - 6 / speed - 1) <= 2 / fps, `${exported}s`);
      }
    });

    await t.test('a trim past the end of the sound still mixes', async () => {
      const clips = [{ path: short, trimStartSec: 1.5, trimEndSec: 3, durationSec: 1.5 }];
      const plain = await render('trim-past-sound', { clips });
      const { frames, peak } = await render('trim-past-sound-music', { clips, audioTracks });
      assert.equal(frames, plain.frames);
      assert.ok(peak(1.2, 1.45) > 1000);
    });
  });
