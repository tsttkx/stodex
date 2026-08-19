import { describe, expect, test } from "bun:test"
import { AbortControllerUtil } from "@/util/abort-controller"

describe("createAbortController", () => {
  test("returns an AbortController that is not aborted", () => {
    const controller = AbortControllerUtil.createAbortController()
    expect(controller.signal.aborted).toBe(false)
  })

  test("aborting the controller sets signal.aborted", () => {
    const controller = AbortControllerUtil.createAbortController()
    controller.abort()
    expect(controller.signal.aborted).toBe(true)
  })

  test("abort reason is propagated", () => {
    const controller = AbortControllerUtil.createAbortController()
    controller.abort("custom reason")
    expect(controller.signal.reason).toBe("custom reason")
  })

  test("accepts custom maxListeners without error", () => {
    const controller = AbortControllerUtil.createAbortController(100)
    expect(controller.signal.aborted).toBe(false)
  })
})

describe("createChildAbortController", () => {
  test("child is not aborted initially", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child = AbortControllerUtil.createChildAbortController(parent)
    expect(child.signal.aborted).toBe(false)
    expect(parent.signal.aborted).toBe(false)
  })

  test("parent abort propagates to child", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child = AbortControllerUtil.createChildAbortController(parent)
    parent.abort("parent reason")
    expect(child.signal.aborted).toBe(true)
    expect(child.signal.reason).toBe("parent reason")
  })

  test("child abort does NOT propagate to parent", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child = AbortControllerUtil.createChildAbortController(parent)
    child.abort("child reason")
    expect(child.signal.aborted).toBe(true)
    expect(parent.signal.aborted).toBe(false)
  })

  test("already-aborted parent immediately aborts child", () => {
    const parent = AbortControllerUtil.createAbortController()
    parent.abort("pre-abort")
    const child = AbortControllerUtil.createChildAbortController(parent)
    expect(child.signal.aborted).toBe(true)
    expect(child.signal.reason).toBe("pre-abort")
  })

  test("multiple children are independent", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child1 = AbortControllerUtil.createChildAbortController(parent)
    const child2 = AbortControllerUtil.createChildAbortController(parent)
    child1.abort("child1")
    expect(child1.signal.aborted).toBe(true)
    expect(child2.signal.aborted).toBe(false)
    expect(parent.signal.aborted).toBe(false)
  })

  test("parent abort propagates to all children", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child1 = AbortControllerUtil.createChildAbortController(parent)
    const child2 = AbortControllerUtil.createChildAbortController(parent)
    parent.abort("all go down")
    expect(child1.signal.aborted).toBe(true)
    expect(child2.signal.aborted).toBe(true)
  })

  test("grandchild abort propagation", () => {
    const grandparent = AbortControllerUtil.createAbortController()
    const parent = AbortControllerUtil.createChildAbortController(grandparent)
    const child = AbortControllerUtil.createChildAbortController(parent)
    grandparent.abort("chain")
    expect(parent.signal.aborted).toBe(true)
    expect(child.signal.aborted).toBe(true)
  })

  test("child abort then parent abort keeps the child's original reason", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child = AbortControllerUtil.createChildAbortController(parent)
    child.abort("child first")
    parent.abort("parent later")
    expect(child.signal.reason).toBe("child first")
    expect(parent.signal.reason).toBe("parent later")
  })

  test("accepts custom maxListeners for child", () => {
    const parent = AbortControllerUtil.createAbortController()
    const child = AbortControllerUtil.createChildAbortController(parent, 200)
    expect(child.signal.aborted).toBe(false)
  })
})
