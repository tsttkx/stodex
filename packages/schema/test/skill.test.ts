import path from "node:path"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Skill } from "../src/skill"
import { AbsolutePath } from "../src/schema"

test("skill mode accepts the four public states and rejects unknown states", () => {
  const decode = Schema.decodeUnknownOption(Skill.Mode)
  for (const mode of ["on", "name-only", "user-only", "off"] as const) expect(decode(mode).valueOrUndefined).toBe(mode)
  expect(decode("auto").valueOrUndefined).toBeUndefined()
  expect(decode(false).valueOrUndefined).toBeUndefined()
})

test("old skill info still encodes without optional mode or invocation fields", () => {
  const info = Skill.Info.make({ name: "docx", content: "Document instructions", location: AbsolutePath.make(path.resolve("docx/SKILL.md")) })
  const encoded = Schema.encodeSync(Skill.Info)(info)
  expect(Object.hasOwn(encoded, "mode")).toBe(false)
  expect(Object.hasOwn(encoded, "disableModelInvocation")).toBe(false)
  expect(Object.hasOwn(encoded, "userInvocable")).toBe(false)
  expect(Schema.encodeSync(Skill.Info)({ ...info, mode: "user-only", disableModelInvocation: true, userInvocable: true })).toMatchObject({ mode: "user-only", disableModelInvocation: true, userInvocable: true })
})
