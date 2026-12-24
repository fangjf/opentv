import cards from './choice-hint.json' with { type: 'json' };
import type { TurnLocale } from './turn-language.ts';

export function choiceHintFor(locale: TurnLocale) {
  const card = cards[locale];
  return `${cards.intro}
\`\`\`opentv-choice-card
{
  "title": "${card.title}",
  "subtitle": "${card.subtitle}",
  "defaultActionLabel": "${card.start}",
  "confirmActionLabel": "${card.confirm}",
  "groups": [
    {
      "id": "style",
      "label": "${card.style}",
      "selectionMode": "single",
      "defaultOptionIds": ["cyber"],
      "options": [
        { "id": "cyber", "label": "${card.neon}", "description": "${card.neonDetail}" },
        { "id": "ink", "label": "${card.ink}", "description": "${card.inkDetail}" }
      ]
    }
  ]
}
\`\`\``;
}
