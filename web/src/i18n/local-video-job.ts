import type { Locale } from './locale.ts';

const messages = {
  'en-US': {
    failed: 'video job failed. Check the server logs.',
    cancelled: 'video job was cancelled.',
    expired: 'video job expired. Start a new job.',
  },
  'zh-CN': {
    failed: '视频生成失败，请检查服务日志。',
    cancelled: '视频生成任务已取消。',
    expired: '视频生成任务已过期，请重新提交。',
  },
  'ja-JP': {
    failed: '動画生成に失敗しました。サーバーのログを確認してください。',
    cancelled: '動画生成がキャンセルされました。',
    expired: '動画生成ジョブの有効期限が切れました。もう一度実行してください。',
  },
  'ko-KR': {
    failed: '동영상 생성에 실패했습니다. 서버 로그를 확인하세요.',
    cancelled: '동영상 생성이 취소되었습니다.',
    expired: '동영상 생성 작업이 만료되었습니다. 새 작업을 시작하세요.',
  },
};

// Canvas nodes can retain just the server message, without a structured error code.
export function localVideoJobMessage(raw: string, locale: Locale) {
  const match = /\b(Tela|SGLang) video job (?:was )?(failed|cancelled|expired)\b/.exec(raw);
  if (!match) return;
  const [, engine, status] = match;
  const copy = messages[locale];
  return engine + ' ' + copy[status as keyof typeof copy];
}
