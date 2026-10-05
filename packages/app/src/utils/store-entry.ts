import { createStore } from "solid-js/store"

export function storeEntry<T extends object>(record: Record<string, T | undefined>, key: string) {
  if (key !== "__proto__") return record[key]
  // Solid skips tracking and wrapping for __proto__, even on a null-prototype dictionary.
  Object.keys(record)
  const value = record[key]
  return value ? createStore(value)[0] : undefined
}
