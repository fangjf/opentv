import type { AgentMessage } from '../../shared/types.ts';
import { parseUiLocale, type UiLocale } from '../../shared/ui-preferences.ts';
import legacy from './turn-language.json' with { type: 'json' };
import english from './turn-summary.en-US.json' with { type: 'json' };
import japanese from './turn-summary.ja-JP.json' with { type: 'json' };
import korean from './turn-summary.ko-KR.json' with { type: 'json' };
import chinese from './turn-summary.zh-CN.json' with { type: 'json' };

export type TurnLocale = Exclude<UiLocale, 'system'>;

const translations = { 'zh-CN': chinese, 'en-US': english, 'ja-JP': japanese, 'ko-KR': korean };
const names = { 'zh-CN': 'Chinese', 'ja-JP': 'Japanese', 'ko-KR': 'Korean', 'en-US': 'English' };

export function concreteLocale(value: unknown) {
  const locale = parseUiLocale(value);
  return locale === 'system' ? undefined : locale;
}

// Older Studio clients submitted a translated sentence even for an empty composer.
export function attachmentOnly({ content, attachments }: Pick<AgentMessage, 'content' | 'attachments'>) {
  if (!attachments?.length) return false;
  const files = attachments.map(file => file.name);
  return !content.trim() || legacy.attachmentPrompts.some(({ text, separator }) =>
    content === text.replace('{files}', () => files.join(separator)));
}

export function turnLanguage(locale: TurnLocale) {
  const instruction = `By default, respond in ${names[locale]} (${locale}) and use it for plans, summaries and newly created content unless the user explicitly requests another language in their message.`;
  return { locale, instruction, copy: translations[locale] };
}
