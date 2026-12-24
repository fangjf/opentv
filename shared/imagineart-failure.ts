import copy from './imagineart-failure.json' with { type: 'json' };

export function byokBalanceMessage(provider: string, zh: boolean) {
  return copy.balance[zh ? 'zh' : 'en'].replace('{provider}', provider);
}

const workflow = /^\d+ 个节点失败，跳过 \d+ 个依赖节点。请重试 .*? · /s;
const insufficient = /\binsufficient[_\s]*(?:balance|credits?|quota)\b/i;

// A node label can contain several separators and provider names. Read fields
// in order so quoted errors cannot override an earlier provider failure.
const providerDetail = /^(?:OpenDesign|WaveSpeed|AtlasCloud|fal\.ai|OpenAI|Gemini|Anthropic|Compatible)\b[:：\s]/i;
const errorDetail = /^[\w.-]+[:：]|\b(?:HTTP\s*\d{3}|error|failed|failure|rejected|denied|timeout|payment required)\b|insufficient[_\s]|失败[:：]|错误[:：]/i;

export function imagineArtFailure(message: string) {
  const raw = message.trim();
  const prefix = workflow.exec(raw);
  if (!prefix) return directFailure(raw);
  const fields = raw.slice(prefix[0].length).split(' · ');
  for (const [index, field] of fields.entries()) {
    const failure = directFailure(field);
    if (failure) {
      // A status-only rejection cannot have a following detail without a colon.
      if (failure === 'balance' && !field.includes(':') && index + 1 < fields.length) continue;
      return failure;
    }
    if (providerDetail.test(field) || errorDetail.test(field)) return;
  }
}

function directFailure(raw: string) {
  if (!raw.startsWith('ImagineArt ')) return;
  if (/^ImagineArt catalog HTTP 402\b/.test(raw) ||
      /^ImagineArt catalog could not be loaded, .*; nothing was submitted\. \(ImagineArt catalog HTTP 402\b/.test(raw)) {
    return 'balance';
  }
  // Match the provider's rejection boundary. A 408, 409 or 5xx may have created an order.
  const submit = /^ImagineArt submit error \((4\d\d)\)(?::|$)/.exec(raw);
  if (submit && submit[1] !== '408' && submit[1] !== '409') {
    if (submit[1] === '402' || insufficient.test(raw)) return 'balance';
    return;
  }
  if (/checks the same generation/.test(raw)) return 'lookup';
  if (/may already have been charged|^ImagineArt submission (?:result is|outcome) unknown/.test(raw) ||
      (/^ImagineArt (?:poll |output download |generation |submit error |(?:image|video) generation )/.test(raw) &&
        (insufficient.test(raw) || /\bHTTP\s*402\b|\(402\)|timed out/i.test(raw)))) return 'order';
}

export function imagineArtFailureMessage(raw: string, zh: boolean) {
  const failure = imagineArtFailure(raw);
  if (failure === 'balance') return byokBalanceMessage('ImagineArt', zh);
  if (failure) return copy[failure][zh ? 'zh' : 'en'];
}
