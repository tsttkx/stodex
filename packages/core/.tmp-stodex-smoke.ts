import { spawn } from "bun-pty"
import { stripVTControlCharacters } from "node:util"

const resumeSessionID = process.argv[2]
const smokePrompt = "Reply with the concatenation of STODEX, underscore, SMOKE, underscore, OK."
const child = spawn("C:\\Users\\PC\\.bun\\bin\\bun.exe", [
  "run",
  "--conditions=browser",
  "src\\index.ts",
  "D:\\techCode",
  ...(resumeSessionID ? ["--session", resumeSessionID] : []),
  ...(!resumeSessionID ? ["--prompt", smokePrompt] : []),
], {
  name: "xterm-256color",
  cols: 120,
  rows: 40,
  cwd: "D:\\techCode\\packages\\opencode",
  env: { ...process.env, STODEX_PROJECT: "D:\\techCode", TERM: "xterm-256color" } as Record<string, string>,
})

let output = ""
let cleanOutput = ""
let sent = false
let done = false
let exited = false
const finish = (code: number) => {
  if (done) return
  done = true
  process.stdout.write(cleanOutput.replace(/\r/g, "").slice(-12_000))
  if (!exited) child.kill()
  process.exit(code)
}

child.onData((chunk) => {
  output = `${output}${chunk}`.slice(-200_000)
  cleanOutput = `${cleanOutput}${stripVTControlCharacters(chunk)}`.slice(-200_000)
  if (resumeSessionID && cleanOutput.includes("PTY_READY")) {
    process.stderr.write("[smoke] resumed assistant history detected\n")
    setTimeout(() => finish(0), 500)
    return
  }
  if (!resumeSessionID && !sent && cleanOutput.includes("Message Stodex")) {
    sent = true
    process.stderr.write("[smoke] prompt ready; initial prompt is managed by TUI bootstrap\n")
  }
  if (cleanOutput.includes("STODEX_SMOKE_OK")) {
    process.stderr.write("[smoke] assistant reply detected\n")
    child.write("/exit\r")
    setTimeout(() => finish(0), 500)
  }
})

child.onExit(() => {
  exited = true
  finish(cleanOutput.includes("STODEX_SMOKE_OK") ? 0 : 1)
})
setTimeout(() => finish(2), 120_000)
setTimeout(() => {
  if (done) return
  process.stderr.write(`[smoke] 30s screen tail\n${cleanOutput.replace(/\r/g, "").slice(-2_000)}\n`)
}, 30_000)
setTimeout(() => {
  if (done) return
  process.stderr.write(`[smoke] 75s screen tail\n${cleanOutput.replace(/\r/g, "").slice(-2_000)}\n`)
}, 75_000)
