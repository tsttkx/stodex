export type UiPluralKey =
  | "ui.common.file"
  | "ui.common.question"
  | "ui.messagePart.context.read"
  | "ui.messagePart.context.search"
  | "ui.messagePart.context.list"
  | "ui.sessionTurn.diffs.changed"
  | "ui.sessionTurn.diffs.more"
  | "ui.question.subtitle.answered"

const cache = new Map<string, Intl.PluralRules>()

export function pluralKey(locale: string, key: UiPluralKey, count: number) {
  const rules = cache.get(locale) ?? new Intl.PluralRules(locale)
  cache.set(locale, rules)
  return `${key}.${rules.select(count)}` as const
}
