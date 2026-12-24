import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SkillStore } from '../server/skills/store.ts';

const skillsDir = fileURLToPath(new URL('../skills/', import.meta.url));

test('mounts the complete horror playbook alone and alongside another skill', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-horror-mount-'));
  const userHome = path.join(root, 'user');
  try {
    const store = new SkillStore({
      repoSkillsDir: skillsDir,
      homeDir: path.join(root, 'state'),
      sourceMode: 'repository',
      env: { HOME: userHome, USERPROFILE: userHome },
    });
    await store.installSkillsToHost({ skillIds: ['vertical-horror-pacing'] });
    const markdown = (await readFile(path.join(skillsDir, 'vertical-horror-pacing', 'SKILL.md'), 'utf8')).trim();

    for (const skillIds of [
      ['vertical-horror-pacing'],
      ['cinematic-shot-designer', 'vertical-horror-pacing'],
    ]) {
      const mounted = await store.buildMountedSkillsContext(skillIds, 'Plan the suspense clock.');
      assert.equal(mounted.enforcePlanOnly, true);
      assert.ok(mounted.promptBlock.includes(markdown), `Horror instructions were truncated with ${skillIds.join(', ')}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
