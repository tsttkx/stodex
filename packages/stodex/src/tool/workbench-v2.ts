import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { FileSystemWatcher } from "@stodex-ai/schema/filesystem-watcher"
import { EventV2 } from "@stodex-ai/core/event"
import { Catalog } from "@stodex-ai/core/catalog"
import { Global } from "@stodex-ai/core/global"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { Database } from "@stodex-ai/core/database/database"
import { SessionStore } from "@stodex-ai/core/session/store"
import { TeamStore } from "@stodex-ai/core/team-store"
import { Location } from "@stodex-ai/core/location"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Tool } from "@stodex-ai/core/tool/tool"
import { Tools } from "@stodex-ai/core/tool/tools"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import { WorkbenchTools } from "@/workbench/tools"
import { experiencePreview } from "@/workbench/auto-experience"
import { CanvasFields, CanvasNodeChanges, canvasConfigurationHelp, changeCanvasNodes } from "@/workbench/canvas-authoring"
import { knownWorkbench, sharedKind, sharedPath, sharedWorkbench } from "@/workbench/shared"
import { listWorkbench, publishWorkbench, readExperienceFile, readWorkbench } from "@/workbench/store"
import { checkCanvasWorkflow, compileWorkflow } from "@/workbench/workflow"
import { checkCanvasModels } from "@/workbench/model-selection"
import { workbenchConversations } from "@/workbench/conversation"

const CanvasEditFields = {
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  data: Schema.optional(CanvasFields.data),
  nodeChanges: Schema.optional(CanvasNodeChanges),
}
const CanvasID = Schema.Struct({ id: Workbench.ID })
const CanvasEdit = Schema.Struct({ ...CanvasID.fields, expectedRevision: Schema.String, ...CanvasEditFields })
const CanvasValidation = Schema.Struct({ id: Schema.optional(Workbench.ID), expectedRevision: Schema.optional(Schema.String), ...CanvasEditFields })
const nodeEditHelp =
  'For existing nodes send id, expectedRevision and nodeChanges, e.g. [{"id":"n_script","prompt":"Write the script for {{n_start.story}}","config":{"model":"provider/model"}}]. ' +
  "Use node IDs from canvas_workflow_get. Other nodes and connections stay in place. Nested config objects merge, null removes a key, arrays replace the whole array. To change kind, include its complete new config. To add or remove nodes or edges send title, description and complete data."
