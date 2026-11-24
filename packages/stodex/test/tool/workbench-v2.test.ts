import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { AgentV2 } from "@stodex-ai/core/agent"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { EventV2 } from "@stodex-ai/core/event"
import { Global } from "@stodex-ai/core/global"
import { Location } from "@stodex-ai/core/location"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionExecutionLocal } from "@stodex-ai/core/session/execution/local"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { Workbench } from "@stodex-ai/schema/workbench"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { WorkbenchV2Tools } from "../../src/tool/workbench-v2"
import { getDynamicWorkflowState, listDynamicWorkflowNames } from "../../src/dynamic-workflow/state"
import { libraryHistory, readWorkbench, listWorkbench, saveWorkbench, uploadLibraryFile } from "../../src/workbench/store"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, CrossSpawnSpawner.node])))

for (const denied of [false, true]) {
  it.live(
    `shared workspace tools enforce edit permission and revisions: denied=${denied}`,
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const fs = yield* FSUtil.Service
        const config = path.join(directory, "config")
        const data = path.join(directory, "data")
        const library = path.join(data, "library")
        yield* fs.makeDirectory(config)
        yield* fs.makeDirectory(data)
        yield* Effect.gen(function* () {
          const sessions = yield* SessionV2.Service
          const registry = yield* ToolRegistry.Service
          const agents = yield* AgentV2.Service
          const events = yield* EventV2.Service
          yield* agents.transform((draft) =>
            draft.update(AgentV2.ID.make("build"), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }),
          )
          const first = yield* sessions.create({
            location: { directory: AbsolutePath.make(directory) },
            agent: AgentV2.ID.make("build"),
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              ...(denied ? [{ action: "edit", resource: "*", effect: "deny" as const }] : []),
            ],
          })
          const second = yield* sessions.create({
            location: first.location,
            agent: AgentV2.ID.make("build"),
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          })
          const updates: string[] = []
          const stop = yield* events.listen((event) =>
            Effect.sync(() => {
              if (event.type === FileSystemWatcher.Event.Updated.type && event.location?.directory === library)
                updates.push(Schema.decodeUnknownSync(FileSystemWatcher.Event.Updated.data)(event.data).file)
            }),
          )
          yield* Effect.addFinalizer(() => stop)
          const materialized = yield* registry.materialize()
          const execute = (sessionID: typeof first.id, name: string, input: unknown) =>
            materialized.settle({
              sessionID,
              agent: AgentV2.ID.make("build"),
              assistantMessageID: SessionMessage.ID.create(),
              call: { type: "tool-call", id: crypto.randomUUID(), name, input },
            })
          const created = yield* execute(first.id, "workspace_write", {
            title: "Shared plan",
            description: "",
            sourceSessionID: second.id,
            data: { kind: "page", content: "Initial" },
          })
          const canvas = {
            title: "Review deliverable",
            description: "Check a shared document before delivery.",
            data: {
              kind: "workflow", name: "review-deliverable",
              nodes: [
                { id: "n_start", kind: "start", title: "Start", x: 0, y: 0, agent: "general", prompt: "" },
                { id: "n_end", kind: "output", title: "Finish", x: 240, y: 0, agent: "general", prompt: "" },
              ],
              edges: [{ source: "n_start", target: "n_end" }],
            },
          }
          if (denied) {
            expect(created.result.type).toBe("error")
            expect((yield* execute(first.id, "canvas_workflow_create", canvas)).result.type).toBe("error")
            expect((yield* Effect.promise(() => listWorkbench(directory))).items).toEqual([])
            expect(yield* fs.existsSafe(library)).toBe(false)
            expect(updates).toEqual([])
            return
          }
          expect(created.result.type).toBe("json")
          const page = Schema.decodeUnknownSync(Workbench.Item)(created.output?.structured)
          expect(page.sourceSessionID).toBe(first.id)
          const read = yield* execute(second.id, "workspace_read", { id: page.id })
          expect(read.output?.structured).toEqual(page)
          const updated = yield* execute(second.id, "workspace_write", {
            ...page,
            expectedRevision: page.revision,
            data: { kind: "page", content: "Second agent" },
            sourceSessionID: second.id,
          })
          expect(updated.result.type).toBe("json")
          expect(updated.output?.structured).toMatchObject({ sourceSessionID: first.id })
          const stale = yield* execute(first.id, "workspace_write", {
            ...page,
            expectedRevision: page.revision,
            data: { kind: "page", content: "Stale overwrite" },
          })
          expect(stale.result.type).toBe("error")
          expect((yield* Effect.promise(() => readWorkbench(library, page.id))).data).toEqual({
            kind: "page",
            content: "Second agent",
          })
          expect(updates).toHaveLength(2)
          const listing = yield* execute(first.id, "workspace_read", {})
          expect(Schema.decodeUnknownSync(Workbench.Listing)(listing.output?.structured).items).toEqual([])
          expect((yield* execute(first.id, "workspace_read", { scope: "library" })).output?.structured)
            .toMatchObject({ items: [{ id: page.id }] })
          expect((yield* execute(first.id, "workspace_read", { kind: "page" })).output?.structured)
            .toMatchObject({ items: [{ id: page.id }] })
          const space = Schema.decodeUnknownSync(Workbench.Item)((yield* execute(first.id, "workspace_write", {
            title: "Teaching", description: "", data: { kind: "space" },
          })).output?.structured)
          const inSpace = Schema.decodeUnknownSync(Workbench.Item)((yield* execute(first.id, "workspace_write", {
            title: "Teaching reference", description: "", parentID: space.id, data: { kind: "page", content: "Only this space." },
          })).output?.structured)
          const time = Date.now() + 1_000
          yield* Effect.promise(() => Promise.all(Array.from({ length: 55 }, (_, index) => {
            const id = `wsi_${(time + index).toString(16).padStart(12, "0")}_${crypto.randomUUID()}`
            return Bun.write(path.join(library, ".stodex", "workspace", "items", `${id}.json`), JSON.stringify({
              id, title: `Teaching reference ${index}`, description: "", revision: crypto.randomUUID(),
              createdAt: time + index, updatedAt: time + index, data: { kind: "page", content: "Outside this space." },
            }))
          })))
          const scoped = Schema.decodeUnknownSync(Workbench.Listing)((yield* execute(second.id, "workspace_read", {
            query: "teaching", parentID: space.id,
          })).output?.structured)
          expect(scoped).toMatchObject({ items: [{ id: inSpace.id, parentID: space.id }] })
          expect(scoped.cursor).toBeUndefined()
          expect(scoped.items[0]).not.toHaveProperty("data")
          const firstPage = Schema.decodeUnknownSync(Workbench.Listing)((yield* execute(second.id, "workspace_read", {
            query: "teaching reference",
          })).output?.structured)
          expect(firstPage.items).toHaveLength(50)
          expect(firstPage.cursor).toBe(firstPage.items.at(-1)?.id)
          const secondPage = Schema.decodeUnknownSync(Workbench.Listing)((yield* execute(second.id, "workspace_read", {
            query: "teaching reference", cursor: firstPage.cursor,
          })).output?.structured)
          expect(secondPage.items).toHaveLength(6)
          expect(secondPage.cursor).toBeUndefined()
          expect(secondPage.items.at(-1)?.id).toBe(inSpace.id)
          const trashed = Schema.decodeUnknownSync(Workbench.Item)((yield* execute(second.id, "workspace_write", {
            action: "trash", id: inSpace.id, expectedRevision: inSpace.revision,
          })).output?.structured)
          expect(trashed.deletedAt).toBeGreaterThan(0)
          expect((yield* execute(first.id, "workspace_read", { parentID: space.id })).output?.structured).toMatchObject({ items: [] })
          expect((yield* execute(first.id, "workspace_read", { trash: true, query: "teaching reference" })).output?.structured)
            .toMatchObject({ items: [{ id: inSpace.id, revision: trashed.revision }] })
          expect((yield* execute(first.id, "workspace_write", { action: "restore", id: inSpace.id, expectedRevision: inSpace.revision })).result.type)
            .toBe("error")
          expect((yield* execute(first.id, "workspace_write", { action: "restore", id: inSpace.id, expectedRevision: trashed.revision })).output?.structured)
            .toMatchObject({ id: inSpace.id, parentID: space.id, data: { kind: "page", content: "Only this space." } })
          const legacy = yield* Effect.promise(() => saveWorkbench(directory, {
            title: "Older project item", description: "", data: { kind: "page", content: "Project only" },
          }))
          expect((yield* execute(first.id, "workspace_read", { id: legacy.id })).output?.structured).toEqual(legacy)
          expect((yield* execute(first.id, "workspace_read", {})).output?.structured).toMatchObject({ items: [{ id: legacy.id }] })
          const uploaded = yield* Effect.promise(() => uploadLibraryFile(library, {
            filename: "notes.txt", parentID: space.id, base64: Buffer.from("Imported notes").toString("base64"),
          }))
          expect(uploaded.data.kind).toBe("file")
          if (uploaded.data.kind !== "file") throw new Error("Expected file")
          const filePath = path.resolve(library, uploaded.data.path)
          const files = Schema.decodeUnknownSync(Workbench.Listing)((yield* execute(second.id, "workspace_read", {
            parentID: space.id, query: "notes.txt",
          })).output?.structured)
          expect(files.items).toMatchObject([{ id: uploaded.id, path: filePath }])
          expect(yield* Effect.promise(() => Bun.file(files.items[0]!.path!).text())).toBe("Imported notes")
          expect((yield* execute(first.id, "workspace_read", { id: uploaded.id })).output?.structured)
            .toMatchObject({ data: { kind: "file", path: filePath } })
          expect((yield* execute(first.id, "workspace_write", {
            ...uploaded, title: "Renamed notes", expectedRevision: uploaded.revision, data: { kind: "file", path: filePath },
          })).output?.structured).toMatchObject({ title: "Renamed notes" })

          for (const filename of ["Turtle C 题目与答案.docx", "进度表.xlsx", "交付演示.pptx"]) {
            const source = yield* Effect.promise(() => Bun.file(
              new URL(`../../../desktop/e2e/fixtures/library/${filename}`, import.meta.url),
            ).bytes())
            const copy = {
              title: `会话交付 ${path.extname(filename)}`, description: "",
              copyFileToLibrary: true, data: { kind: "file", path: filename },
            }
            yield* Effect.promise(() => Bun.write(path.join(directory, filename), source))
            const imported = yield* execute(first.id, "workspace_write", copy)
            expect(imported.result.type).toBe("json")
            const item = Schema.decodeUnknownSync(Workbench.Item)(imported.output?.structured)
            expect(item.sourceSessionID).toBe(first.id)
            if (item.data.kind !== "file") throw new Error("Expected Office file")
            const importedPath = path.join(library, item.data.path)
            expect(yield* Effect.promise(() => Bun.file(importedPath).bytes())).toEqual(source)
            expect((yield* execute(second.id, "workspace_read", { query: filename })).output?.structured)
              .toMatchObject({ items: [{ id: item.id, title: copy.title }] })
            if (!filename.endsWith(".xlsx")) continue

            // A ZIP comment yields a second valid package with distinct bytes.
            const comment = Buffer.from("revised in the conversation")
            const revised = Buffer.concat([source, comment])
            expect(revised.readUInt32LE(source.length - 22)).toBe(0x06054b50)
            revised.writeUInt16LE(comment.length, source.length - 2)
            const revisedPath = `修订副本${path.extname(filename)}`
            yield* Effect.promise(() => Bun.write(path.join(directory, revisedPath), revised))
            const replacement = { ...copy, id: item.id, expectedRevision: item.revision, data: { kind: "file", path: revisedPath } }
            const saved = Schema.decodeUnknownSync(Workbench.Item)((yield* execute(second.id, "workspace_write", replacement)).output?.structured)
            expect(saved).toMatchObject({ id: item.id, title: copy.title, sourceSessionID: first.id })
            expect(saved.revision).not.toBe(item.revision)
            if (saved.data.kind !== "file") throw new Error("Expected revised Office file")
            expect(path.basename(saved.data.path)).toBe(filename)
            const savedPath = path.join(library, saved.data.path)
            expect(Buffer.from(yield* Effect.promise(() => Bun.file(savedPath).bytes()))).toEqual(revised)
            expect((yield* execute(second.id, "workspace_write", replacement)).result.type).toBe("error")
            const history = yield* Effect.promise(() => libraryHistory(library, saved.id))
            const earlier = history.find((version) => version.revision === item.revision)
            expect(earlier?.versionPath).toBeTruthy()
            expect(yield* Effect.promise(() => Bun.file(path.join(library, earlier!.versionPath!)).bytes())).toEqual(source)
            expect(yield* Effect.promise(() => Bun.file(path.join(directory, filename)).bytes())).toEqual(source)
          }

          const untrustedCopy = yield* execute(second.id, "workspace_write", {
            title: "Outside the current conversation", description: "",
            copyFileToLibrary: true, data: { kind: "file", path: path.join(directory, "..", "outside.docx") },
          })
          expect(untrustedCopy.result.type).toBe("error")
          const remoteDirectory = yield* tmpdirScoped()
          yield* Effect.gen(function* () {
            expect((yield* Location.Service).directory).toBe(AbsolutePath.make(remoteDirectory))
            const remoteSessions = yield* SessionV2.Service
            const remoteRegistry = yield* ToolRegistry.Service
            const remoteAgents = yield* AgentV2.Service
            yield* remoteAgents.transform((draft) => draft.update(AgentV2.ID.make("build"), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }))
            const materialized = yield* remoteRegistry.materialize()
            const inspect = (blocked: boolean, input: unknown) => Effect.gen(function* () {
              const session = yield* remoteSessions.create({
                location: { directory: AbsolutePath.make(remoteDirectory) },
                agent: AgentV2.ID.make("build"),
                permissions: [
                  { action: "*", resource: "*", effect: "allow" },
                  ...(blocked ? [{
                    action: "read", resource: path.join(library, ".stodex", "workspace", "items", `${page.id}.json`), effect: "deny" as const,
                  }] : []),
                ],
              })
              return yield* materialized.settle({
                sessionID: session.id,
                agent: AgentV2.ID.make("build"),
                assistantMessageID: SessionMessage.ID.create(),
                call: { type: "tool-call", id: crypto.randomUUID(), name: "workspace_read", input },
              })
            })
            expect((yield* inspect(false, { id: page.id })).output?.structured)
              .toMatchObject({ id: page.id, data: { kind: "page", content: "Second agent" } })
            expect((yield* inspect(false, {})).output?.structured).toEqual({ items: [] })
            expect((yield* inspect(false, { id: legacy.id })).result.type).toBe("error")
            expect((yield* inspect(true, { id: page.id })).result.type).toBe("error")
          }).pipe(Effect.provide(Layer.fresh(AppNodeBuilder.build(LayerNode.group([WorkbenchV2Tools.node, ToolRegistry.node, SessionV2.node, AgentV2.node, Location.node]), [
            [Global.node, Global.layerWith({ config, data, state: path.join(remoteDirectory, "state") })],
            [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(remoteDirectory) }))],
            [SessionExecution.node, SessionExecutionLocal.node],
          ]))))
          const validation = yield* execute(first.id, "canvas_workflow_validate", canvas)
          expect(validation.output?.structured).toEqual({ issues: [] })
          const draft = yield* execute(first.id, "canvas_workflow_create", canvas)
          const workflow = Schema.decodeUnknownSync(Workbench.Item)(draft.output?.structured)
          expect(workflow.sourceSessionID).toBe(first.id)
          expect((yield* execute(second.id, "canvas_workflow_get", { id: workflow.id })).output?.structured).toEqual(workflow)
          const updatedCanvas = yield* execute(second.id, "canvas_workflow_update", {
            ...canvas, id: workflow.id, expectedRevision: workflow.revision, title: "Review updated deliverable",
          })
          expect(updatedCanvas.output?.structured).toMatchObject({ sourceSessionID: first.id, title: "Review updated deliverable" })
          const staleCanvas = yield* execute(second.id, "canvas_workflow_update", {
            ...canvas, id: workflow.id, expectedRevision: workflow.revision,
          })
          expect(staleCanvas.result.type).toBe("error")
          const canvases = yield* execute(first.id, "canvas_workflow_list", {})
          expect(Schema.decodeUnknownSync(Workbench.Listing)(canvases.output?.structured).items).toMatchObject([{ id: workflow.id }])
          const revision = Schema.decodeUnknownSync(Workbench.Item)(updatedCanvas.output?.structured).revision
          expect((yield* execute(first.id, "canvas_workflow_publish", { id: workflow.id, expectedRevision: workflow.revision })).result.type).toBe("error")
          const publication = yield* execute(first.id, "canvas_workflow_publish", { id: workflow.id, expectedRevision: revision })
          expect(publication.output?.structured).toMatchObject({ revision })
          expect(yield* Effect.promise(() => listDynamicWorkflowNames(directory))).not.toContain(
            Schema.decodeUnknownSync(Workbench.Publication)(publication.output?.structured).name,
          )

          const runs = getDynamicWorkflowState(directory)
          yield* Effect.promise(() => runs.loaded)
          const run = {
            runId: "wf_test_collaboration", hostSessionID: first.id, canvas: { itemID: workflow.id, revision, title: workflow.title },
            workflowName: "review-deliverable", status: "completed" as const, startedAt: Date.now(), updatedAt: Date.now(),
            returnValue: { verified: ["A", "B"] }, agents: [], phases: [], declaredPhases: [], currentPhase: null, agentCount: 0,
          }
          runs.store.hydrate(run)
          const deliver = { runId: run.runId, destination: { kind: "page" }, title: "Reviewed work" }
          const history = yield* execute(first.id, "canvas_workflow_runs", {})
          expect(history.output?.structured).toMatchObject({ runs: [{ runId: run.runId, revision }] })
          expect((yield* execute(second.id, "canvas_workflow_runs", {})).output?.structured).toMatchObject({ runs: [] })
          expect((yield* execute(second.id, "canvas_workflow_result", { runId: run.runId })).result.type).toBe("error")
          expect((yield* execute(second.id, "canvas_workflow_save_result", deliver)).result.type).toBe("error")
          const receipts = yield* Effect.all([execute(first.id, "canvas_workflow_save_result", deliver),
            execute(first.id, "canvas_workflow_save_result", deliver)], { concurrency: "unbounded" })
          expect(receipts[0].result.type).toBe("json")
          expect(receipts[0].output?.structured).toEqual(receipts[1].output?.structured)
          const receipt = Schema.decodeUnknownSync(Schema.Struct({ id: Workbench.ID, revision: Schema.String }))
          const id = receipt(receipts[0].output?.structured).id
          const received = Schema.decodeUnknownSync(Workbench.Item)((yield* execute(second.id, "workspace_read", { id })).output?.structured)
          expect(received.sourceRun).toEqual({ runId: run.runId, itemID: workflow.id, revision })
          expect(received.data).toEqual({ kind: "page", content: JSON.stringify(run.returnValue, null, 2) })
          const edits = yield* execute(second.id, "workspace_write", {
            ...received, expectedRevision: received.revision, data: { kind: "page", content: "Reviewed by collaborator" },
          })
          const edited = Schema.decodeUnknownSync(Workbench.Item)(edits.output?.structured)
          expect(edited.sourceRun).toEqual(received.sourceRun)
          expect((yield* execute(first.id, "canvas_workflow_save_result", deliver)).output?.structured).toMatchObject({ revision: edited.revision })
          const experience = yield* execute(first.id, "canvas_workflow_save_result", { ...deliver,
            destination: { kind: "experience", steps: ["Check the output"], when: "After review" } })
          const experiences = yield* execute(second.id, "workspace_read", { kind: "experience" })
          expect(experiences.output?.structured).toMatchObject({ items: [{ id: receipt(experience.output?.structured).id, status: "draft" }] })
          for (const status of ["failed", "running", "killed"] as const) {
            const runId = run.runId + status
            runs.store.hydrate({ ...run, runId, status })
            expect((yield* execute(first.id, "canvas_workflow_save_result", { ...deliver, runId })).result.type).toBe("error")
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(
              LayerNode.group([WorkbenchV2Tools.node, ToolRegistry.node, SessionV2.node, AgentV2.node, EventV2.node]),
              [
                [
                  Global.node,
                  Global.layerWith({
                    config,
                    data,
                    state: path.join(directory, "state"),
                  }),
                ],
                [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))],
                [SessionExecution.node, SessionExecutionLocal.node],
              ],
            ),
          ),
        )
      }),
    75_000,
  )
}
