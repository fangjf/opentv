import path from 'node:path';
import type { MediaInputKind } from '../../shared/node-validation.ts';
import type { StitchAudioInput, StitchClipInput } from './ffmpeg.ts';
import { assertValidMediaInputs } from './validate-media.ts';

export async function validateStitchInputs(
  rootDir: string, clips: StitchClipInput[], tracks: StitchAudioInput[], signal: AbortSignal,
) {
  const imageExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.avif']);
  await assertValidMediaInputs(
    [
      ...clips.map((clip) => ({
        absPath: clip.path,
        kind: (imageExts.has(path.extname(clip.path).toLowerCase()) ? 'image' : 'video') as MediaInputKind,
        label: path.basename(clip.path),
        relativePath: path.relative(rootDir, clip.path) || path.basename(clip.path),
      })),
      ...tracks.map((track) => ({
        absPath: track.path,
        kind: 'audio' as const,
        label: path.basename(track.path),
        relativePath: path.relative(rootDir, track.path) || path.basename(track.path),
      })),
    ],
    { signal },
  );
}
