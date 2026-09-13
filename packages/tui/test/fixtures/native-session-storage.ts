import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { getSessionId, setOriginalCwd, setCwdState, setProjectRoot } from "../../src-claude/bootstrap/state"
import { createUserMessage, createAssistantMessage } from "../../src-claude/utils/messages"
import {
  flushSessionStorage,
  getTranscriptPathForSession,
  hydrateRemoteSession,
  recordTranscript,
  setSessionFileForTesting,
  setRemoteIngressUrlForTesting,
} from "../../src-claude/utils/sessionStorage"

const directory = process.env.CLAUDE_CONFIG_DIR
assert.ok(directory)
setOriginalCwd(directory)
setCwdState(directory)
setProjectRoot(directory)
const sessionId = getSessionId()
const targetId = randomUUID()
const target = getTranscriptPathForSession(targetId)
await Bun.write(target, "Existing transcript\n")
assert.equal(await hydrateRemoteSession(targetId, "https://remote.invalid"), false)
assert.equal(getSessionId(), sessionId)
assert.equal(await Bun.file(target).text(), "Existing transcript\n")

const current = getTranscriptPathForSession(sessionId)
await Bun.write(current, "")
setSessionFileForTesting(current)
setRemoteIngressUrlForTesting("https://remote.invalid")
const user = createUserMessage({ content: "Local question" })
user.timestamp = "2026-01-02T03:04:05.000Z"
const assistant = createAssistantMessage({ content: "Local answer" })
delete assistant.timestamp
const before = Date.now()
await recordTranscript([user, assistant])
await flushSessionStorage()
const entries = (await Bun.file(current).text())
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
assert.equal(entries.find((entry) => entry.uuid === user.uuid)?.timestamp, user.timestamp)
const saved = entries.find((entry) => entry.uuid === assistant.uuid)
assert.ok(saved)
assert.ok(Date.parse(saved.timestamp) >= before)
assert.ok(Date.parse(saved.timestamp) <= Date.now())
assert.equal(saved.sessionId, sessionId)
assert.equal(saved.message.content[0].text, "Local answer")
console.log("SESSION_STORAGE_BOUNDARY_OK")
