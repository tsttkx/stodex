import { describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { Cause, DateTime, Schema } from "effect"
import { Agent } from "../src/agent"
import { FileSystem } from "../src/filesystem"
import { Model } from "../src/model"
import { Project } from "../src/project"
import { Pty } from "../src/pty"
import { Question } from "../src/question"
import { Session } from "../src/session"
import { SessionEvent } from "../src/session-event"
import { SessionTodo } from "../src/session-todo"
import { DateTimeUtcFromMillis, optional } from "../src/schema"

describe("contract hygiene", () => {
  test.each([8640000000000001, -8640000000000001, Number.MAX_VALUE])(
    "invalid date %s fails through the schema channel",
    (value) => {
      const result = Schema.decodeUnknownExit(DateTimeUtcFromMillis)(value)
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        expect(Cause.hasFails(result.cause)).toBe(true)
        expect(Cause.hasDies(result.cause)).toBe(false)
      }
    },
  )

  test.each([0, -1, 1.5, -1.5, 8640000000000000, -8640000000000000])(
    "valid date %s round-trips normalized milliseconds",
    (value) => {
      const decoded = Schema.decodeUnknownSync(DateTimeUtcFromMillis)(value)
      expect(DateTime.toEpochMillis(decoded)).toBe(Math.trunc(value))
      expect(Schema.encodeSync(DateTimeUtcFromMillis)(decoded)).toBe(Math.trunc(value))
    },
  )

  test("optional properties preserve transformations and omit undefined while encoding", () => {
    const Value = Schema.Struct({ value: optional(Schema.FiniteFromString) })
    expect(Schema.decodeUnknownSync(Value)({ value: "1" })).toEqual({ value: 1 })
    expect(Schema.encodeSync(Value)({ value: 1 })).toEqual({ value: "1" })
    expect(Schema.encodeSync(Value)({ value: undefined })).toEqual({})
  })

  test("todo status and priority preserve arbitrary strings", () => {
    const decode = Schema.decodeUnknownSync(SessionTodo.Info)
    expect(decode({ content: "ship", status: "waiting", priority: "urgent" })).toEqual({
      content: "ship",
      status: "waiting",
      priority: "urgent",
    })
  })

  test("current ID constructors expose create", () => {
    expect(Question.ID.create()).toStartWith("que_")
    expect(Pty.ID.create()).toStartWith("pty_")
  })

  test("reusable public identifiers are stable and unique", () => {
    const identifiers = [
      Agent.Color,
      FileSystem.Submatch,
      Model.Ref,
      Model.Capabilities,
      Model.Cost,
      Model.Api,
      Project.Icon,
      Project.Commands,
      Project.Time,
      Project.Info,
      Pty.Info,
      Session.ListAnchor,
    ].map((schema) => schema.ast.annotations?.identifier)

    expect(identifiers.every((identifier) => typeof identifier === "string")).toBe(true)
    expect(new Set(identifiers).size).toBe(identifiers.length)
  })

  test("current source avoids Any and mutable contract wrappers", async () => {
    const files = [...new Bun.Glob("*.ts").scanSync(fileURLToPath(new URL("../src", import.meta.url)))].filter(
      (file) => !file.endsWith("-v1.ts"),
    )
    const source = await Promise.all(
      files.map((file) => Bun.file(new URL(`../src/${file}`, import.meta.url)).text()),
    ).then((values) => values.join("\n"))

    expect(source).not.toContain("Schema.Any")
    expect(source).not.toContain("Schema.mutable")
  })
})
