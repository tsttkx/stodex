import { expect, test } from "bun:test"
import { webPlanAction } from "./web-plan-command"

test("plan only submits a description when first enabling plan mode", () => {
  expect(webPlanAction("default", "")).toEqual({ type: "enable", prompt: undefined })
  expect(webPlanAction("default", "open")).toEqual({ type: "enable", prompt: undefined })
  expect(webPlanAction("default", "Implement a plan")).toEqual({ type: "enable", prompt: "Implement a plan" })
  expect(webPlanAction("plan", "Implement a plan")).toEqual({ type: "view" })
  expect(webPlanAction("plan", "open file")).toEqual({ type: "edit" })
  expect(webPlanAction("plan", "OPEN")).toEqual({ type: "view" })
})
