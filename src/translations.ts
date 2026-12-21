export interface TranslatableEntry {
  collection: string;
  id: string;
  locale?: string | null;
  translationGroup?: string | null;
}

export interface TranslationGroup<T> {
  main: T;
  translations: T[];
}

/**
 * Groups translations of one entry under the one in the default locale (or the first listed), keeping the
 * order entries came in. Entries without a translation group stand alone.
 */
export function groupTranslations<T extends TranslatableEntry>(entries: readonly T[], defaultLocale: string | null): TranslationGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const key = `${entry.collection}:${entry.translationGroup ?? entry.id}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const isDefault = (entry: T) => !!defaultLocale && entry.locale?.toLowerCase() === defaultLocale.toLowerCase();
  return [...groups.values()].map((members) => {
    const main = members.find(isDefault) ?? members[0];
    return { main, translations: members.filter((member) => member !== main) };
  });
}
