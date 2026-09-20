import { describe, expect, test } from "bun:test"
import { parseArguments, substituteArguments } from "@opencode-ai/core/hook/arguments"

test("hook arguments preserve dollar sequences without repeated substitution", () => {
  expect(substituteArguments("Review $ARGUMENTS", "$&")).toBe("Review $&")
  expect(substituteArguments("First=$ARGUMENTS[0], Second=$1", "'$1' second")).toBe("First=$1, Second=second")
  expect(substituteArguments("$ARGUMENTS", "$ARGUMENTS")).toBe("$ARGUMENTS")
})

describe("Claude hook argument substitution", () => {
  test("parses quoted arguments and preserves variable syntax", () => {
    expect(parseArguments(`foo "hello world" '$HOME'`)).toEqual(["foo", "hello world", "$HOME"])
  })

  test("replaces full, indexed, and shorthand placeholders", () => {
    expect(substituteArguments("all=$ARGUMENTS first=$ARGUMENTS[0] second=$1", `one "two words"`)).toBe(
      `all=one "two words" first=one second=two words`,
    )
  })

  test("uses an empty string for missing indexes", () => {
    expect(substituteArguments("$ARGUMENTS[4]/$9", "one")).toBe("/")
  })

  test("appends non-empty arguments when no placeholder exists", () => {
    expect(substituteArguments("Review this hook", '{"hook_event_name":"Stop"}')).toBe(
      'Review this hook\n\nARGUMENTS: {"hook_event_name":"Stop"}',
    )
    expect(substituteArguments("Review this hook", "")).toBe("Review this hook")
  })
})
