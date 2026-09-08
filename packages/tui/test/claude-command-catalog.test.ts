import { describe, expect, test } from "bun:test"
import branch from "../src-claude/commands/branch/index"
import clear from "../src-claude/commands/clear/index"
import cost from "../src-claude/commands/cost/index"
import model from "../src-claude/commands/model/index"
import outputStyle from "../src-claude/commands/output-style/index"
import permissions from "../src-claude/commands/permissions/index"
import session from "../src-claude/commands/session/index"
import stats from "../src-claude/commands/stats/index"
import usage from "../src-claude/commands/usage/index"
import { createClaudeCommandCatalog } from "../src-ink/claude-command-catalog"
import type { StodexCommand } from "../src-ink/command"

const run = () => {}
const staticMetadata = (command: StodexCommand) => ({
  type: command.type,
  name: command.name,
  aliases: command.aliases,
  description: command.description,
  argumentHint: command.argumentHint,
})

describe("Claude command catalog source consistency", () => {
  test("copies exact Claude source metadata for static commands", () => {
    const commands = createClaudeCommandCatalog([
      { name: "clear", run },
      { name: "cost", run },
      { name: "stats", run },
      { name: "permissions", run },
      { name: "branch", run },
      { name: "output-style", run },
    ])

    expect(staticMetadata(commands.find((command) => command.name === "clear")!)).toEqual(staticMetadata(clear))
    expect(staticMetadata(commands.find((command) => command.name === "cost")!)).toEqual(staticMetadata(cost))
    expect(staticMetadata(commands.find((command) => command.name === "stats")!)).toEqual(staticMetadata(stats))
    expect(staticMetadata(commands.find((command) => command.name === "permissions")!)).toEqual(staticMetadata(permissions))
    expect(staticMetadata(commands.find((command) => command.name === "branch")!)).toEqual(staticMetadata(branch))
    expect(staticMetadata(commands.find((command) => command.name === "output-style")!)).toEqual(staticMetadata(outputStyle))
  })

  test("keeps Claude aliases on canonical rows without duplicate commands", () => {
    const commands = createClaudeCommandCatalog([
      { name: "clear", run },
      { name: "cost", run },
      { name: "stats", run },
      { name: "permissions", run },
      { name: "allowed-tools", run },
      { name: "branch", run },
      { name: "fork", run },
      { name: "model", aliases: ["models"], description: "Stodex model", run },
    ])

    expect(commands.find((command) => command.name === "clear")?.aliases).toEqual(["reset", "new"])
    expect(commands.find((command) => command.name === "cost")?.aliases).toBeUndefined()
    expect(commands.find((command) => command.name === "stats")?.aliases).toBeUndefined()
    expect(commands.find((command) => command.name === "permissions")?.aliases).toEqual(["allowed-tools"])
    expect(commands.find((command) => command.name === "branch")?.aliases).toEqual(branch.aliases)
    expect(commands.find((command) => command.name === "model")?.aliases).toBeUndefined()
    expect(commands.some((command) => ["new", "allowed-tools", "fork", "models"].includes(command.name))).toBe(false)
  })

  test("applies Claude availability and enablement before exposing commands", () => {
    const commands = createClaudeCommandCatalog([
      { name: "usage", run },
      { name: "session", run },
    ])

    expect(commands.some((command) => command.name === usage.name)).toBe(false)
    expect(commands.some((command) => command.name === session.name)).toBe(false)
  })

  test("adapts only provider-backed dynamic descriptions", () => {
    const command = createClaudeCommandCatalog([
      { name: "model", description: "Set the AI model for Claude Code (currently Stodex Test)", run },
    ])[0]

    expect(command?.name).toBe(model.name)
    expect(command?.type).toBe(model.type)
    expect(command?.argumentHint).toBe(model.argumentHint)
    expect(command?.description).toBe("Set the AI model for Claude Code (currently Stodex Test)")
  })

  test("preserves Claude hidden state", () => {
    const command = createClaudeCommandCatalog([{ name: "output-style", run }])[0]
    expect(command?.isHidden).toBe(outputStyle.isHidden)
  })
})
