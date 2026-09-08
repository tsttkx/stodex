import { expect, test } from "bun:test"
import { normalizePlugins, removePlugin } from "../src-ink/claude-plugin-panel"

test("Claude plugin boundary lists configured string and tuple plugins by scope", () => {
  expect(normalizePlugins({
    global: { plugin: ["global-plugin", ["global-options", { enabled: true }], 42] },
    project: { plugin: ["project-plugin"] },
  })).toEqual([
    { id: "global-plugin", scope: "global", value: "global-plugin" },
    { id: "global-options", scope: "global", value: ["global-options", { enabled: true }] },
    { id: "project-plugin", scope: "project", value: "project-plugin" },
  ])
})

test("Claude plugin removal preserves remaining configured entries", () => {
  expect(removePlugin({ plugin: ["keep", ["remove", { enabled: true }]] }, "remove")).toEqual({ plugin: ["keep"] })
})
