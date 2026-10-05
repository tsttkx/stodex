import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { ConfigHook } from "@opencode-ai/core/config/hook"
import { Hook } from "@opencode-ai/core/hook"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SkillV2 } from "@opencode-ai/core/skill"
import { SkillSettings } from "@opencode-ai/core/skill/settings"
import { Location } from "@opencode-ai/core/location"
import { tempLocationLayer } from "./fixture/location"
import { SkillTool } from "@opencode-ai/core/tool/skill"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { toolIdentity, executeTool, settleTool, toolDefinitions } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_skill_tool_test")

describe("SkillTool", () => {
  it.live("lists available skills, authorizes the selected name, and loads model-facing content", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "effect")
          const location = path.join(directory, "SKILL.md")
          const reference = path.join(directory, "reference.md")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            Promise.all([fs.writeFile(location, "unused"), fs.writeFile(reference, "reference")]),
          )

          const info: SkillV2.Info = {
            name: "effect",
            description: "Use Effect",
            location: AbsolutePath.make(location),
            content: "# Effect\n\nDo not implement anything until the user approves the design.",
            hooks: new ConfigHook.Info({
              Stop: [
                new ConfigHook.Matcher({
                  hooks: [new ConfigHook.Command({ type: "command", command: "echo effect", once: true })],
                }),
              ],
              PreCompact: [
                new ConfigHook.Matcher({
                  matcher: "manual",
                  hooks: [new ConfigHook.Command({ type: "command", command: "prepare effect summary" })],
                }),
              ],
            }),
          }
          let current = [info]
          const registrations: Hook.SessionHookInput[] = []
          const assertions: PermissionV2.AssertInput[] = []
          let deny: false | "blocked" | "declined" | "corrected" = false
          const permission = Layer.succeed(
            PermissionV2.Service,
            PermissionV2.Service.of({
              assert: (input) =>
                Effect.sync(() => assertions.push(input)).pipe(
                  Effect.andThen(
                    deny
                      ? Effect.fail(
                          deny === "declined"
                            ? new PermissionV2.DeclinedError({})
                            : deny === "corrected"
                              ? new PermissionV2.CorrectedError({ feedback: "Do not load this skill" })
                              : new PermissionV2.BlockedError({ rules: [] }),
                        )
                      : Effect.void,
                  ),
                ),
              ask: () => Effect.die("unused"),
              reply: () => Effect.die("unused"),
              get: () => Effect.die("unused"),
              forSession: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
            }),
          )
          const skills = Layer.succeed(
            SkillV2.Service,
            SkillV2.Service.of({
              transform: (_transform) => Effect.die("unused"),
              reload: () => Effect.die("unused"),
              sources: () => Effect.die("unused"),
              list: () => Effect.succeed(current),
              listAdditional: () => Effect.die("unused"),
            }),
          )
          const hooks = Layer.succeed(
            Hook.Service,
            Hook.Service.of({
              hasStop: false,
              preToolUse: () => Effect.die("unused"),
              postToolUse: () => Effect.die("unused"),
              postToolUseFailure: () => Effect.die("unused"),
              permissionDenied: () => Effect.die("unused"),
              permissionRequest: () => Effect.die("unused"),
              userPromptSubmit: () => Effect.die("unused"),
              stop: () => Effect.die("unused"),
              preCompact: () => Effect.die("unused"),
              postCompact: () => Effect.die("unused"),
              sessionStart: () => Effect.die("unused"),
              taskCreated: () => Effect.die("unused"),
              taskCompleted: () => Effect.die("unused"),
              addSession: (input) => Effect.sync(() => registrations.push(input)),
              removeSession: () => Effect.die("unused"),
              clearSession: () => Effect.die("unused"),
              register: () => Effect.die("unused"),
              unregister: () => Effect.die("unused"),
              addFunction: () => Effect.die("unused"),
              removeFunction: () => Effect.die("unused"),
            }),
          )
          const skillToolLayer = AppNodeBuilder.build(
            LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, SkillTool.node, SkillSettings.node]),
            [
              [PermissionV2.node, permission],
              [SkillV2.node, skills],
              [Hook.node, hooks],
              [Location.node, tempLocationLayer],
              [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
            ],
          )

          return yield* Effect.gen(function* () {
            const registry = yield* ToolRegistry.Service
            const settings = yield* SkillSettings.Service
            expect((yield* toolDefinitions(registry))[0]).toMatchObject({
              name: "skill",
              description: SkillTool.description,
            })
            expect(yield* toolDefinitions(registry, [{ action: "skill", resource: "*", effect: "deny" }])).toEqual([])
            expect(
              (yield* toolDefinitions(registry, [{ action: "skill", resource: "effect", effect: "deny" }])).map(
                (tool) => tool.name,
              ),
            ).toEqual(["skill"])
            const loaded = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: "call-skill", name: "skill", input: { name: "effect" } },
            })
            expect(loaded).toEqual({
              type: "text",
              value: SkillTool.toModelOutput(info, [reference]),
            })
            expect(SkillTool.toModelOutput(info, [reference])).toContain(`Base directory for this skill: ${directory}`)
            expect(loaded.type).toBe("text")
            if (loaded.type !== "text" || typeof loaded.value !== "string")
              return yield* Effect.die("Expected loaded skill text")
            expect(loaded.value).toContain(info.content)
            expect(loaded.value.indexOf("User instructions take precedence")).toBeLessThan(
              loaded.value.indexOf("<skill_content"),
            )
            expect(loaded.value).toContain(
              "Loading a skill does not reset the task to an earlier planning or approval phase",
            )
            expect(loaded.value).toContain("follow its required sequence, mandatory steps, and hard gates")
            expect(loaded.value).toContain("invoke AskUserQuestion when that tool is available")
            expect(loaded.value).toContain("Ask one question per tool call")
            expect(loaded.value).toContain("Runtime tool permissions remain enforced separately")
            expect(registrations).toMatchObject([
              {
                sessionID,
                event: "Stop",
                matcher: undefined,
                skillRoot: directory,
                hook: { type: "command", command: "echo effect", once: true },
              },
              {
                sessionID,
                event: "PreCompact",
                matcher: "manual",
                skillRoot: directory,
                hook: { type: "command", command: "prepare effect summary" },
              },
            ])
            expect(
              yield* settleTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-skill-overflow", name: "skill", input: { name: "effect" } },
              }),
            ).toMatchObject({
              result: { type: "text", value: SkillTool.toModelOutput(info, [reference]) },
              output: { structured: { name: "effect" } },
            })
            expect(registrations).toHaveLength(4)
            expect(assertions).toMatchObject([
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
              { sessionID, action: "skill", resources: ["effect"], save: ["effect"] },
            ])
            for (const mode of ["name-only", "user-only", "off", "on"] as const) {
              yield* settings.update("effect", mode)
              const output = yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                // The old provider-turn snapshot must not bypass a newly disabled skill.
                skills: [info],
                call: { type: "tool-call", id: `call-mode-${mode}`, name: "skill", input: { name: "effect" } },
              })
              if (mode === "off" || mode === "user-only") {
                expect(output).toEqual({ type: "error", value: `Skill effect cannot be used by the model (${mode}).` })
                continue
              }
              expect(output).toEqual({ type: "text", value: SkillTool.toModelOutput(info, [reference]) })
            }
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-missing-skill", name: "skill", input: { name: "missing" } },
              }),
            ).toEqual({ type: "error", value: "Unable to load skill missing" })
            const attached = SkillV2.Info.make({
              name: "attached",
              description: "Attached add-dir guidance",
              location: AbsolutePath.make(path.join(tmp.path, "attached.md")),
              content: "Attached guidance",
            })
            yield* Effect.promise(() => fs.writeFile(attached.location, "attached"))
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                skills: [attached],
                call: { type: "tool-call", id: "call-attached-skill", name: "skill", input: { name: "attached" } },
              }),
            ).toEqual({ type: "text", value: SkillTool.toModelOutput(attached, []) })
            const registered = registrations.length
            for (const rejected of ["blocked", "declined", "corrected"] as const) {
              deny = rejected
              const denied = yield* settleTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-denied-skill", name: "skill", input: { name: "effect" } },
              })
              expect(denied.result.type).toBe("error")
              expect(denied.output?.structured).toMatchObject({
                kind: "permission_denied",
                source: rejected === "blocked" ? "policy" : "user",
              })
              if (rejected === "corrected")
                expect(denied.result).toMatchObject({ value: expect.stringContaining("Do not load this skill") })
              expect(registrations).toHaveLength(registered)
            }
            deny = false
            const flat = SkillV2.Info.make({
              name: "public",
              description: "Public guidance",
              location: AbsolutePath.make(path.join(tmp.path, "public.md")),
              content: "Public",
            })
            yield* Effect.promise(() =>
              Promise.all([
                fs.writeFile(flat.location, "public"),
                fs.writeFile(path.join(tmp.path, "secret.md"), "secret"),
              ]),
            )
            current = [flat]
            expect(
              yield* executeTool(registry, {
                sessionID,
                ...toolIdentity,
                call: { type: "tool-call", id: "call-flat-skill", name: "skill", input: { name: "public" } },
              }),
            ).toEqual({ type: "text", value: SkillTool.toModelOutput(flat, []) })
          }).pipe(Effect.provide(skillToolLayer))
        }),
      ),
    ),
  )
})
