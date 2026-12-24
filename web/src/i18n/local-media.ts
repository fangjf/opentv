import errors from '../../../shared/local-image-errors.json' with { type: 'json' };
import videoErrors from '../../../shared/local-video-errors.json' with { type: 'json' };
import type { Locale } from './locale.ts';

// Saved jobs and canvas nodes retain only the server message.
export function localMediaMessage(message: string | undefined, locale: Locale) {
  if (!message) return;
  for (const copy of [...Object.values(errors), ...Object.values(videoErrors)]) {
    if (Object.values(copy).includes(message)) return copy[locale];
    for (const hint of Object.values(copy)) {
      if (message.endsWith(' · ' + hint)) return message.slice(0, -hint.length) + copy[locale];
    }
  }
}

// Older submissions and transfer failures have no structured code in saved jobs.
// Match the provider operation, never just an engine name in a node label.
export function localVideoHttpFailure(message: string) {
  if (/(?:^| · )(?:Local )?(?:ComfyUI(?:\/FreeVideo)?|FreeVideo|SGLang|Tela)(?: \/(?:prompt|v1\/videos))? failed \(HTTP 4\d\d\)(?::|$)/i.test(message)) {
    return 'submit';
  }
  if (/(?:^| · )(?:(?:ComfyUI \/upload\/image|(?:SGLang|Tela) video (?:poll|content download)) failed|Failed to download local output) \(HTTP 4\d\d\)$/i.test(message)) {
    return 'transfer';
  }
}
