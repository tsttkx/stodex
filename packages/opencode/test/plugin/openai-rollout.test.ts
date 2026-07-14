import { describe, expect, test } from "bun:test"
import { experimentalWebSocketsEnabled } from "../../src/plugin"

describe("plugin.openai.websocket rollout", () => {
  // TechCode: WebSocket 传输不再按渠道灰度默认开启，任何渠道都必须显式打开实验开关。
  test("websockets stay off by default on every channel", () => {
    expect(experimentalWebSocketsEnabled({ enabled: false, channel: "local" })).toBe(false)
    expect(experimentalWebSocketsEnabled({ enabled: false, channel: "dev" })).toBe(false)
    expect(experimentalWebSocketsEnabled({ enabled: false, channel: "beta" })).toBe(false)
    expect(experimentalWebSocketsEnabled({ enabled: false, channel: "latest" })).toBe(false)
    expect(experimentalWebSocketsEnabled({ enabled: false, channel: "prod" })).toBe(false)
  })

  test("any channel can opt in through the experimental flag", () => {
    expect(experimentalWebSocketsEnabled({ enabled: true, channel: "local" })).toBe(true)
    expect(experimentalWebSocketsEnabled({ enabled: true, channel: "latest" })).toBe(true)
    expect(experimentalWebSocketsEnabled({ enabled: true, channel: "prod" })).toBe(true)
  })
})
