import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Model } from "@stodex-ai/sdk/v2"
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

function panel(models: ModelChoice[], variant = "high") {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.resume()
  const selections: Array<{ model: string; effort?: string }> = []
  const view = (choices: ModelChoice[]) => (
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] })}
        subscribeToChanges={() => () => {}}
      >
        <ClaudeModelPanel
          models={choices}
          current={choices[0]}
          variant={variant}
          onCancel={() => {}}
          onSelect={(model, effort) => selections.push({ model: model.modelID, effort })}
        />
      </KeybindingSetup>
    </ThemeProvider>
  )
  const instance = renderSync(
    view(models),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return {
    selections,
    async update(choices: ModelChoice[]) {
      instance.rerender(view(choices))
      await Bun.sleep(80)
    },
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

test("changing the focused model preserves the session effort instead of applying a lower default", async () => {
  const harness = panel([
    choice("first", ["low", "high", "xhigh"]),
    choice("second", ["low", "medium", "high"], "medium"),
  ])
  try {
    await Bun.sleep(80)
    await harness.key("\u001b[C")
    await harness.key("\u001b[B")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "second", effort: "high" }])
  } finally {
    harness.close()
  }
})

test("online DeepSeek levels expose max and an unsupported saved choice cannot be silently submitted", async () => {
  const harness = panel([choice("deepseek-flash", ["none", "low", "high", "max"])])
  try {
    await Bun.sleep(80)
    await harness.key("\u001b[C")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "deepseek-flash", effort: "max" }])
  } finally {
    harness.close()
  }
  const stale = panel([choice("limited", ["low", "high"])], "max")
  try {
    await Bun.sleep(80)
    await stale.key("\r")
    expect(stale.selections).toEqual([])
    await stale.key("\u001b[D")
    await stale.key("\r")
    expect(stale.selections).toHaveLength(1)
    expect(["low", "high"]).toContain(stale.selections[0]!.effort)
  } finally {
    stale.close()
  }
})

test("catalog refresh cannot replace a selected max effort with the model default", async () => {
  const harness = panel([choice("refreshing", ["low", "high", "max"])])
  try {
    await Bun.sleep(80)
    await harness.key("\u001b[C")
    await harness.update([choice("refreshing", ["low", "high"])])
    await harness.key("\r")
    expect(harness.selections).toEqual([])
    await harness.key("\u001b[C")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "refreshing", effort: "high" }])
  } finally {
    harness.close()
  }
})

test("documented aliases start keyboard adjustment from the displayed effective effort", async () => {
  const model = choice("deepseek-flash", ["none", "low", "high", "max"])
  model.model.capabilities = { ...model.model.capabilities, reasoning: true }
  model.model.thinking = { mode: "effort", efforts: ["low", "high", "max"], effortMap: { xhigh: "high" } }
  const harness = panel([model], "xhigh")
  try {
    await Bun.sleep(80)
    await harness.key("\u001b[C")
    await harness.key("\r")
    expect(harness.selections).toEqual([{ model: "deepseek-flash", effort: "max" }])
  } finally {
    harness.close()
  }
})
