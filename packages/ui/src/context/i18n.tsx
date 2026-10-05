import { createContext, useContext, type Accessor, type ParentProps } from "solid-js"
import { dict } from "../i18n/en"
import { pluralKey, type UiPluralKey } from "../i18n/plural"

export type UiI18nKey = keyof typeof dict

export type UiI18nParams = Record<string, string | number | boolean>

export type UiI18n = {
  locale: Accessor<string>
  t: (key: UiI18nKey, params?: UiI18nParams) => string
}

function resolveTemplate(text: string, params?: UiI18nParams) {
  if (!params) return text
  return text.replace(/{{\s*([^}]+?)\s*}}/g, (_, rawKey) => {
    const key = String(rawKey)
    const value = params[key]
    return value === undefined ? "" : String(value)
  })
}

const fallback: UiI18n = {
  locale: () => "en",
  t: (key, params) => {
    const value = dict[key] ?? String(key)
    return resolveTemplate(value, params)
  },
}

const Context = createContext<UiI18n>(fallback)

export function I18nProvider(props: ParentProps<{ value: UiI18n }>) {
  return <Context.Provider value={props.value}>{props.children}</Context.Provider>
}

export function useI18n() {
  const i18n = useContext(Context)
  return {
    ...i18n,
    plural: (key: UiPluralKey, count: number, params?: UiI18nParams) =>
      i18n.t(pluralKey(i18n.locale(), key, count), { count, ...params }),
  }
}