const CanvasRun = Schema.Struct({ runId: Schema.String })
const ExperienceText = Schema.Struct({
  kind: Schema.Literal("experience"),
  content: Schema.String.check(Schema.isPattern(/\S/)),
})
const WriteExperience = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  id: Schema.optional(Workbench.ID),
  expectedRevision: Schema.optional(Schema.String),
  data: Schema.Struct({
    ...ExperienceText.fields,
    status: Schema.optional(Workbench.Experience.fields.status),
    source: Schema.optional(Schema.String),
  }),
})
const WriteInput = Schema.Union([WriteExperience, WorkbenchTools.WriteInput])
const ReadOutput = Schema.Union([
  Schema.Struct({
    ...Workbench.Item.fields,
    linkedFile: Schema.Struct({
      id: Workbench.ID, title: Schema.optional(Schema.String), path: Schema.optional(Schema.String), guidance: Schema.String,
    }),
  }),
  WorkbenchTools.ReadOutput,
])
function isExperienceText(input: typeof WriteInput.Type): input is typeof WriteExperience.Type {
  return "data" in input && input.data.kind === "experience" && "content" in input.data
}
const CanvasStatus = Schema.Struct({
  runId: Schema.String,
  status: Schema.Literals(["running", "completed", "failed", "killed"]),
  paused: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
})

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const permission = yield* PermissionV2.Service
    const location = yield* Location.Service
    const events = yield* EventV2.Service
    const global = yield* Global.Service
    const workbenchConversation = yield* workbenchConversations
    const database = yield* Database.Service
    const models = yield* Catalog.Service
    const sessions = yield* SessionStore.Service
    const catalog = knownWorkbench(global.data, location.directory).pipe(Effect.provideService(Database.Service, database))
    const definitions = () => sharedPath(global.data)
    const documents = () => WorkbenchTools.itemDirectory(definitions())
    const folder = WorkbenchTools.itemDirectory(location.directory)
    const attempt = <Value>(work: () => Promise<Value>) => Effect.tryPromise({
      try: work,
      catch: (error) => new Tool.Failure({ message: error instanceof Error ? error.message : String(error) }),
    })
    const authorize = (
      action: "read" | "edit",
      context: Tool.Context,
      resource: string,
      metadata?: Record<string, unknown>,
      items?: string,
    ) => permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      action,
      resources: [resource],
      save: [items && (resource === items || path.dirname(resource) === items) ? path.join(items, "*") : resource],
      source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
      metadata,
    }).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.fail(new Tool.Failure({ message: "Conversation was not found" }))))
    const allowed = <Value>(
      action: "read" | "edit",
      context: Tool.Context,
      resource: string,
      work: () => Promise<Value>,
      metadata?: Record<string, unknown>,
      items = folder,
    ) => Effect.gen(function* () {
      yield* authorize(action, context, resource, metadata, items)
      return yield* attempt(work)
    })
    const updated = (id: string, event: "add" | "change", directory: string = location.directory) =>
      events.publish(FileSystemWatcher.Event.Updated, { file: WorkbenchTools.itemResource(directory, id), event }, {
        location: directory === location.directory ? location : { directory: AbsolutePath.make(directory) },
      })
    const prepareCanvas = (input: typeof CanvasValidation.Type, context: Tool.Context) => Effect.gen(function* () {
      if (input.data && !input.nodeChanges && input.title !== undefined && input.description !== undefined)
        return { title: input.title, description: input.description, data: input.data }
      if (input.data || !input.id || !input.expectedRevision || !input.nodeChanges)
        return yield* new Tool.Failure({ message: "Supply title, description and data for a complete graph, or id, expectedRevision and nodeChanges to edit existing nodes." })
      const id = input.id
      const changes = input.nodeChanges
      return yield* allowed("read", context, WorkbenchTools.itemResource(definitions(), id), async () => {
        const item = await readWorkbench(await sharedWorkbench(global.data, location.directory), id)
        if (item.data.kind !== "workflow") throw new Error("This item is not a canvas workflow")
        if (item.revision !== input.expectedRevision) throw new Error("The draft changed. Read its latest revision with canvas_workflow_get and reapply the node changes.")
        return {
          title: input.title ?? item.title, description: input.description ?? item.description,
          data: changeCanvasNodes(item.data, changes),
        }
      }, undefined, documents())
    })
    const saveItem = (input: typeof WorkbenchTools.WriteInput.Type, context: Tool.Context) =>
      Effect.gen(function* () {
        if ("action" in input) {
          const target = yield* attempt(() => WorkbenchTools.readTarget(global.data, location.directory, { id: input.id, scope: "library" }))
          const item = yield* allowed("edit", context, WorkbenchTools.itemResource(target.directory, input.id),
            () => WorkbenchTools.updateLibraryTrash(target, input), { action: input.action }, WorkbenchTools.itemDirectory(target.directory))
          yield* updated(item.id, "change", target.directory)
          return item
        }
        // Model-authored graphs must be executable before the tool reports a
        // successful save. The editor's separate save route still accepts drafts.
        if (input.data.kind === "workflow") {
          yield* checkCanvasModels(input.data, context, models, sessions)
          yield* attempt(() => checkCanvasWorkflow(input))
        }
        const conversation = yield* workbenchConversation(context.sessionID, location.directory)
        const target = yield* attempt(() => WorkbenchTools.writeTarget(global.data, location.directory, input.data.kind, input.id, input.copyFileToLibrary))
        const source = yield* attempt(() => WorkbenchTools.libraryCopySource(location.directory, input))
        if (source) yield* authorize("read", context, source.file)
        const item = yield* allowed("edit", context, WorkbenchTools.itemResource(target.directory, input.id),
          () => source ? WorkbenchTools.writeLibraryCopy(target, source, input, conversation) : WorkbenchTools.write(target, input, conversation),
          { title: input.title, kind: input.data.kind },
          WorkbenchTools.itemDirectory(target.directory))
        yield* updated(item.id, input.id ? "change" : "add", target.directory)
        return item
      })
    const readRun = (runId: string, context: Tool.Context) => Effect.gen(function* () {
      const conversation = yield* workbenchConversation(context.sessionID, location.directory)
      return yield* allowed("read", context, folder, async () => {
        const { listCanvasRuns } = await import("@/workbench/runs")
        const { runs } = await listCanvasRuns(location.directory, { runId })
        const run = runs[0]
        if (!run?.canvas || (run.hostSessionID !== context.sessionID && (run.canvas.conversationID ?? run.hostSessionID) !== conversation))
          throw new Error("No matching canvas run in this conversation")
        return { run, origin: run.canvas, conversation }
      })
    })
    yield* tools
      .register({
        workspace_read: Tool.withPermission(
          Tool.make({
            description: WorkbenchTools.readDescription + " For a free-form experience, data.steps[0] contains the complete original text.",
            searchHint: "find or read shared library files office workbook slides by title pages workflow canvas work experiences",
            shouldDefer: true,
            input: WorkbenchTools.ReadInput,
            output: ReadOutput,
            execute: (input, context) => Effect.gen(function* () {
              if (sharedKind(input.kind)) yield* catalog
              const target = yield* attempt(() => WorkbenchTools.readTarget(global.data, location.directory, input))
              const item = yield* allowed("read", context, WorkbenchTools.itemResource(target.directory, input.id),
                () => WorkbenchTools.read(target, input, global.cache), undefined, WorkbenchTools.itemDirectory(target.directory))
              if (!("data" in item) || item.data.kind !== "experience" || !item.data.fileID) return item
              const id = item.data.fileID
              const library = yield* attempt(() => WorkbenchTools.readTarget(global.data, location.directory, { id, scope: "library" }))
              const linkedFile = yield* allowed("read", context, WorkbenchTools.itemResource(library.directory, id),
                () => readExperienceFile(library.directory, id).then(
                  file => ({
                    ...file, path: path.resolve(library.directory, file.path),
                    guidance: "Read the actual file with an authorized file or media tool. This path is not its contents.",
                  }),
                  () => ({ id, guidance: "The original library file is unavailable. Do not guess its contents." }),
                ), undefined, WorkbenchTools.itemDirectory(library.directory))
              return { ...item, linkedFile }
            }),
          }),
          "read",
        ),
        workspace_write: Tool.withPermission(
          Tool.make({
            description: WorkbenchTools.writeDescription + ' For work experiences use {"title":"…","data":{"kind":"experience","content":"…"}} with the full text as written, including formatting and line breaks. No fixed sections are required.',
            searchHint: "save update edit trash delete restore shared library office XLSX PPTX DOCX files pages workflow canvas work experience",
            shouldDefer: true,
            input: WriteInput,
            output: Workbench.Item,
            execute: (input, context) => Effect.gen(function* () {
              if (!isExperienceText(input)) return yield* saveItem(input, context)
              const id = input.id
              const previous = id ? yield* allowed("read", context, WorkbenchTools.itemResource(definitions(), id),
                async () => readWorkbench(await sharedWorkbench(global.data, location.directory), id),
                undefined, documents()) : undefined
              const prior = previous?.data.kind === "experience" ? previous.data : undefined
              return yield* saveItem({
                ...input,
                description: input.description || experiencePreview(input.data.content),
                data: {
                  kind: "experience", when: "", steps: [input.data.content], exceptions: "",
                  status: input.data.status ?? prior?.status ?? "draft",
                  source: input.data.source ?? prior?.source ?? "",
                },
              }, context)
            }),
          }),
          "edit",
        ),
        canvas_workflow_list: Tool.withPermission(Tool.make({
          description: "List canvas workflow drafts and publications across projects. Follow cursor for more entries. The list is independent of Static and Dynamic workflows.",
          searchHint: "list personal canvas workflows",
          shouldDefer: true,
          input: Schema.Struct({ cursor: Schema.optional(Workbench.ID) }),
          output: Workbench.Listing,
          execute: (input, context) => Effect.gen(function* () {
            yield* authorize("read", context, documents(), undefined, documents())
            const directory = yield* catalog
            return yield* attempt(() => listWorkbench(directory, input.cursor, "workflow"))
          }),
        }), "read"),
        canvas_workflow_get: Tool.withPermission(Tool.make({
          description: "Read a canvas workflow definition and revision by its ID across projects. Use the returned revision when updating the draft.",
          searchHint: "read canvas workflow graph",
          shouldDefer: true,
          input: CanvasID,
          output: Workbench.Item,
          execute: (input, context) => allowed("read", context, path.join(documents(), `${input.id}.json`), async () => {
            const item = await readWorkbench(await sharedWorkbench(global.data, location.directory), input.id)
            if (item.data.kind !== "workflow") throw new Error("This item is not a canvas workflow")
            return item
          }),
        }), "read"),
        canvas_workflow_create: Tool.withPermission(Tool.make({
          description: "Create a reusable canvas workflow and record this conversation as its source. Provide title, description and a connected executable graph. Put user-varying requirements (for example story) in start.config.fields and reference them with {{n_start.story}}; do not hardcode the current story throughout the graph. LLM nodes handle scripts/plans using config.fields for structured output; media nodes use configured provider/model IDs and config.input or mediaInputs for references; Agent nodes execute authorized desktop/MCP/shell tools (including editing software) and can declare config.fields with typed media outputs {kind,path,name,mime}. Python/JavaScript Code nodes transform data in an isolated sandbox: source belongs in prompt, arguments in config.references; they cannot access the host filesystem, tools, shell or network. Connect every production stage and the final media to an output node. Saving validates the graph but does not execute it. If the user asks to create and execute a new workflow, call canvas_workflow_run with create, start-field args and a stable requestID so that creation and real graph execution are handled together. Do not execute production work in the host chat in place of those nodes or claim a saved draft has run." + " " + canvasConfigurationHelp,
          searchHint: "create configure model tools reusable visual workflow canvas 制作 创建 编排 工作流",
          shouldDefer: true,
          input: Schema.Struct(CanvasFields),
          output: Workbench.Item,
          execute: saveItem,
        }), "edit"),
        canvas_workflow_update: Tool.withPermission(Tool.make({
          description: "Update a saved reusable canvas workflow at the revision returned by canvas_workflow_get. " + nodeEditHelp + " " + canvasConfigurationHelp + " Node edits return the saved revision and changed node IDs. Updating validates the complete graph; use canvas_workflow_run for requested execution.",
          searchHint: "edit update patch node configuration model tools visual workflow canvas 修改 节点 配置 工作流",
          shouldDefer: true,
          input: CanvasEdit,
          output: Schema.Union([Workbench.Item, Schema.Struct({
            id: Workbench.ID, revision: Schema.String, title: Schema.String, changedNodeIDs: Schema.Array(Workbench.NodeID),
          })]),
          execute: (input, context) => Effect.gen(function* () {
            const graph = yield* prepareCanvas(input, context)
            const item = yield* saveItem({ ...graph, id: input.id, expectedRevision: input.expectedRevision }, context)
            return input.nodeChanges ? {
              id: item.id, revision: item.revision, title: item.title, changedNodeIDs: input.nodeChanges.map(change => change.id),
            } : item
          }),
        }), "edit"),
        canvas_workflow_validate: Tool.make({
          description: "Check a complete canvas definition or preview node edits against a saved revision. " + nodeEditHelp + " Returns issues without saving or executing.",
          searchHint: "validate check canvas workflow graph node configuration before saving 校验 节点 配置",
          shouldDefer: true,
          input: CanvasValidation,
          output: Schema.Struct({ issues: Schema.Array(Schema.String) }),
          execute: (input, context) => prepareCanvas(input, context).pipe(
            Effect.flatMap(graph => checkCanvasModels(graph.data, context, models, sessions).pipe(
              Effect.andThen(attempt(() => checkCanvasWorkflow(graph))),
            )),
            Effect.as({ issues: [] as string[] }),
            Effect.catchTag("LLM.ToolFailure", error => Effect.succeed({ issues: [error.message] })),
          ),
        }),
        canvas_workflow_publish: Tool.withPermission(Tool.make({
          description: "Publish the exact saved revision of a canvas workflow when requested. Returns the published revision for canvas_workflow_run in published mode. Publication does not start a run.",
          searchHint: "publish release canvas workflow revision 发布画布工作流",
          shouldDefer: true,
          input: Schema.Struct({ id: Workbench.ID, expectedRevision: Schema.String }),
          output: Workbench.Publication,
          execute: (input, context) => Effect.gen(function* () {
            const scriptName = yield* allowed("read", context, path.join(documents(), `${input.id}.json`), async () => {
              const item = await readWorkbench(await sharedWorkbench(global.data, location.directory), input.id)
              if (item.revision !== input.expectedRevision) throw new Error("The draft changed. Read its latest revision before publishing.")
              return compileWorkflow(item).name
            })
            const script = path.join(definitions(), ".stodex", "workflows", `${scriptName}.js`)
            const result = yield* allowed("edit", context, script, () => publishWorkbench(definitions(), input.id, input.expectedRevision))
            yield* updated(input.id, "change", definitions())
            return result
          }),
        }), "edit"),
        canvas_workflow_runs: Tool.withPermission(Tool.make({
          description: "Find recent canvas run IDs for this conversation and its collaborating agents. Optionally filter by canvas ID. Follow cursor to see older runs. Use status or result for one run.",
          searchHint: "list history canvas workflow runs execution 运行记录",
          shouldDefer: true,
          input: Schema.Struct({ id: Schema.optional(Workbench.ID), cursor: Schema.optional(Schema.String) }),
          output: Schema.Struct({ runs: Schema.Array(Schema.Struct({
            ...CanvasStatus.fields, itemID: Workbench.ID, revision: Schema.String, title: Schema.String, startedAt: Schema.Number,
          })), cursor: Schema.optional(Schema.String) }),
          execute: (input, context) => Effect.gen(function* () {
            const conversation = yield* workbenchConversation(context.sessionID, location.directory)
            return yield* allowed("read", context, folder, async () => {
              const { listCanvasRuns } = await import("@/workbench/runs")
              const { runs } = await listCanvasRuns(location.directory, { id: input.id })
              const history = runs.flatMap((run) => run.canvas && (run.hostSessionID === context.sessionID ||
                (run.canvas.conversationID ?? run.hostSessionID) === conversation) ? [{
                  runId: run.runId, status: run.status, paused: run.paused, itemID: run.canvas.itemID,
                  revision: run.canvas.revision, title: run.canvas.title ?? run.workflowName, startedAt: run.startedAt,
                }] : [])
              const offset = input.cursor ? history.findIndex((run) => run.runId === input.cursor) + 1 : 0
              if (input.cursor && !offset) throw new Error("Unknown cursor in this conversation")
              const page = history.slice(offset, offset + 30)
              return { runs: page, cursor: offset + page.length < history.length ? page.at(-1)?.runId : undefined }
            })
          }),
        }), "read"),
        canvas_workflow_status: Tool.withPermission(Tool.make({
          description: "Read the live status and executed step states of a canvas run launched by this conversation. Use the returned runId to get the result after it ends.",
          searchHint: "canvas workflow progress status nodes",
          shouldDefer: true,
          input: CanvasRun,
          output: Schema.Struct({ ...CanvasStatus.fields, steps: Schema.Array(Schema.Struct({
            id: Schema.String, title: Schema.String, status: Schema.String,
          })) }),
          execute: (input, context) => readRun(input.runId, context).pipe(Effect.map(({ run }) => ({
            runId: run.runId, status: run.status, paused: run.paused, error: run.error,
            steps: (run.nodeTrace ?? []).map((step) => ({ id: step.node, title: step.title, status: step.status })),
          }))),
        }), "read"),
        canvas_workflow_result: Tool.withPermission(Tool.make({
          description: "Retrieve the recorded output or terminal error of a canvas workflow run owned by this conversation. A running workflow has no final output yet.",
          searchHint: "canvas workflow output result artifact completion",
          shouldDefer: true,
          input: CanvasRun,
          output: Schema.Struct({ ...CanvasStatus.fields, result: Schema.optional(Schema.Unknown) }),
          execute: (input, context) => readRun(input.runId, context).pipe(Effect.map(({ run }) => ({
            runId: run.runId, status: run.status, paused: run.paused, error: run.error,
            result: run.status === "running" ? undefined : run.returnValue,
          }))),
        }), "read"),
        canvas_workflow_save_result: Tool.withPermission(Tool.make({
          description: 'Save the actual recorded canvas output as a personal library page, or use destination {"kind":"experience","content":"…"} for a free-form personal experience draft with the real run as its source. No fixed sections are required. Returns a shared item ID for workspace_read, workspace_write or SendMessage. Retrying the same destination reuses the item and preserves any edits.',
          searchHint: "save handoff share canvas output library experience 交付 资料空间 工作经验",
          shouldDefer: true,
          input: Schema.Struct({
            runId: Schema.String, title: Schema.String,
            destination: Schema.Union([
              Schema.Struct({ kind: Schema.Literal("page") }),
              ExperienceText,
              Schema.Struct({ kind: Schema.Literal("experience"), when: Schema.String, steps: Schema.Array(Schema.String), exceptions: Schema.optional(Schema.String) }),
            ]),
          }),
          output: Schema.Struct({ id: Workbench.ID, title: Schema.String, revision: Schema.String, kind: Schema.Literals(["page", "experience"]) }),
          execute: (input, context) => Effect.gen(function* () {
            const { run, origin, conversation } = yield* readRun(input.runId, context)
            if (run.status !== "completed" || run.returnValue === undefined)
              return yield* new Tool.Failure({ message: "Only a completed canvas run with a recorded output can be delivered" })
            const destination = "content" in input.destination
              ? { kind: "experience" as const, when: "", steps: [input.destination.content], exceptions: "" }
              : input.destination
            if (destination.kind === "experience" && (!destination.steps.length || destination.steps.some((step) => !step.trim())))
              return yield* new Tool.Failure({ message: "Supply non-empty experience text" })
            const { canvasDeliveryID } = yield* Effect.promise(() => import("@/workbench/runs"))
            const id = canvasDeliveryID(run, destination.kind)
            const source = `${origin.title ?? run.workflowName} · ${run.runId} · ${origin.revision}`
            const target = yield* attempt(() => WorkbenchTools.writeTarget(global.data, location.directory, destination.kind, id))
            const item = yield* allowed("edit", context, WorkbenchTools.itemResource(target.directory, id), () => WorkbenchTools.write(target, {
              title: input.title, description: "content" in input.destination ? experiencePreview(input.destination.content) : source,
              data: destination.kind === "page"
                ? { kind: "page", content: typeof run.returnValue === "string" ? run.returnValue : JSON.stringify(run.returnValue, null, 2) }
                : { ...destination, status: "draft", exceptions: destination.exceptions ?? "", source },
            }, conversation, { id, sourceRun: { runId: run.runId, itemID: origin.itemID, revision: origin.revision } }),
              undefined, WorkbenchTools.itemDirectory(target.directory))
            yield* updated(item.id, "change", target.directory)
            return { id: item.id, title: item.title, revision: item.revision, kind: destination.kind }
          }),
        }), "edit"),
        canvas_workflow_stop: Tool.withPermission(Tool.make({
          description: "Stop an active canvas workflow run owned by this conversation when asked. Use the exact runId.",
          searchHint: "cancel stop canvas workflow run",
          shouldDefer: true,
          input: CanvasRun,
          output: Schema.Struct({ ok: Schema.Boolean, reason: Schema.optional(Schema.String) }),
          execute: (input, context) => Effect.gen(function* () {
            const { run, origin, conversation } = yield* readRun(input.runId, context)
            if (context.sessionID !== run.hostSessionID && context.sessionID !== conversation)
              return { ok: false, reason: "Only the launching agent or its main conversation can stop this run" }
            return yield* allowed("edit", context, path.join(folder, `${origin.itemID}.json`), async () => {
              const { stopCanvasRun } = await import("@/workbench/runs")
              return stopCanvasRun(location.directory, input.runId, run.hostSessionID)
            })
          }),
        }), "edit"),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/workbench-v2",
  layer,
  deps: [ToolRegistry.toolsNode, PermissionV2.node, Location.node, EventV2.node, Global.node, Database.node, SessionStore.node, TeamStore.node, Catalog.node],
})

export * as WorkbenchV2Tools from "./workbench-v2"
