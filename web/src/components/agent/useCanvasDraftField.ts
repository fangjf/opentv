import { useCallback, useState } from 'react';
import type { AssetRef, MentionItem } from '@shared/types';

// Keep the original destination even when an upload finishes after a tab switch.
export function useCanvasDraftField<T extends string | MentionItem[] | AssetRef[]>(key: string, initial: T) {
  const [fields, setFields] = useState<Record<string, T>>({});
  const update = useCallback(
    (next: React.SetStateAction<T>) => {
      setFields((prev) => ({
        ...prev,
        [key]: typeof next === 'function' ? next(prev[key] ?? initial) : next,
      }));
    },
    [key, initial],
  );
  return [fields[key] ?? initial, update] as const;
}
