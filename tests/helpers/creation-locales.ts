import type { TestContext } from 'node:test';

import names from '../../server/projects/default-names.json' with { type: 'json' };
import shots from '../../shared/shot-names.json' with { type: 'json' };

export const creationCases = ([
  ['system-zh', 'system', 'zh-Hans-CN', 'zh-CN'],
  ['system-en', 'system', 'en-GB', 'en-US'],
  ['manual-zh', 'zh-CN', 'en-US', 'zh-CN'],
  ['manual-en', 'en-US', 'zh-CN', 'en-US'],
  ['unset', undefined, 'ko-KR', 'ko-KR'],
] as const).map(([id, preference, system, locale]) => ({
  id, preference, system, locale, ...names[locale], ...shots[locale],
}));

export function mockSystemLanguage(t: TestContext, locale: string) {
  const original = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', function(this: Intl.DateTimeFormat) {
    return { ...original.call(this), locale };
  });
}
