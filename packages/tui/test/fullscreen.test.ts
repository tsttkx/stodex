import { expect, test } from "bun:test"
import { isFullscreenEnvEnabled } from "../src-ink/fullscreen"

test("matches CCB's external-user fullscreen defaults", () => {
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  const previousUserType = process.env.USER_TYPE

  try {
    delete process.env.CLAUDE_CODE_NO_FLICKER
    delete process.env.USER_TYPE
    expect(isFullscreenEnvEnabled()).toBe(false)

    process.env.USER_TYPE = "ant"
    expect(isFullscreenEnvEnabled()).toBe(true)

    process.env.CLAUDE_CODE_NO_FLICKER = "0"
    expect(isFullscreenEnvEnabled()).toBe(false)

    delete process.env.USER_TYPE
    process.env.CLAUDE_CODE_NO_FLICKER = "1"
    expect(isFullscreenEnvEnabled()).toBe(true)
  } finally {
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
    if (previousUserType === undefined) delete process.env.USER_TYPE
    else process.env.USER_TYPE = previousUserType
  }
})
