import { change, jsonText } from './install-transaction.ts';
import type { Change } from '../agent-models/engine/transaction.ts';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod';
import { decode, hash, readBytes } from '../agent-models/engine/io.ts';

// Markers can travel between Windows and POSIX hosts. Validate before any
// normalization so traversal and empty components cannot disappear.
export function markerFileName(name: string, paths = path) {
  const parts = name.split(/[\\/]/);
  if (path.win32.isAbsolute(name) || /[:\0]/.test(name) ||
      parts.some(part => !part || part === '.' || part === '..')) return null;
  return parts.join(paths.sep);
}

function markerFiles(files: Record<string, string>) {
  const safe: Record<string, string> = Object.create(null);
  for (const [key, digest] of Object.entries(files)) {
    const relative = markerFileName(key);
    if (relative) safe[relative] = digest;
  }
  return safe;
}

const skillMarker = z.object({
  skillId: z.string().optional(),
  catalogVersion: z.string().optional(),
  version: z.string().optional(),
  files: z.record(z.string(), z.string()).transform(markerFiles).optional(),
  installHome: z.string().optional(),
  managedBy: z.string().optional(),
  origin: z.string().optional(),
  repoRoot: z.string().optional(),
  appVersion: z.string().optional(),
});
export type ManagedSkillMarker = z.infer<typeof skillMarker>;

// Hosts may intentionally share their skills root through a symlink or junction.
// Keep each configured path in state, resolving aliases only for comparison.
export function skillDirectoryKey(dir: string) {
  let resolved: string;
  try {
    resolved = realpathSync.native(dir);
  } catch {
    // The first install may not have created the directory yet.
    resolved = path.resolve(dir);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function readSkillMarker(dir: string): Promise<ManagedSkillMarker | null> {
  try {
    const bytes = await readBytes(path.join(dir, 'opentv-install.json'));
    return bytes && skillMarker.parse(JSON.parse(decode(bytes)));
  } catch {
    console.warn('[opentv-mcp] Invalid or unreadable skill installation marker, preserving its directory.');
    return null;
  }
}

// A link at the skill name itself belongs to the user, even when its target
// looks managed. lstat also detects dangling links that existsSync misses.
export async function inspectSkillTarget(dir: string): Promise<ManagedSkillMarker | null | 'missing' | 'conflict' | 'unavailable'> {
  const entry = await lstat(dir).catch(error => {
    if (error.code === 'ENOENT') return null;
    return 'unavailable' as const;
  });
  if (!entry) return 'missing';
  if (entry === 'unavailable') return entry;
  if (!entry.isDirectory()) return 'conflict';
  return readSkillMarker(dir);
}

export async function automaticSkillTarget(
  dir: string, owner: string, home: string, skipped: Set<string>,
): Promise<'missing' | 'skip' | ManagedSkillMarker> {
  const target = await inspectSkillTarget(dir);
  if (target === 'missing') return target;
  if (target === 'unavailable') {
    console.warn('[opentv-mcp] Could not inspect the skill destination:', path.basename(dir));
    skipped.add(path.basename(dir));
    return 'skip';
  }
  const marker = target === 'conflict' ? null : target;
  if (marker?.managedBy === owner && marker.installHome === home && marker.origin !== 'hosted' && marker.origin !== 'community') return marker;
  const name = path.basename(dir);
  if (!skipped.has(name) && marker?.origin !== 'hosted') {
    console.warn('[opentv-mcp] Skipping unmanaged skill:', name);
  }
  skipped.add(name);
  return 'skip';
}

async function regularSkillFile(root: string, name: string) {
  const normalized = markerFileName(name);
  if (!normalized) return null;
  const parts = normalized.split(path.sep);
  let file = root;
  try {
    if (!(await lstat(root)).isDirectory()) return null;
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part);
      const info = await lstat(file);
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return null;
    }
    const relative = path.relative(await realpath(root), await realpath(file));
    return relative === normalized ? file : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function skillFiles(root: string): Promise<string[]> {
  const info = await lstat(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error('Expected a skill directory');
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...await skillFiles(file));
    else if (entry.isFile()) files.push(file);
    else throw new Error('Unsupported skill file');
  }
  return files;
}

// Compare with the previous installation, since a release may rename or remove files.
export async function hasLocalChanges(dir: string, marker: ManagedSkillMarker, source?: string) {
  try {
    const expected = new Map(Object.entries(marker.files ?? {}));
    if (!marker.files && source) {
      for (const file of await skillFiles(source)) {
        const bytes = await readBytes(file);
        if (!bytes) return true;
        expected.set(path.relative(source, file), hash(bytes));
      }
    }
    if (!expected.has('SKILL.md')) return true;
    for (const file of await skillFiles(dir)) {
      const relative = path.relative(dir, file);
      if (relative === 'opentv-install.json') continue;
      const bytes = await readBytes(file);
      if (!bytes || expected.get(relative) !== hash(bytes)) return true;
      expected.delete(relative);
    }
    expected.delete('SKILL.md');
    return expected.size > 0;
  } catch {
    console.warn('[opentv-mcp] Preserving skill with unreadable or linked files:', path.basename(dir));
    return true;
  }
}

// Stage regular files individually so a late config/state failure can roll
// back the launcher, skill contents and ownership markers together.
export async function stageSkill(src: string, target: string, marker: object) {
  const changes: Change[] = [];
  const files: Record<string, string> = {};
  for (const file of await skillFiles(src)) {
    const relative = path.relative(src, file);
    const bytes = await readFile(file);
    files[relative] = hash(bytes);
    changes.push(await change(path.join(target, relative), bytes));
  }
  const previous = await readSkillMarker(target);
  if (previous?.files) {
    for (const name of Object.keys(previous.files)) {
      if (name === 'opentv-install.json' || Object.hasOwn(files, name)) continue;
      const file = await regularSkillFile(target, name);
      if (!file) continue;
      const removal = await change(file, null);
      if (removal.before && previous.files[name] === hash(removal.before)) changes.push(removal);
    }
  }
  changes.push(await change(path.join(target, 'opentv-install.json'), jsonText({ ...marker, files })));
  if (!existsSync(target)) {
    for (const item of changes) item.newParentCount = path.relative(target, item.file).split(path.sep).length;
  }
  return changes;
}
