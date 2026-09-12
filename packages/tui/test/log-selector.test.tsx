import { expect, test } from "bun:test"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { getOriginalCwd } from "../src-claude/bootstrap/state"
import { LogSelector } from "../src-claude/components/LogSelector"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import type { LogOption } from "../src-claude/types/logs"

test("native log selector reuses its cache through empty, populated, search and resized views", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const chunks: string[] = []
  stdout.on("data", chunk => chunks.push(chunk.toString()))
  const selected: LogOption[] = []
  const searches: string[] = []
  const view = (logs: LogOption[], width = 100) => <KeybindingSetup loadBindings={() => ({
    bindings: parseBindings([
      { context: "Select", bindings: { up: "select:previous", down: "select:next", enter: "select:accept", escape: "select:cancel" } },
      { context: "Confirmation", bindings: { escape: "confirm:no" } },
    ]), warnings: [],
  })} subscribeToChanges={() => () => {}}>
    <ThemeProvider initialState="dark"><ClaudeAppStateProvider>
      <LogSelector logs={logs} maxHeight={25} forceWidth={width} onSelect={log => selected.push(log)}
        onAgenticSearch={async query => { searches.push(query); return [] }} />
    </ClaudeAppStateProvider></ThemeProvider>
  </KeybindingSetup>
  const instance = renderSync(view([]), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  async function frame(check: (text: string) => boolean) {
    const deadline = Date.now() + 4000
    let current = ""
    while (Date.now() < deadline) {
      const start = chunks.length
      instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
      await Bun.sleep(50)
      current = stripAnsi(chunks.slice(start).join("")).replace(/\s/g, "")
      if (check(current)) return current
    }
    throw new Error(`Log selector did not update: ${current}`)
  }
  const alpha = log("alpha", "Alpha review")
  const beta = log("beta", "Beta workflow")
  try {
    await Bun.sleep(50)
    instance.rerender(view([alpha, beta]))
    expect(await frame(text => text.includes("Alphareview") && text.includes("Betaworkflow")))
      .not.toContain("SearchdeeplyusingClaude")
    stdin.write("beta")
    const searched = await frame(text => text.includes("TypetoSearch") && text.includes("Betaworkflow") && !text.includes("Alphareview"))
    expect(searched).not.toContain("SearchdeeplyusingClaude")
    instance.rerender(view([alpha, beta, log("gamma", "Gamma session")], 60))
    expect(await frame(text => text.includes("Betaworkflow") && text.includes("TypetoSearch"))).not.toContain("Gammasession")
    stdin.write("\r")
    await frame(text => text.includes("Ctrl+Rtorename") && text.includes("Betaworkflow"))
    stdin.write("\r")
    const deadline = Date.now() + 3000
    while (!selected.length && Date.now() < deadline) await Bun.sleep(25)
    expect(selected).toEqual([beta])
    expect(searches).toEqual([])
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function log(sessionId: string, title: string): LogOption {
  return {
    date: "2026-09-13", messages: [], value: 0,
    created: new Date("2026-09-13T00:00:00Z"), modified: new Date("2026-09-13T00:01:00Z"),
    firstPrompt: title, customTitle: title, messageCount: 1, isSidechain: false,
    sessionId, projectPath: getOriginalCwd(),
  }
}
