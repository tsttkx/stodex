import assert from "node:assert/strict"
import { join } from "node:path"
import { readFileSync } from "node:fs"

const { enableConfigs, saveGlobalConfig } = await import("../../src-claude/utils/config")
const { cloneDeep } = await import("../../src-claude/utils/slowOperations")
const state = await import("../../src-claude/bootstrap/state")
const loaded = (name: string) => Object.keys(require.cache).some(file => file.replaceAll("\\", "/").endsWith(`/lodash-es/${name}.js`))
for (const operation of ["pickBy", "cloneDeep", "sumBy"]) assert.equal(loaded(operation), false, operation)

enableConfigs()
saveGlobalConfig(current => current)
assert.equal(loaded("pickBy"), false)
saveGlobalConfig(current => ({ ...current, hasCompletedOnboarding: true }))
const saved = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, ".claude.json"), "utf8"))
assert.equal(saved.hasCompletedOnboarding, true)
assert.equal("theme" in saved, false, "writing must filter defaults")
assert.equal(loaded("pickBy"), true)

const original = { values: new Map([["key", { nested: [1, 2] }]]), time: new Date(123) }
const copied = cloneDeep(original)
assert.deepEqual(copied, original)
copied.values.get("key")!.nested.push(3)
assert.deepEqual(original.values.get("key")?.nested, [1, 2])
assert.equal(loaded("cloneDeep"), true)

const usage = { inputTokens: 3, outputTokens: 5, cacheReadInputTokens: 7, cacheCreationInputTokens: 11, webSearchRequests: 13, costUSD: 0, contextWindow: 1000, maxOutputTokens: 100 }
state.addToTotalCostState(0, usage, "model-a")
state.addToTotalCostState(0, { ...usage, outputTokens: 17 }, "model-b")
assert.deepEqual([state.getTotalInputTokens(), state.getTotalOutputTokens(), state.getTotalCacheReadInputTokens(), state.getTotalCacheCreationInputTokens(), state.getTotalWebSearchRequests()], [6, 22, 14, 22, 26])
assert.equal(loaded("sumBy"), true)
process.stdout.write("OPTIONAL_DATA_OK\n")
process.exit(0)
