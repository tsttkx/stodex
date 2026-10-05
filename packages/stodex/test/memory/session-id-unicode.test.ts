import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test.skipIf(process.platform !== "win32")(
  "session memory preserves distinct composed and decomposed session IDs",
  async () => {
    await using tmp = await tmpdir()
    const root = path.resolve(import.meta.dir, "../..")
    const script = path.join(tmp.path, "memory-unicode.ts")
    await Bun.write(
      script,
      `
    import { SessionMemory } from ${JSON.stringify(pathToFileURL(path.join(root, "src/memory/session-memory.ts")).href)}
    import { SessionID } from ${JSON.stringify(pathToFileURL(path.resolve(root, "../schema/src/session-id.ts")).href)}
    import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}
    import { FSUtil } from ${JSON.stringify(pathToFileURL(path.resolve(root, "../core/src/fs-util.ts")).href)}
    import { AppNodeBuilder } from ${JSON.stringify(pathToFileURL(path.resolve(root, "../core/src/effect/app-node-builder.ts")).href)}
    const write = (file, text) => Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      yield* fs.writeWithDirs(file, text)
    }).pipe(Effect.provide(AppNodeBuilder.build(FSUtil.node))))
    const instance = {directory: process.cwd(), worktree: process.cwd(), project: {worktree: process.cwd()}}
    const firstID = SessionID.make("ses_\u00e9")
    const secondID = SessionID.make("ses_e\u0301")
    const first = await SessionMemory.setup({instance, sessionID: firstID})
    await write(first.memoryPath, "original-session-memory")
    const second = await SessionMemory.setup({instance, sessionID: secondID})
    await write(second.memoryPath, "second-session-memory")
    console.log(JSON.stringify({
      previous: second.currentMemory === "original-session-memory",
      memory: await SessionMemory.content({instance, sessionID: secondID}),
      original: await SessionMemory.content({instance, sessionID: firstID}),
    }))
  `,
    )
    const child = Bun.spawn([process.execPath, script], {
      cwd: root,
      env: { ...process.env, STODEX_REMOTE_MEMORY_DIR: path.join(tmp.path, "memory") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({
      previous: false,
      memory: "second-session-memory",
      original: "original-session-memory",
    })
  },
  30_000,
)
