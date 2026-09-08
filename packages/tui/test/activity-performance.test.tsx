import { expect, test } from "bun:test"
import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages.mjs"
import { AlternateScreen, instances, renderSync, ScrollBox, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import type { Frame, FrameEvent } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { ClaudeAppStateProvider, Messages, presentationTools } from "../src-claude/stodex/runtime"
import { createAssistantMessage, createUserMessage } from "../src-claude/utils/messages"
import { computeWheelStep, initWheelAccel } from "../src-claude/components/ScrollKeybindingHandler"

test.each(["Bash", "Thinking"])("long %s activity keeps its content through expansion and scrolling", async name => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const scrollRef = React.createRef<ScrollBoxHandle>()
  const frames: (FrameEvent & { at: number })[] = []
  const content = Array.from({ length: 1000 }, (_, index) => name === "Bash"
    ? `\u001b[32mROW_${index}\u001b[0m 中文内容 ${"colored text ".repeat(8)}`
    : `ROW_${index} **思考内容** ${"reasoning text ".repeat(8)}`).join("\n")
  const assistant = createAssistantMessage({ content: [name === "Bash"
    ? { type: "tool_use", id: "long-activity", name: "Bash", input: { command: "long output" } }
    : { type: "thinking", thinking: content, thinkingDurationMs: 63000 }] as BetaContentBlock[] })
  const messages = name === "Bash" ? [assistant, createUserMessage({
    content: [{ type: "tool_result", tool_use_id: "long-activity", content }],
    toolUseResult: { stdout: content, stderr: "", interrupted: false },
    sourceToolAssistantUUID: assistant.uuid,
  })] : [assistant]
  const instance = renderSync(<ThemeProvider initialState="dark"><ClaudeAppStateProvider><AlternateScreen>
    <ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column">
      <Messages messages={messages} tools={presentationTools} commands={[]} verbose={false} toolJSX={null}
        toolUseConfirmQueue={[]} inProgressToolUseIDs={new Set()} isMessageSelectorVisible={false}
        conversationId={`performance-${name}`} screen="prompt" streamingToolUses={[]} isLoading={false} hideLogo scrollRef={scrollRef} />
    </ScrollBox>
  </AlternateScreen></ClaudeAppStateProvider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false, onFrame: event => frames.push({ ...event, at: performance.now() }),
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  const display = ink as unknown as { frontFrame: Frame }
  const screen = () => Array.from({ length: display.frontFrame.screen.height }, (_, row) =>
    Array.from({ length: display.frontFrame.screen.width }, (_, column) => cellAt(display.frontFrame.screen, column, row)?.char ?? "").join(""),
  ).join("\n")
  const waitFor = async (predicate: (value: string) => boolean) => {
    for (let index = 0; index < 750; index++) {
      if (predicate(screen())) return screen()
      await Bun.sleep(20)
    }
    throw new Error(`Timed out:\n${screen()}`)
  }
  try {
    ink?.setAltScreenActive(true)
    scrollRef.current?.scrollTo(0)
    const label = name === "Bash" ? "Ran 1 shell command" : "Thought for 1m 3s"
    const collapsed = await waitFor(value => value.includes(label))
    const lines = collapsed.split("\n")
    const row = lines.findIndex(line => line.includes(label))
    frames.length = 0
    const start = performance.now()
    expect(ink?.dispatchClick(lines[row]!.indexOf(label), row)).toBe(true)
    await waitFor(value => value.includes("ROW_"))
    const expandMs = performance.now() - start
    scrollRef.current?.scrollTo(0)
    await waitFor(value => value.includes("ROW_0"))
    frames.length = 0
    const samples: number[] = []
    for (let index = 1; index <= 12; index++) {
      const start = performance.now()
      scrollRef.current?.scrollTo(index * 40)
      await waitFor(() => scrollRef.current?.getScrollTop() === index * 40 && !screen().includes("ROW_0 "))
      await Bun.sleep(20)
      samples.push(performance.now() - start)
      expect(screen().trim()).not.toBe("")
    }
    scrollRef.current?.scrollToBottom()
    await waitFor(value => value.includes("ROW_999"))
    await Bun.write(`../../.tmp/activity-performance-${name}.json`, JSON.stringify({
      expandMs,
      scrollMaxMs: Math.max(...samples),
      frameMaxMs: Math.max(...frames.map(frame => frame.durationMs)),
      rendererMaxMs: Math.max(...frames.map(frame => frame.phases?.renderer ?? 0)),
      yogaMaxMs: Math.max(...frames.map(frame => frame.phases?.yoga ?? 0)),
    }, null, 2))
    scrollRef.current?.scrollTo(500)
    await waitFor(() => scrollRef.current?.getScrollTop() === 500)
    frames.length = 0
    const wheel = initWheelAccel(process.env.TERM_PROGRAM === "vscode", 1)
    for (const direction of [-1, 1] as const) {
      const before = scrollRef.current!.getScrollTop()
      for (let index = 0; index < 40; index++) {
        scrollRef.current?.scrollBy(direction * computeWheelStep(wheel, direction, performance.now()))
        await Bun.sleep(16)
        expect(screen().trim()).not.toBe("")
      }
      await waitFor(() => !scrollRef.current?.getPendingDelta())
      expect((scrollRef.current!.getScrollTop() - before) * direction).toBeGreaterThan(0)
    }
    await Bun.write(`../../.tmp/activity-wheel-${name}.json`, JSON.stringify({
      frames: frames.length,
      frameMaxMs: Math.max(...frames.map(frame => frame.durationMs)),
      gapMaxMs: Math.max(...frames.slice(1).map((frame, index) => frame.at - frames[index]!.at)),
      rendererMaxMs: Math.max(...frames.map(frame => frame.phases?.renderer ?? 0)),
      commitMaxMs: Math.max(...frames.map(frame => frame.phases?.commit ?? 0)),
    }, null, 2))
    scrollRef.current?.scrollTo(0)
    const expanded = await waitFor(value => value.includes(name === "Bash" ? "Bash(" : "Thinking"))
    const expandedLines = expanded.split("\n")
    const header = name === "Bash" ? "Bash(" : "Thinking"
    const expandedRow = expandedLines.findIndex(line => line.includes(header))
    expect(ink?.dispatchClick(expandedLines[expandedRow]!.indexOf(header), expandedRow)).toBe(true)
    expect(await waitFor(value => value.includes(label))).not.toContain("ROW_")
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
}, 60000)
