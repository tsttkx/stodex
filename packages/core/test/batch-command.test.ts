import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/unstable/http"
import { AgentV2 } from "../src/agent"
import { CommandV2 } from "../src/command"
import { LayerNode } from "../src/effect/layer-node"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { FSUtil } from "../src/fs-util"
import { Location } from "../src/location"
import { LocationMutation } from "../src/location-mutation"
import { MCPResource } from "../src/mcp-resource"
import { Reference } from "../src/reference"
import { AbsolutePath } from "../src/schema"
import { CommandPlugin } from "../src/plugin/command"
import { BatchPrompt } from "../src/plugin/command/batch"
import { PromptExpansion } from "../src/session/prompt-expansion"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { host } from "./plugin/host"

test.each([true, false])("/batch uses actual command registration and prompt expansion (Git=%s)", async (git) => {
  await using temp = await tmpdir()
  const ref = Location.Ref.make({ directory: AbsolutePath.make(temp.path) })
  await Effect.gen(function* () {
    const commands = yield* CommandV2.Service
    const filesystem = yield* FSUtil.Service
    const http = yield* HttpClient.HttpClient
    yield* CommandPlugin.Plugin.effect(host({ command: { transform: commands.transform, reload: commands.reload } }))
    expect((yield* commands.list()).find((command) => command.name === "batch")?.template).toBe(BatchPrompt.template)
    const context = { filesystem, http, permissions: [] }
    expect((yield* PromptExpansion.resolve({ text: "/batch" }, context)).text).toContain("Provide an instruction")
    const prompt = yield* PromptExpansion.resolve({ text: "/batch replace lodash with native functions" }, context)
    if (!git) {
      expect(prompt.text).toContain("not a git repository")
      expect(prompt.text).not.toContain("Phase 2")
      return
    }
    expect(prompt.text).toContain("replace lodash with native functions")
    expect(prompt.text).toContain("5–30")
    expect(prompt.text).toContain('isolation: "worktree"')
    expect(prompt.text).toContain("run_in_background: true")
    expect(prompt.text).toContain("ExitPlanMode")
    expect(prompt.text).toContain("After Plan Approval")
    expect(prompt.text).toContain('subagent_type: "general"')
    expect(prompt.text).toContain("PR: <url>")
    expect(prompt.text).not.toContain("TeamCreate")
    expect(prompt.text).not.toContain("$ARGUMENTS")
    yield* commands.transform((draft) =>
      draft.update("batch", (command) => {
        command.template = "CUSTOM_BATCH $ARGUMENTS"
      }),
    )
    expect((yield* PromptExpansion.resolve({ text: "/batch user override" }, context)).text).toBe(
      "CUSTOM_BATCH user override",
    )
  }).pipe(
    Effect.provide(
      LayerNode.compile(
        LayerNode.group([
          AgentV2.node,
          CommandV2.node,
          FSUtil.node,
          Location.node,
          LocationMutation.node,
          MCPResource.node,
          Reference.node,
          LayerNodePlatform.filesystem,
          LayerNodePlatform.httpClient,
        ]),
        [
          [
            Location.node,
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(ref, { vcs: git ? { type: "git", store: AbsolutePath.make(temp.path) } : undefined }),
              ),
            ),
          ],
        ],
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  )
})
