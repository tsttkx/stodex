import { describe, expect, test } from "bun:test"
import { createEffect, createRoot, createSignal } from "solid-js"
import { createSessionOwnership } from "@/pages/session/session-ownership"

describe("createSessionOwnership", () => {
  test("notifies an independent dialog root when the session owner is disposed", () => {
    const session = createRoot((dispose) => ({ dispose, owner: createSessionOwnership(() => "A").capture() }))
    const seen: boolean[] = []
    const closeDialog = createRoot((dispose) => {
      createEffect(() => seen.push(session.owner.current()))
      return dispose
    })
    try {
      expect(seen).toEqual([true])
      session.dispose()
      expect(seen).toEqual([true, false])
    } finally {
      closeDialog()
      session.dispose()
    }
  })

  test("invalidates captured work when its Solid owner is disposed", () => {
    let current = true
    createRoot((dispose) => {
      const owner = createSessionOwnership(() => "A").capture()
      dispose()
      current = owner.current()
    })

    expect(current).toBe(false)
  })

  test("does not run a continuation after navigation", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("A")
      const owner = createSessionOwnership(session).capture()
      let ran = false

      setSession("B")
      owner.run(() => {
        ran = true
      })

      expect(ran).toBe(false)
      dispose()
    })
  })

  test("does not revive a continuation after A to B to A navigation", () => {
    createRoot((dispose) => {
      const [session, setSession] = createSignal("A")
      const owner = createSessionOwnership(session).capture()

      setSession("B")
      setSession("A")

      expect(owner.current()).toBe(false)
      dispose()
    })
  })
})
