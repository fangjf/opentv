import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveUpstreamPollProgress } from '../server/providers/opendesign.ts';
import { formatProgress, progressKey } from '../web/src/i18n/job-progress.ts';

for (const [locale, queue, video] of [
  ['en-US', 'Queued in the cloud (waited 1m 5s)', 'Generating video (running · 5s)…'],
  ['zh-CN', '云端排队中（已等待 1 分 5 秒）', '生成视频中 (running · 5s)...'],
  ['ja-JP', 'クラウドで順番待ち（1分5秒経過）', '動画を生成中（running · 5s）…'],
  ['ko-KR', '클라우드 대기 중 (1분 5초 경과)', '동영상 생성 중 (running · 5s)…'],
] as const) {
  test(`provider codes and stored progress render in ${locale}`, () => {
    const update = resolveUpstreamPollProgress({ status: 'queued' }, 65000, 2);
    assert.equal(update?.message, 'progress.cloudQueue:65');
    assert.equal(formatProgress(update.message, locale), queue);
    assert.equal(formatProgress('云端排队中（已等待 1 分 5 秒）', locale), queue);
    assert.equal(formatProgress('progress.video:running · 5s', locale), video);
    assert.equal(formatProgress('生成视频中 (running · 5s)...', locale), video);
    assert.equal(formatProgress('progress.image:running · 5s', locale), formatProgress('生成图片中 (running · 5s)...', locale));
    assert.equal(formatProgress('progress.downloadVideo', locale), formatProgress('视频已生成，正在下载成片...', locale));
    assert.ok(formatProgress('progress.run:My: $&', locale).includes('My: $&'));
    assert.equal(formatProgress('custom status', locale), 'custom status');
  });
}

test('legacy cloud times and review phases survive upgrades', () => {
  assert.equal(formatProgress('生成视频中…', 'en-US'), 'Generating video…');
  assert.equal(formatProgress('progress.shotFrame', 'en-US'), 'Drawing first frame…');
  assert.equal(formatProgress('progress.shotVoice', 'zh-CN'), '配音中…');
  assert.equal(formatProgress('云端处理中（已等待 3 分钟）', 'en-US'), 'Processing in the cloud (waited 3m)');
  assert.equal(formatProgress('progress.cloudGenerate:1', 'zh-CN'), '云端生成中（已等待 1 秒）');
  assert.equal(progressKey('正在审片，核对补拍前后衔接…'), 'reviewRetake');
  assert.equal(progressKey('progress.frames'), 'frames');
});
