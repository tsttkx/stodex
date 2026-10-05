import { expect, test } from "bun:test"
import { InputEvent, parseBindings, resolveKeyWithChordState } from "@anthropic/ink"
import { INITIAL_STATE, parseMultipleKeypresses } from "../../ink/src/core/parse-keypress"

test("legacy and Ink resolvers honor equivalent modifier unbindings", async () => {
  const legacy = await import("../src-claude/keybindings/resolver")
  const key = parseMultipleKeypresses(INITIAL_STATE, "\x1bk")[0][0]
  if (!key || key.kind !== "key") throw new Error("Missing parsed key")
  const event = new InputEvent(key)
  for (const resolve of [resolveKeyWithChordState, legacy.resolveKeyWithChordState]) {
    const bindings = parseBindings([
      {
        context: "Global",
        bindings: {
          "alt+k x": "test:chord",
          "meta+k x": null,
          "alt+k": "test:single",
        },
      },
    ])
    expect(resolve(event.input, event.key, ["Global"], bindings, null)).toEqual({
      type: "match",
      action: "test:single",
    })
    const restored = parseBindings([{ context: "Global", bindings: { "meta+k x": "test:chord" } }])
    expect(resolve(event.input, event.key, ["Global"], restored, null)).toHaveProperty("type", "chord_started")
  }
})
