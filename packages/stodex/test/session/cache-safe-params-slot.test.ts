import { afterEach, describe, expect, test } from "bun:test"
import { CacheSafeParamsSlot } from "@/session/cache-safe-params-slot"
import { SessionID } from "@/session/schema"
import type { ForkedAgent } from "@/session/forked-agent"

const first = SessionID.make("ses_first")
const second = SessionID.make("ses_second")

function params(tag: string) {
  return { forkContextMessages: [tag] } as unknown as ForkedAgent.CacheSafeParams
}

afterEach(() => {
  CacheSafeParamsSlot.saveCacheSafeParams(first, null)
  CacheSafeParamsSlot.saveCacheSafeParams(second, null)
})

describe("CCB cache-safe parameter slot", () => {
  test("returns the exact saved snapshot until it is cleared", () => {
    const saved = params("saved")
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBeNull()
    CacheSafeParamsSlot.saveCacheSafeParams(first, saved)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBe(saved)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBe(saved)
    CacheSafeParamsSlot.saveCacheSafeParams(first, null)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBeNull()
  })

  test("keeps concurrent Stodex sessions isolated", () => {
    const firstParams = params("first")
    const secondParams = params("second")
    CacheSafeParamsSlot.saveCacheSafeParams(first, firstParams)
    CacheSafeParamsSlot.saveCacheSafeParams(second, secondParams)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBe(firstParams)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(second)).toBe(secondParams)
    CacheSafeParamsSlot.saveCacheSafeParams(first, null)
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(first)).toBeNull()
    expect(CacheSafeParamsSlot.getLastCacheSafeParams(second)).toBe(secondParams)
  })
})
