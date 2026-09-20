import { expect, test } from "bun:test"
import { createStore } from "../src-ink/store"

test("resubscribing during notification cannot repeatedly invoke the listener in the same update", () => {
  const store = createStore(0)
  const calls: number[] = []
  let unsubscribe = () => {}
  const listener = () => {
    calls.push(store.getState())
    unsubscribe()
    if (calls.length < 3) unsubscribe = store.subscribe(listener)
  }
  unsubscribe = store.subscribe(listener)
  store.setState(() => 1)
  expect(calls).toEqual([1])
  store.setState(() => 2)
  expect(calls).toEqual([1, 2])
  unsubscribe()
})

test("reusing a stale unsubscribe cannot remove a new registration of the same listener", () => {
  const store = createStore(0)
  const calls: number[] = []
  const listener = () => calls.push(store.getState())
  const previous = store.subscribe(listener)
  previous()
  const current = store.subscribe(listener)
  previous()
  store.setState(() => 1)
  current()
  store.setState(() => 2)
  expect(calls).toEqual([1])
})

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
