import { describe, expect, test } from "bun:test"
import type { Agent, Model, ProviderListResponse } from "@stodex-ai/sdk/v2/client"
import { directoryKey, normalizeAgentList, normalizeProviderList } from "./utils"

test("configured models retain backend availability despite deprecated catalog metadata", () => {
  const model: Model = {
    id: "deepseek-v4-flash",
    providerID: "deepseek",
    name: "DeepSeek V4 Flash",
    api: { id: "deepseek-v4-flash", url: "https://example.test/v1", npm: "@ai-sdk/openai-compatible" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      interleaved: false,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128000, output: 8000 },
    status: "deprecated",
    options: {},
    headers: {},
    release_date: "2026-09-10",
  }
  const input: ProviderListResponse = {
    all: [
      { id: "deepseek", name: "DeepSeek", source: "config", env: [], options: {}, models: { [model.id]: model } },
      { id: "catalog", name: "Catalog", source: "api", env: [], options: {}, models: { [model.id]: model } },
    ],
    connected: ["deepseek"],
    default: { deepseek: model.id },
  }
  const output = normalizeProviderList(input)
  expect(output.all.get("deepseek")?.models[model.id]).toEqual(model)
  expect(output.all.get("catalog")?.models).toEqual({})
  expect(output.connected).toEqual(input.connected)
  expect(output.default).toEqual(input.default)
  expect(input.all[1].models[model.id]).toEqual(model)
})

const agent = (name = "build") =>
  ({
    name,
    mode: "primary",
    permission: {},
    options: {},
  }) as Agent

describe("normalizeAgentList", () => {
  test("keeps array payloads", () => {
    expect(normalizeAgentList([agent("build"), agent("docs")])).toEqual([agent("build"), agent("docs")])
  })

  test("wraps a single agent payload", () => {
    expect(normalizeAgentList(agent("docs"))).toEqual([agent("docs")])
  })

  test("extracts agents from keyed objects", () => {
    expect(
      normalizeAgentList({
        build: agent("build"),
        docs: agent("docs"),
      }),
    ).toEqual([agent("build"), agent("docs")])
  })

  test("drops invalid payloads", () => {
    expect(normalizeAgentList({ name: "AbortError" })).toEqual([])
    expect(normalizeAgentList([{ name: "build" }, agent("docs")])).toEqual([agent("docs")])
  })
})

describe("directoryKey", () => {
  test("normalizes slashes", () => {
    expect(String(directoryKey("C:\\Repos\\tsttkx\\tech"))).toBe("C:/Repos/tsttkx/tech")
    expect(String(directoryKey("C:/Repos/tsttkx/tech"))).toBe("C:/Repos/tsttkx/tech")
  })

  test("preserves backslashes in posix paths", () => {
    expect(String(directoryKey("/tmp/foo\\bar"))).toBe("/tmp/foo\\bar")
  })

  test("trims trailing slashes without breaking roots", () => {
    expect(String(directoryKey("C:/Repos/tsttkx/tech/"))).toBe("C:/Repos/tsttkx/tech")
    expect(String(directoryKey("C:/"))).toBe("C:/")
    expect(String(directoryKey("/"))).toBe("/")
  })
})
