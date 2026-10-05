import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test("session memory recovers if the process exits while loading its initial template", async () => {
  await using tmp = await tmpdir()
  const root = path.resolve(import.meta.dir, "../..")
  const script = path.join(tmp.path, "memory-init.ts")
  const prompt = pathToFileURL(path.join(root, "src/memory/session-prompt.ts")).href
  await Bun.write(
    script,
    `
    import { mock } from "bun:test"
    import { MemoryPaths } from ${JSON.stringify(pathToFileURL(path.join(root, "src/memory/paths.ts")).href)}
    const instance = {directory: process.cwd(), worktree: process.cwd(), project: {worktree: process.cwd()}}
    const input = {instance, sessionID: "ses_interrupted"}
    if (process.env.REVIEW_PHASE === "interrupt") {
      const original = await import(${JSON.stringify(prompt)})
      const template = async () => {
        console.log(JSON.stringify({file: MemoryPaths.sessionSummary(input)}))
        return Promise.withResolvers().promise
      }
      mock.module(${JSON.stringify(prompt)}, () => ({...original, template, SessionMemoryPrompt: {...original.SessionMemoryPrompt, template}}))
    }
    const { SessionMemory } = await import(${JSON.stringify(pathToFileURL(path.join(root, "src/memory/session-memory.ts")).href)})
    const result = await SessionMemory.setup(input)
    console.log(JSON.stringify({notes: result.currentMemory}))
  `,
  )
  const env = { ...process.env, STODEX_REMOTE_MEMORY_DIR: path.join(tmp.path, "memory") }
  const first = Bun.spawn([process.execPath, script], {
    cwd: root,
    env: { ...env, REVIEW_PHASE: "interrupt" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  })
  const before = await (async () => {
    const reader = first.stdout.getReader()
    try {
      const decoder = new TextDecoder()
      let output = ""
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        output += decoder.decode(chunk.value, { stream: true })
        if (!output.includes("\n")) continue
        return Bun.file(JSON.parse(output.split("\n")[0]).file).exists()
      }
      throw new Error("Template readiness missing: " + (await new Response(first.stderr).text()))
    } finally {
      reader.releaseLock()
      first.kill()
      await first.exited
    }
  })()
  const second = Bun.spawn([process.execPath, script], {
    cwd: root,
    env: { ...env, REVIEW_PHASE: "recover" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  })
  const [code, stdout, stderr] = await Promise.all([
    second.exited,
    new Response(second.stdout).text(),
    new Response(second.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect({ before, recovered: JSON.parse(stdout).notes.includes("# Session Title") }).toEqual({
    before: false,
    recovered: true,
  })
}, 45_000)

for (const kind of ["existing", "empty", "concurrent"] as const) {
  test(`session memory preserves ${kind} notes without replacing them with the template`, async () => {
    await using tmp = await tmpdir()
    const root = path.resolve(import.meta.dir, "../..")
    const script = path.join(tmp.path, "memory-preserve.ts")
    const prompt = pathToFileURL(path.join(root, "src/memory/session-prompt.ts")).href
    await Bun.write(
      script,
      `
      import { mock } from "bun:test"
      import { mkdir, writeFile, readFile } from "node:fs/promises"
      import path from "node:path"
      import { MemoryPaths } from ${JSON.stringify(pathToFileURL(path.join(root, "src/memory/paths.ts")).href)}
      const instance = {directory: process.cwd(), worktree: process.cwd(), project: {worktree: process.cwd()}}
      const input = {instance, sessionID: "ses_preserved"}
      const file = MemoryPaths.sessionSummary(input)
      const kind = ${JSON.stringify(kind)}
      const notes = kind === "empty" ? "" : "existing notes"
      await mkdir(path.dirname(file), {recursive: true})
      if (kind !== "concurrent") await writeFile(file, notes)
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const original = await import(${JSON.stringify(prompt)})
      const template = async () => {
        if (kind !== "concurrent") throw new Error("An existing file must not load the template")
        entered.resolve()
        return release.promise
      }
      mock.module(${JSON.stringify(prompt)}, () => ({...original, template, SessionMemoryPrompt: {...original.SessionMemoryPrompt, template}}))
      const { SessionMemory } = await import(${JSON.stringify(pathToFileURL(path.join(root, "src/memory/session-memory.ts")).href)})
      const pending = SessionMemory.setup(input)
      if (kind === "concurrent") {
        await entered.promise
        await writeFile(file, notes, {flag: "wx"})
        release.resolve("new template")
      }
      const result = await pending
      console.log(JSON.stringify({memory: result.currentMemory, content: await readFile(file, "utf8")}))
    `,
    )
    const child = Bun.spawn([process.execPath, script], {
      cwd: root,
      env: { ...process.env, STODEX_REMOTE_MEMORY_DIR: path.join(tmp.path, "memory") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({
      memory: kind === "empty" ? "" : "existing notes",
      content: kind === "empty" ? "" : "existing notes",
    })
  }, 30_000)
}
