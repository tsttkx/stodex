import { expect, test } from "bun:test"
import React, { useEffect } from "react"
import { PassThrough } from "node:stream"
import { mkdtemp, mkdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { renderSync } from "@anthropic/ink"
import { UiSettingsProvider, useSettings } from "../src-claude/stodex/ui-settings"
import { useClaudeAiLimits } from "../src-claude/services/claudeAiLimitsHook"
import { currentLimits, emitStatusChange, statusListeners } from "../src-claude/services/claudeAiLimits"
import { extractConversationText } from "../src-claude/utils/sessionTitle"
import { findModifiedFiles } from "../src-claude/utils/filePersistence/outputsScanner"
import { getImageCreator, getImageProcessor } from "../src-claude/tools/FileReadTool/imageProcessor"
import type { Message } from "../src-claude/types/message"

test("native UI settings and limit notifications update consumers and release subscriptions", async () => {
  const previousLimits = currentLimits
  const previousListeners = statusListeners.size
  const observed: Array<{ tips: boolean; status: string }> = []
  function Consumer() {
    const settings = useSettings()
    const limits = useClaudeAiLimits()
    useEffect(() => {
      observed.push({ tips: settings.spinnerTipsEnabled, status: limits.status })
    }, [settings, limits])
    return null
  }
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: false })
  stdout.resume()
  emitStatusChange({ status: "rejected", unifiedRateLimitFallbackAvailable: false })
  const instance = renderSync(
    <UiSettingsProvider>
      <Consumer />
    </UiSettingsProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
    },
  )
  try {
    await until(() => observed.some((value) => value.tips && value.status === "rejected"))
    expect(statusListeners.size).toBe(previousListeners + 1)
    instance.rerender(
      <UiSettingsProvider value={{ spinnerTipsEnabled: false }}>
        <Consumer />
      </UiSettingsProvider>,
    )
    emitStatusChange({ status: "allowed", unifiedRateLimitFallbackAvailable: false })
    await until(() => observed.some((value) => !value.tips && value.status === "allowed"))
    expect(statusListeners.size).toBe(previousListeners + 1)
  } finally {
    instance.unmount()
    instance.cleanup()
    emitStatusChange(previousLimits)
  }
  expect(statusListeners.size).toBe(previousListeners)
})

test("session title input includes human context and skips legacy or malformed non-human origins", () => {
  const message = (text: string, origin?: unknown): Message => ({
    type: "user",
    uuid: randomUUID(),
    origin,
    message: { content: text },
  })
  expect(
    extractConversationText([
      message("first"),
      message("second", { kind: "human" }),
      message("hidden", "continuation"),
      message("hidden", { kind: "tool" }),
      message("hidden", {}),
      message("hidden", true),
      { ...message("hidden"), isMeta: true },
    ]),
  ).toBe("first\nsecond")
})

test("output scans use string filenames and the actual turn timestamp", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stodex-output-scan-"))
  try {
    await mkdir(path.join(directory, "nested"))
    await Bun.write(path.join(directory, "old.txt"), "old")
    await Bun.write(path.join(directory, "nested", "最新.txt"), "new")
    const start = Date.now() - 30_000
    await utimes(path.join(directory, "old.txt"), new Date(start - 60_000), new Date(start - 60_000))
    expect(await findModifiedFiles(start, directory)).toEqual([path.join(directory, "nested", "最新.txt")])
    expect(await findModifiedFiles(start, path.join(directory, "missing"))).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("image processor keeps real Sharp metadata, resize options, and cached loading", async () => {
  const create = await getImageCreator()
  const process = await getImageProcessor()
  expect(await getImageProcessor()).toBe(process)
  const source = await create({ create: { width: 12, height: 6, channels: 3, background: { r: 32, g: 64, b: 128 } } })
    .png()
    .toBuffer()
  const metadata = await process(source).metadata()
  expect([metadata.width, metadata.height, metadata.format]).toEqual([12, 6, "png"])
  const resized = await process(source).resize(6, 6, { fit: "inside", withoutEnlargement: true }).jpeg().toBuffer()
  const dimensions = await process(resized).metadata()
  expect([dimensions.width, dimensions.height, dimensions.format]).toEqual([6, 3, "jpeg"])
})

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await Bun.sleep(20)
  }
  throw new Error("UI state did not update")
}
