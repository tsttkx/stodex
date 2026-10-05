export type AppPluralKey =
  | "session.review.filesChanged"
  | "session.review.change"
  | "session.followupDock.summary"
  | "session.revertDock.summary"
  | "workspace.reset.archived"
  | "session.todo.progress"
  | "session.question.progress"

const cache = new Map<string, Intl.PluralRules>()

export function pluralKey(locale: string, key: AppPluralKey, count: number) {
  const rules = cache.get(locale) ?? new Intl.PluralRules(locale)
  cache.set(locale, rules)
  return `${key}.${rules.select(count)}` as const
}
