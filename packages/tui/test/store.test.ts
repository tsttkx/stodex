import { expect, test } from "bun:test"
import { createStore } from "../src-ink/store"

test("store only notifies subscribers when the state reference changes", () => {
  const initial = { count: 0 }
  const store = createStore(initial)
  const snapshots: number[] = []
  const unsubscribe = store.subscribe(() => snapshots.push(store.getState().count))

  store.setState((current) => current)
  store.setState((current) => ({ ...current, count: 1 }))
  unsubscribe()
  store.setState((current) => ({ ...current, count: 2 }))

  expect(snapshots).toEqual([1])
  expect(store.getState().count).toBe(2)
})

test("store publishes the new state before listeners run", () => {
  const store = createStore({ value: "old" })
  let observed = ""
  store.subscribe(() => {
    observed = store.getState().value
  })

  store.setState(() => ({ value: "new" }))

  expect(observed).toBe("new")
})
