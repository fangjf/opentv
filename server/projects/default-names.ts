import { parseUiLocale } from '../../shared/ui-preferences.ts';
import names from './default-names.json' with { type: 'json' };
import shots from '../../shared/shot-names.json' with { type: 'json' };

export function isDefaultSessionTitle(title: string) {
  return Object.values(names).some(entry => entry.session === title);
}

async function resolveCreationLocale(request?: string, settings?: () => Promise<string | undefined>, hosted = false) {
  const requested = parseUiLocale(request);
  if (requested && requested !== 'system') return requested;
  const saved = parseUiLocale(await settings?.());
  if (saved && saved !== 'system') return saved;
  // Only a local process shares the user's operating system.
  const system = hosted ? undefined : parseUiLocale(Intl.DateTimeFormat().resolvedOptions().locale);
  return system && system !== 'system' ? system : 'en-US';
}

export async function creationNames(request?: string, settings?: () => Promise<string | undefined>, hosted = false) {
  const locale = await resolveCreationLocale(request, settings, hosted);
  return {
    ...names[locale], ...shots[locale], nodes: { ...names[locale].nodes, director: names[locale].director }, locale,
    canvasName(index = 1, existing = new Set<string>()) {
      while (Object.values(names).some(({ canvas }) => existing.has(`${canvas} ${index}`))) index++;
      return `${names[locale].canvas} ${index}`;
    },
  };
}
