import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Model } from "@opencode-ai/sdk/v2"
import { ClaudeModelPanel } from "../src-ink/claude-model-panel"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"
import type { ModelChoice } from "../src-ink/state"

function choice(id: string, levels: string[], effort = "high"): ModelChoice {
  return {
    providerID: "test",
    providerName: "Test",
    modelID: id,
    model: {
      id,
      name: id,
      variants: Object.fromEntries(levels.map((level) => [level, {}])),
      options: { reasoningEffort: effort },
    } as Model,
  }
}

function panel(models: ModelChoice[]) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.resume()
  const selections: Array<{ model: string; effort?: string }> = []
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] })}
        subscribeToChanges={() => () => {}}
      >
        <ClaudeModelPanel
          models={models}
          current={models[0]}
          variant="high"
          onCancel={() => {}}
          onSelect={(model, effort) => selections.push({ model: model.modelID, effort })}
        />
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return {
    selections,
    async key(value: string) {
      stdin.write(value)
      await Bun.sleep(80)
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test.each([
  ["xhigh", 1],
  ["max", 2],
  ["none", 3],
  ["minimal", 4],
] as const)("model picker can select %s effort with the keyboard", async (effort, steps) => {
  const harness = panel([choice("reasoning", ["none", "minimal", "low", "medium", "high", "xhigh", "max"])])
  try {
    await Bun.sleep(80)
    for (let index = 0; index < steps; index++) await harness.key("\u001b[C")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "reasoning", effort }])
  } finally {
    harness.close()
  }
})

test("changing the focused model resolves its own default and sends that displayed effort", async () => {
  const harness = panel([
    choice("first", ["low", "high", "xhigh"]),
    choice("second", ["low", "medium", "high"], "medium"),
  ])
  try {
    await Bun.sleep(80)
    await harness.key("\u001b[C")
    await harness.key("\u001b[B")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "second", effort: "medium" }])
  } finally {
    harness.close()
  }
})
