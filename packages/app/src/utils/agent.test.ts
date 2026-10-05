import { expect, test } from "bun:test"
import { agentColor, messageAgentColor } from "./agent"

test("custom agent names always resolve to a CSS color string", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "custom-agent"]) {
    expect(agentColor(name)).toMatch(/^var\(--[\w-]+\)$/)
    expect(agentColor(name)).toBe(agentColor(name))
    expect(agentColor(name, "#123456")).toBe("#123456")
  }
  expect(agentColor("PLAN")).toBe("var(--icon-agent-plan-base)")
  expect(messageAgentColor([{ role: "user", agent: "constructor" }], [])).toMatch(/^var\(--[\w-]+\)$/)
})
