import type { ScultaStatus } from '../../../shared/sculta.ts';
import type { Locale } from './locale.ts';

export const scultaSetup = {
  'en-US': {
    storage: 'Cannot write to the project. Check folder permissions and free disk space, then try again.',
    ready: 'Offline modeling ready',
    files: 'Some modeling files are missing or damaged. Repair the desktop installation and try again.',
    blocked: 'Check file permissions and security software for blocked modeling tools, then try again.',
    version: 'The modeling tool version is incompatible. Reinstall the desktop app and try again.',
    runtime: 'The modeling tool could not start. Check security software and repair the desktop installation, then try again.',
  },
  'zh-CN': {
    storage: '无法写入项目。请检查文件夹权限和剩余磁盘空间后重试。',
    ready: '可离线建模',
    files: '建模文件缺失或损坏。请修复桌面应用安装后重试。',
    blocked: '建模工具被阻止运行。请检查文件权限和安全软件的拦截记录后重试。',
    version: '建模工具版本不兼容。请重新安装桌面应用后重试。',
    runtime: '建模工具无法启动。请检查安全软件并修复桌面应用安装后重试。',
  },
  'ja-JP': {
    storage: 'プロジェクトに書き込めません。フォルダーの権限とディスクの空き容量を確認して再試行してください。',
    ready: 'オフラインでモデリング可能',
    files: 'モデリング用ファイルが見つからないか破損しています。デスクトップアプリを修復して再試行してください。',
    blocked: 'モデリングツールがブロックされています。ファイルの権限とセキュリティソフトの履歴を確認して再試行してください。',
    version: 'モデリングツールのバージョンに互換性がありません。デスクトップアプリを再インストールして再試行してください。',
    runtime: 'モデリングツールを起動できません。セキュリティソフトを確認し、デスクトップアプリを修復して再試行してください。',
  },
  'ko-KR': {
    storage: '프로젝트에 쓸 수 없습니다. 폴더 권한과 디스크 여유 공간을 확인한 후 다시 시도하세요.',
    ready: '오프라인 모델링 준비 완료',
    files: '모델링 파일이 없거나 손상되었습니다. 데스크톱 앱을 복구한 후 다시 시도하세요.',
    blocked: '모델링 도구가 차단되었습니다. 파일 권한과 보안 소프트웨어의 차단 기록을 확인한 후 다시 시도하세요.',
    version: '모델링 도구 버전이 호환되지 않습니다. 데스크톱 앱을 다시 설치한 후 다시 시도하세요.',
    runtime: '모델링 도구를 시작할 수 없습니다. 보안 소프트웨어를 확인하고 데스크톱 앱을 복구한 후 다시 시도하세요.',
  },
} satisfies Record<Locale, Record<NonNullable<ScultaStatus['issue']> | 'ready', string>>;
