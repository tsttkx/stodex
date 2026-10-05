import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Exit } from "effect"
import { Patch } from "../../src/patch"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { LSP } from "../../src/lsp/lsp"
import { Format } from "../../src/format"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Truncate } from "../../src/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { SessionID, MessageID } from "../../src/session/schema"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([LSP.node, FSUtil.node, Format.node, EventV2Bridge.node, Truncate.node, Agent.node]),
  ),
)

for (const section of [
  "*** Add File: added.txt\n+first\nmissing-prefix\n+last",
  "*** Update File: existing.txt\n@@\n-old\n+new\nmissing-prefix",
  "*** Add File: added.txt\n+first\n*** Replace File: other.txt\n+lost",
  "*** Delete File: existing.txt\nunexpected-text",
  "*** Update File: existing.txt\n*** Move to: \n@@\n-old\n+new",
]) {
  test(`rejects malformed section ${JSON.stringify(section)}`, () => {
    expect(() => Patch.parsePatch(`*** Begin Patch\n${section}\n*** End Patch`)).toThrow()
  })
}

it.instance("malformed later section prevents earlier tool writes and permission requests", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const fs = yield* FSUtil.Service
    const info = yield* ApplyPatchTool
    const tool = yield* info.init()
    const calls: unknown[] = []
    const result = yield* Effect.exit(
      tool.execute(
        {
          patchText:
            "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\nmissing-prefix\n*** End Patch",
        },
        {
          sessionID: SessionID.make("ses_patch_review"),
          messageID: MessageID.make("msg_patch_review"),
          callID: "",
          agent: "build",
          abort: AbortSignal.any([]),
          messages: [],
          metadata: () => Effect.void,
          ask: (input) =>
            Effect.sync(() => {
              calls.push(input)
            }),
        },
      ),
    )
    expect(yield* fs.exists(path.join(instance.directory, "first.txt"))).toBe(false)
    expect(calls).toHaveLength(0)
    expect(Exit.isFailure(result)).toBe(true)
  }),
)

for (const alias of ["exact", "normalized", ...(process.platform === "win32" ? ["case"] : [])]) {
  it.instance(`low-level apply preserves a ${alias} same-file move`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const file = path.join(instance.directory, "same.txt")
      const destination =
        alias === "normalized"
          ? `${instance.directory}/nested/../same.txt`
          : alias === "case"
            ? path.join(instance.directory, "SAME.txt")
            : file
      yield* fs.writeWithDirs(file, "old\n")
      yield* Patch.applyPatch(
        `*** Begin Patch\n*** Update File: ${file}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch`,
      )
      expect(yield* fs.exists(file)).toBe(true)
      expect(yield* fs.readFileString(file)).toBe("new\n")
    }),
  )
}
