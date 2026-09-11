import { describe, expect, test } from "bun:test"
import { formatPastedTextRef, resolvePromptSubmission } from "../src-ink/claude-prompt"
import { maybeTruncateInput } from "../src-ink/claude/inputPaste"
import { getPromptMode, getPromptValue } from "../src-ink/prompt-history"
import {
  clearCommandQueue,
  dequeue,
  enqueue,
  popAllEditable,
} from "../src-ink/claude/commandQueue"

describe("Claude prompt submission boundary", () => {
  test("expands pasted text before dispatching a prompt", () => {
    const result = resolvePromptSubmission(
      `review ${formatPastedTextRef(1, 2)}`,
      { 1: { id: 1, type: "text", content: "the pasted diff" } },
      [],
      [],
    )
    expect(result).toEqual({ type: "prompt", text: "review the pasted diff" })
  })

  test("restores a truncated long input and existing paste references before submission", () => {
    const existing = { id: 3, type: "text" as const, content: "the original pasted diff" }
    const input = `review ${formatPastedTextRef(3, 0)}\n${"long input\n".repeat(1_200)}`
    const result = maybeTruncateInput(input, { 3: existing })

    expect(result.newInput.length).toBeLessThan(1_100)
    expect(result.newPastedContents[3]).toBe(existing)
    expect(result.newPastedContents[4]).toMatchObject({ id: 4, type: "text" })
    expect(resolvePromptSubmission(result.newInput, result.newPastedContents, [], [])).toEqual({
      type: "prompt",
      text: input.replace(formatPastedTextRef(3, 0), existing.content),
    })
  })

  test("leaves input at the truncation threshold unchanged", () => {
    const input = "a".repeat(10_000)
    const pasted = { 2: { id: 2, type: "text" as const, content: "saved paste" } }
    const result = maybeTruncateInput(input, pasted)
    expect(result.newInput).toBe(input)
    expect(result.newPastedContents).toBe(pasted)
  })

  test("recognizes Claude exit aliases", () => {
    expect(resolvePromptSubmission(":q!", {}, [], [])).toEqual({ type: "exit" })
    expect(resolvePromptSubmission("quit", {}, [], [])).toEqual({ type: "exit" })
  })

  test("dispatches local commands with or without an optional argument hint", () => {
    const run = () => {}
    const command = { type: "local-jsx" as const, name: "theme", description: "Choose a theme", argumentHint: "name", load: async () => ({ call: async () => null }) }
    const handler = { name: "theme", run }
    expect(resolvePromptSubmission("/theme dark", {}, [command], [handler])).toMatchObject({
      type: "command",
      command,
      run,
      arguments: "dark",
    })
    const noHint = { type: "local-jsx" as const, name: "theme", description: "Choose a theme", load: async () => ({ call: async () => null }) }
    expect(resolvePromptSubmission("/theme dark", {}, [noHint], [handler])).toMatchObject({
      type: "command",
      command: noHint,
      run,
      arguments: "dark",
    })
  })

  test("dispatches CCB aliases with arguments to the canonical command", () => {
    const run = () => {}
    const command = {
      type: "local-jsx" as const,
      name: "local-memory",
      aliases: ["lm"],
      description: "Manage local memory stores",
      argumentHint: "[list | create STORE]",
      load: async () => ({ call: async () => null }),
    }
    const handler = { name: "local-memory", run }
    const result = resolvePromptSubmission("/lm list", {}, [command], [handler])
    expect(result).toMatchObject({ type: "command", command, run, arguments: "list" })
  })

  test("uses the latest CCB model command without the removed models alias", () => {
    const run = () => {}
    const command = { type: "local-jsx" as const, name: "model", description: "Choose a model", argumentHint: "[model]", load: async () => ({ call: async () => null }) }
    const handler = { name: "model", run }
    expect(resolvePromptSubmission("/models", {}, [command], [handler])).toEqual({ type: "prompt", text: "/models" })
    expect(resolvePromptSubmission("/model openai/gpt", {}, [command], [handler])).toMatchObject({ type: "command", command, run, arguments: "openai/gpt" })
  })

  test("keeps Claude prompt and bash mode boundaries explicit", () => {
    expect(getPromptMode("!git status")).toBe("bash")
    expect(getPromptValue("!git status")).toBe("git status")
    expect(getPromptMode("explain this")).toBe("prompt")
  })

  test("dequeues Claude priorities FIFO within each priority", () => {
    clearCommandQueue()
    enqueue({ value: "later", mode: "prompt", priority: "later" })
    enqueue({ value: "first", mode: "prompt", priority: "next" })
    enqueue({ value: "urgent", mode: "prompt", priority: "now" })
    enqueue({ value: "second", mode: "prompt", priority: "next" })
    expect(dequeue()?.value).toBe("urgent")
    expect(dequeue()?.value).toBe("first")
    expect(dequeue()?.value).toBe("second")
    expect(dequeue()?.value).toBe("later")
    expect(dequeue()).toBeUndefined()
  })

  test("pops editable queued prompts and leaves metadata commands", () => {
    clearCommandQueue()
    enqueue({ value: "system event", mode: "prompt", priority: "later", isMeta: true })
    enqueue({ value: "queued one", mode: "prompt", priority: "next" })
    enqueue({ value: "queued two", mode: "bash", priority: "next" })
    expect(popAllEditable("draft", 2)).toEqual({
      text: "queued one\nqueued two\ndraft",
      cursorOffset: 24,
    })
    expect(dequeue()?.value).toBe("system event")
    clearCommandQueue()
  })
})
