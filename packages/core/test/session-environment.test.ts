import path from "node:path"
import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEnvironment } from "@opencode-ai/core/session/environment"
import { Effect, Layer } from "effect"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)
const posix = process.platform === "win32" ? it.live.skip : it.live

const withEnvironment = <A, E, R>(config: string, body: Effect.Effect<A, E, R | SessionEnvironment.Service>) =>
  body.pipe(
    Effect.provide(AppNodeBuilder.build(SessionEnvironment.node, [[Global.node, Global.layerWith({ config })]])),
  )

describe("Claude session environment", () => {
  for (const id of [
    "ses_forward/../../escaped",
    "ses_backward\\..\\..\\escaped",
    "ses_trailing.",
    "ses_literal%2F",
    "ses_中文",
  ]) {
    it.live(`isolates environment files for session ID ${id}`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) =>
          withEnvironment(
            path.join(tmp.path, "config"),
            Effect.gen(function* () {
              const environment = yield* SessionEnvironment.Service
              const sessionID = SessionV2.ID.make(id)
              const file = yield* environment.hookFilePath({ sessionID, event: "SessionStart", hookIndex: 0 })
              expect(path.dirname(file)).toBe(
                path.join(tmp.path, "config", "session-env", encodeURIComponent(id).replace(/\./g, "%2E")),
              )
              yield* Effect.promise(() => Bun.write(file, "export ISOLATED=1"))
              expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("export ISOLATED=1")
              const cwdFile = yield* environment.hookFilePath({ sessionID, event: "CwdChanged", hookIndex: 0 })
              yield* Effect.promise(() => Bun.write(cwdFile, "export CWD=1"))
              yield* environment.clearCwdFiles(sessionID)
              expect(yield* Effect.promise(() => Bun.file(cwdFile).text())).toBe("")
              expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("export ISOLATED=1")
            }),
          ),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  it.live("creates deterministic per-session hook file paths", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        withEnvironment(
          tmp.path,
          Effect.gen(function* () {
            const environment = yield* SessionEnvironment.Service
            const sessionID = SessionV2.ID.make("ses_environment_path")
            const sessionFile = yield* environment.hookFilePath({ sessionID, event: "SessionStart", hookIndex: 3 })
            const cwdFile = yield* environment.hookFilePath({ sessionID, event: "CwdChanged", hookIndex: 0 })
            const changedFile = yield* environment.hookFilePath({ sessionID, event: "FileChanged", hookIndex: 0 })
            expect(sessionFile).toBe(path.join(tmp.path, "session-env", sessionID, "sessionstart-hook-3.sh"))
            yield* Effect.promise(() =>
              Promise.all([
                Bun.write(sessionFile, "session"),
                Bun.write(cwdFile, "cwd"),
                Bun.write(changedFile, "changed"),
              ]),
            )
            yield* environment.clearCwdFiles(sessionID)
            expect(
              yield* Effect.promise(() =>
                Promise.all([Bun.file(sessionFile).text(), Bun.file(cwdFile).text(), Bun.file(changedFile).text()]),
              ),
            ).toEqual(["session", "", ""])
            if (process.platform === "win32") expect(yield* environment.script(sessionID)).toBeNull()
          }),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  posix("loads Claude hook scripts in source order and invalidates the per-session cache", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        withEnvironment(
          tmp.path,
          Effect.gen(function* () {
            const environment = yield* SessionEnvironment.Service
            const sessionID = SessionV2.ID.make("ses_environment_order")
            const files = yield* Effect.forEach(
              [
                ["FileChanged", 0, "export FILE=1"],
                ["SessionStart", 1, "export SECOND=1"],
                ["Setup", 0, "export SETUP=1"],
                ["SessionStart", 0, "export FIRST=1"],
              ] as const,
              ([event, hookIndex, content]) =>
                environment
                  .hookFilePath({ sessionID, event, hookIndex })
                  .pipe(Effect.tap((file) => Effect.promise(() => Bun.write(file, content)))),
            )
            const parent = process.env.CLAUDE_ENV_FILE
              ? yield* Effect.promise(async () => {
                  const file = Bun.file(process.env.CLAUDE_ENV_FILE!)
                  return (await file.exists()) ? (await file.text()).trim() : ""
                })
              : ""
            expect(yield* environment.script(sessionID)).toBe(
              [parent, "export SETUP=1", "export FIRST=1", "export SECOND=1", "export FILE=1"]
                .filter((value) => value.length > 0)
                .join("\n"),
            )

            yield* Effect.promise(() => Bun.write(files[1]!, "export SECOND=2"))
            expect(yield* environment.script(sessionID)).toContain("export SECOND=1")
            yield* environment.invalidate(sessionID)
            expect(yield* environment.script(sessionID)).toContain("export SECOND=2")
          }),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
