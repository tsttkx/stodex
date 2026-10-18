import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createPromptAttachmentsCore } from "@/components/prompt-input/attachments"
import { createPromptState } from "@/context/prompt"

describe("prompt attachment session ownership", () => {
  test("pastes files exposed only through the clipboard file list", async () => {
    await createRoot(async (dispose) => {
      const prompt = createPromptState()
      const attachments = createPromptAttachmentsCore({
        capture: prompt.capture,
        editor: () => document.createElement("div"),
      })
      const clipboard = new DataTransfer()
      clipboard.items.add(new File(["# 中文附件\nFILE-PASTE-OK"], "test.md", { type: "text/markdown" }))
      // Some clipboard providers expose FileList without file-kind DataTransferItems.
      Object.defineProperty(clipboard, "files", { value: clipboard.files })
      Object.defineProperty(clipboard, "items", { value: [] })
      const event = new ClipboardEvent("paste", { clipboardData: clipboard, cancelable: true })
      await attachments.handlePaste(event)
      expect(event.defaultPrevented).toBe(true)
      expect(images(prompt)).toHaveLength(1)
      expect(images(prompt)[0]).toMatchObject({
        filename: "test.md",
        mime: "text/plain",
        dataUrl: `data:text/plain;base64,${Buffer.from("# 中文附件\nFILE-PASTE-OK").toString("base64")}`,
      })
      dispose()
    })
  })

  test("does not duplicate a pasted file exposed in both clipboard collections", async () => {
    await createRoot(async (dispose) => {
      const prompt = createPromptState()
      const attachments = createPromptAttachmentsCore({
        capture: prompt.capture,
        editor: () => document.createElement("div"),
      })
      const clipboard = new DataTransfer()
      clipboard.items.add(new File(["hello"], "test.md", { type: "text/markdown" }))
      await attachments.handlePaste(new ClipboardEvent("paste", { clipboardData: clipboard }))
      expect(images(prompt)).toHaveLength(1)
      dispose()
    })
  })

  test("adds an asynchronously read image to the session where the read started", async () => {
    await createRoot(async (dispose) => {
      const sessions = { A: createPromptState(), B: createPromptState() }
      let active: "A" | "B" = "A"
      const attachments = createPromptAttachmentsCore({
        capture: () => sessions[active].capture(),
        editor: () => document.createElement("div"),
      })
      const pending = attachments.addAttachment(new File([new Uint8Array(1024 * 1024)], "a.png", { type: "image/png" }))

      active = "B"
      await pending

      expect(images(sessions.A)).toHaveLength(1)
      expect(images(sessions.B)).toHaveLength(0)
      dispose()
    })
  })

  test("finishes the captured attachment after the active editor is removed", async () => {
    await createRoot(async (dispose) => {
      const prompt = createPromptState()
      let editor: HTMLDivElement | undefined = document.createElement("div")
      const attachments = createPromptAttachmentsCore({
        capture: prompt.capture,
        editor: () => editor,
      })
      const pending = attachments.addAttachment(new File([new Uint8Array(1024 * 1024)], "a.png", { type: "image/png" }))

      editor = undefined
      await pending

      expect(images(prompt)).toHaveLength(1)
      dispose()
    })
  })

  test("keeps every file in a batch on the session where the batch started", async () => {
    await createRoot(async (dispose) => {
      const sessions = { A: createPromptState(), B: createPromptState() }
      let active: "A" | "B" = "A"
      const attachments = createPromptAttachmentsCore({
        capture: () => sessions[active].capture(),
        editor: () => document.createElement("div"),
      })
      const pending = attachments.addAttachments([
        new File([new Uint8Array(1024 * 1024)], "first.png", { type: "image/png" }),
        new File([new Uint8Array(1024 * 1024)], "second.png", { type: "image/png" }),
      ])

      active = "B"
      await pending

      expect(images(sessions.A)).toHaveLength(2)
      expect(images(sessions.B)).toHaveLength(0)
      dispose()
    })
  })

  test("keeps a delayed native clipboard image on the session where paste started", async () => {
    await createRoot(async (dispose) => {
      const sessions = { A: createPromptState(), B: createPromptState() }
      const read = Promise.withResolvers<File | null>()
      let active: "A" | "B" = "A"
      const attachments = createPromptAttachmentsCore({
        capture: () => sessions[active].capture(),
        editor: () => document.createElement("div"),
      })
      const pending = attachments.addClipboardAttachment(read.promise)

      active = "B"
      read.resolve(new File([new Uint8Array(1024 * 1024)], "clipboard.png", { type: "image/png" }))
      await pending

      expect(images(sessions.A)).toHaveLength(1)
      expect(images(sessions.B)).toHaveLength(0)
      dispose()
    })
  })
})

function images(prompt: ReturnType<typeof createPromptState>) {
  return prompt.current().filter((part) => part.type === "image")
}
