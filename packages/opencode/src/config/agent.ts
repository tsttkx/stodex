export * as ConfigAgent from "./agent"

import path from "path"
import { Glob } from "@opencode-ai/core/util/glob"
import { ConfigAgentV1 } from "@opencode-ai/core/v1/config/agent"
import type { DeepMutable } from "@opencode-ai/core/schema"
import { configEntryNameFromPath } from "./entry-name"
import * as ConfigMarkdown from "./markdown"
import { ConfigParse } from "./parse"
import { errorMessage } from "@/util/error"

export type FailedFile = {
  path: string
  error: string
}

export async function load(dir: string, report?: (failure: FailedFile) => void) {
  const result: Record<string, DeepMutable<ConfigAgentV1.Info>> = {}
  for (const item of await Glob.scan("{agent,agents}/**/*.md", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
  })) {
    const md = await ConfigMarkdown.parse(item).catch((error) => {
      report?.({ path: item, error: errorMessage(error) })
      return undefined
    })
    if (!md) continue

    const name = configEntryNameFromPath(path.relative(dir, item), ["agent/", "agents/"])

    const config = {
      name,
      ...md.data,
      prompt: md.content.trim(),
    }
    const parsed = await Promise.resolve(config)
      .then((value) => ConfigParse.schema(ConfigAgentV1.Info, value, item))
      .catch((error) => {
        report?.({ path: item, error: errorMessage(error) })
        return undefined
      })
    if (parsed) result[config.name] = structuredClone(parsed) as DeepMutable<ConfigAgentV1.Info>
  }
  return result
}

export async function loadMode(dir: string, report?: (failure: FailedFile) => void) {
  const result: Record<string, DeepMutable<ConfigAgentV1.Info>> = {}
  for (const item of await Glob.scan("{mode,modes}/*.md", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
  })) {
    const md = await ConfigMarkdown.parse(item).catch((error) => {
      report?.({ path: item, error: errorMessage(error) })
      return undefined
    })
    if (!md) continue

    const config = {
      name: configEntryNameFromPath(path.relative(dir, item), ["mode/", "modes/"]),
      ...md.data,
      prompt: md.content.trim(),
    }
    const parsed = await Promise.resolve(config)
      .then((value) => ConfigParse.schema(ConfigAgentV1.Info, value, item))
      .catch((error) => {
        report?.({ path: item, error: errorMessage(error) })
        return undefined
      })
    if (!parsed) continue
    result[config.name] = {
      ...(structuredClone(parsed) as DeepMutable<ConfigAgentV1.Info>),
      mode: "primary" as const,
    }
  }
  return result
}
