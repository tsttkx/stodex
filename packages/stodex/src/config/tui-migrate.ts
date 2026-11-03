import path from "path"
import fs from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { type ParseError as JsoncParseError, applyEdits, modify, parse as parseJsonc } from "jsonc-parser"
import { Option, Schema } from "effect"
import { TuiConfig } from "@stodex-ai/tui/config"
import { Flag } from "@stodex-ai/core/flag/flag"
import { Global } from "@stodex-ai/core/global"
import { Filesystem } from "@/util/filesystem"
import * as ConfigPaths from "@/config/paths"

const TUI_SCHEMA_URL = "https://opencode.ai/tui.json"

const decodeTheme = Schema.decodeUnknownOption(Schema.String)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
const decodeScrollSpeed = Schema.decodeUnknownOption(TuiConfig.ScrollSpeed)
const decodeScrollAcceleration = Schema.decodeUnknownOption(TuiConfig.ScrollAcceleration)
const decodeDiffStyle = Schema.decodeUnknownOption(TuiConfig.DiffStyle)

interface MigrateInput {
  cwd: string
  directories: string[]
}

/**
 * Migrates tui-specific keys (theme, keybinds, tui) from stodex.json files
 * into dedicated tui.json files. Migration is performed per-directory and
 * skips only locations where a tui.json already exists.
 */
export async function migrateTuiConfig(input: MigrateInput) {
  const stodex = await stodexFiles(input)
  for (const file of stodex) {
    const source = await Filesystem.readText(file).catch(() => undefined)
    if (!source) continue
    const errors: JsoncParseError[] = []
    const data = parseJsonc(source, errors, { allowTrailingComma: true })
    if (errors.length || !data || typeof data !== "object" || Array.isArray(data)) continue

    const theme = decodeTheme("theme" in data ? data.theme : undefined)
    const keybinds = decodeRecord("keybinds" in data ? data.keybinds : undefined)
    const legacyTui = decodeRecord("tui" in data ? data.tui : undefined)
    const extracted = {
      theme: Option.getOrUndefined(theme),
      keybinds: Option.getOrUndefined(keybinds),
      tui: Option.getOrUndefined(legacyTui),
    }
    const tui = extracted.tui ? normalizeTui(extracted.tui) : undefined
    if (extracted.theme === undefined && extracted.keybinds === undefined && !tui) continue

    const target = path.join(path.dirname(file), "tui.json")
    const targetExists = await Filesystem.exists(target)
    if (targetExists) continue

    const payload: Record<string, unknown> = {
      $schema: TUI_SCHEMA_URL,
    }
    if (extracted.theme !== undefined) payload.theme = extracted.theme
    if (extracted.keybinds !== undefined) payload.keybinds = extracted.keybinds
    if (tui) Object.assign(payload, tui)

    const wrote = await publishMigrationFile(target, JSON.stringify(payload, null, 2)).catch(() => false)
    if (!wrote) continue

    const stripped = await backupAndStripLegacy(file, source)
    if (!stripped) continue
  }
}

function normalizeTui(data: Record<string, unknown>):
  | {
      scroll_speed: number | undefined
      scroll_acceleration: { enabled: boolean } | undefined
      diff_style: "auto" | "stacked" | undefined
    }
  | undefined {
  const parsed = {
    scroll_speed: Option.getOrUndefined(decodeScrollSpeed(data.scroll_speed)),
    scroll_acceleration: Option.getOrUndefined(decodeScrollAcceleration(data.scroll_acceleration)),
    diff_style: Option.getOrUndefined(decodeDiffStyle(data.diff_style)),
  }
  return parsed.scroll_speed === undefined &&
    parsed.diff_style === undefined &&
    parsed.scroll_acceleration === undefined
    ? undefined
    : parsed
}

async function backupAndStripLegacy(file: string, source: string) {
  const backup = file + ".tui-migration.bak"
  const hasBackup = await Filesystem.exists(backup)
  const backed = hasBackup
    ? true
    : await publishMigrationFile(backup, source).catch((error: unknown) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST"
          ? Filesystem.exists(backup)
          : false,
      )
  if (!backed) return false

  const text = ["theme", "keybinds", "tui"].reduce((acc, key) => {
    const edits = modify(acc, [key], undefined, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    if (!edits.length) return acc
    return applyEdits(acc, edits)
  }, source)

  return fs.realpath(file)
    .then(async (target) => {
      const original = await fs.stat(target)
      if (!original.isFile()) return false
      return publishMigrationFile(target, text, { source, mode: original.mode })
    })
    .catch(() => false)
}

async function publishMigrationFile(file: string, text: string, previous?: { source: string; mode: number }) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tui-migration.tmp`)
  // Acquire our temporary file exclusively before entering cleanup; a collision
  // must never remove another writer's file.
  const handle = await fs.open(temporary, "wx", previous?.mode)
  try {
    await handle.writeFile(text)
    if (previous) await handle.chmod(previous.mode & 0o7777)
    await handle.close()
    if (previous) {
      await fs.access(file, fs.constants.W_OK)
      // Preserve edits observed since the initial read. This is not a global
      // configuration transaction; other writers can still race the rename.
      if (await fs.readFile(file, "utf8") !== previous.source) return false
      await fs.rename(temporary, file)
    } else {
      // link publishes a complete file without replacing a concurrently created
      // tui.json or backup. copyFile/rename cannot provide both guarantees.
      await fs.link(temporary, file)
    }
    return true
  } finally {
    await handle.close().catch(() => undefined)
    await fs.unlink(temporary).catch(() => undefined)
  }
}

async function stodexFiles(input: { directories: string[]; cwd: string }) {
  const files = [
    ...ConfigPaths.fileInDirectory(Global.make().config, "stodex"),
    ...(await Filesystem.findUp(["stodex.json", "stodex.jsonc"], input.cwd, undefined, { rootFirst: true })),
  ]
  for (const dir of new Set(input.directories)) {
    files.push(...ConfigPaths.fileInDirectory(dir, "stodex"))
  }
  if (Flag.STODEX_CONFIG) files.push(Flag.STODEX_CONFIG)

  const existing = await Promise.all(
    [...new Set(files)].map(async (file) => {
      const ok = await Filesystem.exists(file)
      return ok ? file : undefined
    }),
  )
  return existing.filter((file): file is string => !!file)
}
