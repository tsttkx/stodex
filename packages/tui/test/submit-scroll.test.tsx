import { expect, test } from "bun:test"
import { AlternateScreen, instances, renderSync, ScrollBox, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { ClaudeAppStateProvider, Messages, presentationTools } from "../src-claude/stodex/runtime"
import { createUserMessage } from "../src-claude/utils/messages"
import { AppStoreContext, type AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import { Transcript } from "../src-ink/transcript"

test.each([100, 60])("the Stodex welcome stays above the first message at %s columns", async columns => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  const previousTerminal = process.env.TERM_PROGRAM
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  process.env.TERM_PROGRAM = "kitty"
  const store = createStore<AppState>({
    loading: false, commandsLoading: false, sessionID: "submit-session", permissionMode: "default", editorMode: "normal",
    sessions: [], dreamSessions: [], messages: {}, todos: {}, status: {}, liveActivity: {}, hookActivities: {}, pendingInputs: {},
    recentActivity: [{ sessionID: "recent", prompt: "FIRST_REAL_USER_MESSAGE\nSECOND_LINE_HIDDEN" }],
    providers: [], models: [], agents: [], commands: [], skills: [], permissions: [], questions: [], ideConnections: {},
    notifications: { current: null, queue: [] },
  })
  const stdout = Object.assign(new PassThrough(), { columns, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const scrollRef = React.createRef<ScrollBoxHandle>()
  const instance = renderSync(<ThemeProvider initialState="dark"><ClaudeAppStateProvider><AppStoreContext value={store}>
    <AlternateScreen><ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column" stickyScroll>
      <Transcript scrollRef={scrollRef} hideLogo={false} version="9.9.9" directory="D:\workspace" webUrl="http://127.0.0.1:58212/?auth_token=c3RvZGV4OnRlc3Q%3D" />
    </ScrollBox></AlternateScreen>
  </AppStoreContext></ClaudeAppStateProvider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  const screen = () => {
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) => Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? "").join("")).join("\n")
  }
  try {
    ink?.setAltScreenActive(true)
    scrollRef.current?.scrollToBottom()
    await Bun.sleep(100)
    expect(screen()).toContain("Stodex v9.9.9")
    expect(screen()).toContain("D:\\workspace")
    expect(screen()).toContain("▄██████▄")
    expect(screen()).toContain("Web UI")
    expect(screen()).toContain("http://127.0.0.1:58212")
    expect(screen()).not.toContain("auth_token")
    expect(screen()).not.toContain("c3RvZGV4OnRlc3Q")
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    expect(Array.from({ length: frame.height }, (_, y) =>
      Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.hyperlink),
    ).flat()).toContain("http://127.0.0.1:58212/?auth_token=c3RvZGV4OnRlc3Q%3D")
    await Bun.write(`../../.tmp/stodex-welcome-${columns}.txt`, screen())
    scrollRef.current?.scrollToBottom()
    store.setState(current => ({ ...current, messages: { "submit-session": [{
      info: { id: "message-submit", sessionID: "submit-session", role: "user", time: { created: 1 }, agent: "general", model: { providerID: "test", modelID: "test" } },
      parts: [{ id: "part-submit", sessionID: "submit-session", messageID: "message-submit", type: "text", text: "FIRST_SUBMITTED_MESSAGE" }],
    }] } }))
    for (let index = 0; index < 250 && !screen().includes("FIRST_SUBMITTED_MESSAGE"); index++) await Bun.sleep(20)
    expect(screen()).toContain("FIRST_SUBMITTED_MESSAGE")
    expect(screen().match(/Stodex v9.9.9/g)?.length).toBe(1)
    if (columns >= 70) {
      expect(screen()).toContain("Tips for getting started")
      expect(screen()).toContain("Recent activity")
      expect(screen()).toContain("FIRST_REAL_USER_MESSAGE")
      expect(screen()).not.toContain("SECOND_LINE_HIDDEN")
      expect(screen()).not.toContain("session_memory")
    }
    expect(screen()).not.toContain("Claude Code")
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previousTerminal === undefined) delete process.env.TERM_PROGRAM
    if (previousTerminal !== undefined) process.env.TERM_PROGRAM = previousTerminal
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
}, 15000)

test("submitting after browsing history follows the new message instead of the welcome header", async () => {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const scrollRef = React.createRef<ScrollBoxHandle>()
  const history = Array.from({ length: 100 }, (_, index) => createUserMessage({ content: `HISTORY_ROW_${index}` }))
  const view = (messages: typeof history) => <ThemeProvider initialState="dark"><ClaudeAppStateProvider><AlternateScreen>
    <ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column" stickyScroll>
      <Messages messages={messages} tools={presentationTools} commands={[]} verbose={false} toolJSX={null}
        toolUseConfirmQueue={[]} inProgressToolUseIDs={new Set()} isMessageSelectorVisible={false}
        conversationId="submit-scroll" screen="prompt" streamingToolUses={[]} isLoading={false} scrollRef={scrollRef} />
    </ScrollBox>
  </AlternateScreen></ClaudeAppStateProvider></ThemeProvider>
  const instance = renderSync(view(history), { stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  const screen = () => {
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: frame.height }, (_, y) => Array.from({ length: frame.width }, (_, x) => cellAt(frame, x, y)?.char ?? "").join("")).join("\n")
  }
  const waitFor = async (text: string) => {
    for (let index = 0; index < 250; index++) {
      if (screen().includes(text)) return
      await Bun.sleep(20)
    }
    throw new Error(`Missing ${text} at ${scrollRef.current?.getScrollTop()}/${scrollRef.current?.getScrollHeight()}:\n${screen()}`)
  }
  try {
    ink?.setAltScreenActive(true)
    scrollRef.current?.scrollToBottom()
    await waitFor("HISTORY_ROW_99")
    scrollRef.current?.scrollTo(0)
    await waitFor("Stodex")
    scrollRef.current?.scrollToBottom()
    instance.rerender(view([...history, createUserMessage({ content: "NEW_SUBMITTED_MESSAGE" })]))
    await waitFor("NEW_SUBMITTED_MESSAGE")
    await Bun.sleep(100)
    expect(screen()).toContain("NEW_SUBMITTED_MESSAGE")
    expect(screen()).not.toContain("Welcome back!")
    expect(scrollRef.current?.getScrollTop()).toBeGreaterThan(0)
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
}, 15000)
