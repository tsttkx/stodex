import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Workbench } from "@stodex-ai/schema/workbench"
import { ConflictError } from "@stodex-ai/protocol/errors"
import { optional, NonNegativeInt } from "@stodex-ai/schema/schema"
import { DynamicWorkflowControlOutcome, DynamicWorkflowRunProgress } from "./dynamic-workflow"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"

export class WorkbenchError extends Schema.ErrorClass<WorkbenchError>("WorkbenchError")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export const WorkbenchApi = HttpApi.make("workbench").add(
  HttpApiGroup.make("workbench")
    .add(
      HttpApiEndpoint.post("importMedia", "/web/workbench/media", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, name: Schema.String }),
        payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
        success: Workbench.MediaReference,
        error: WorkbenchError,
      }).annotateMerge(OpenApi.annotations({ identifier: "workbench.importMedia", summary: "Import a workflow image or video" })),
      HttpApiEndpoint.post("previewMedia", "/web/workbench/media/preview", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, path: Schema.String, name: optional(Schema.String) }),
        success: Schema.Struct({ url: Schema.String }),
        error: WorkbenchError,
      }).annotateMerge(OpenApi.annotations({ identifier: "workbench.previewMedia", summary: "Create a short-lived preview for one project artifact" })),
      HttpApiEndpoint.get("list", "/web/workbench", {
        query: Schema.Struct({
          ...WorkspaceRoutingQueryFields,
          cursor: optional(Workbench.ID),
          kind: optional(Workbench.Kind),
          parentID: optional(Workbench.ID),
          fileType: optional(Workbench.LibraryFileType),
          trash: optional(Schema.Literal("true")),
          query: optional(Schema.String.check(Schema.isMaxLength(200))),
        }),
        success: Workbench.Listing,
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.list",
          summary: "List project library items, visual workflows and work experience",
        }),
      ),
      HttpApiEndpoint.get("read", "/web/workbench/item", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, id: Workbench.ID }),
        success: Workbench.Item,
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "workbench.read", summary: "Read one project workspace item" }),
      ),
      HttpApiEndpoint.put("save", "/web/workbench/item", {
        query: WorkspaceRoutingQuery,
        payload: Workbench.Save,
        success: Workbench.Item,
        error: [WorkbenchError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.save",
          summary: "Save a workspace item with revision conflict protection",
        }),
      ),
      HttpApiEndpoint.post("initializeLibrary", "/web/workbench/library/initialize", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ importProject: optional(Schema.Boolean) }),
        success: Schema.Struct({ directory: Schema.String }),
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.initializeLibrary",
          summary: "Initialize the personal library and optionally import project items",
        }),
      ),
      HttpApiEndpoint.get("libraryHistory", "/web/workbench/library/history", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, id: Workbench.ID }),
        success: Schema.Array(Workbench.Item),
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.libraryHistory",
          summary: "Read saved revisions of a project library item",
        }),
      ),
      HttpApiEndpoint.post("libraryMutation", "/web/workbench/library/item", {
        query: WorkspaceRoutingQuery,
        payload: Workbench.LibraryMutation,
        success: Workbench.Item,
        error: [WorkbenchError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.libraryMutation",
          summary: "Manage the trash and versions of a project library item",
        }),
      ),
      HttpApiEndpoint.post("libraryUpload", "/web/workbench/library/files", {
        query: WorkspaceRoutingQuery,
        payload: Workbench.LibraryUpload,
        success: Workbench.Item,
        error: [WorkbenchError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.libraryUpload",
          summary: "Upload a library file or save a new revision of an existing file",
        }),
      ),
      HttpApiEndpoint.post("libraryUploadStream", "/web/workbench/library/stream", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields,
          filename: Schema.String.check(Schema.isMaxLength(200)), parentID: optional(Workbench.ID),
          id: optional(Workbench.ID), expectedRevision: optional(Schema.String), referencePhoto: optional(Schema.Literal("true")),
        }),
        payload: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
        success: Workbench.Item, error: [WorkbenchError, ConflictError],
      }).annotateMerge(OpenApi.annotations({ identifier: "workbench.libraryUploadStream", summary: "Stream a library file without Base64 encoding" })),
      HttpApiEndpoint.post("libraryPreview", "/web/workbench/library/preview", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, path: Schema.String, name: optional(Schema.String) }),
        success: Schema.Struct({ url: Schema.String, bytes: NonNegativeInt }), error: WorkbenchError,
      }).annotateMerge(OpenApi.annotations({ identifier: "workbench.libraryPreview", summary: "Preview a library video or audio file using byte ranges" })),
      HttpApiEndpoint.post("libraryProposal", "/web/workbench/library/proposal", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          action: Schema.Literals(["generate", "revise"]),
          text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(6000)),
          title: Schema.String.check(Schema.isMaxLength(200)),
          selection: optional(Schema.String.check(Schema.isMaxLength(12000))),
          context: optional(Schema.String.check(Schema.isMaxLength(3000))),
          guidance: optional(Schema.String.check(Schema.isMaxLength(3000))),
          model: optional(Schema.Struct({ providerID: ProviderV2.ID, modelID: ModelV2.ID })),
        }),
        success: Schema.Struct({ text: Schema.String }),
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.libraryProposal",
          summary: "Generate a draft or suggest replacement text without changing the saved page",
        }),
      ),
      HttpApiEndpoint.post("publish", "/web/workbench/workflow", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ id: Workbench.ID, expectedRevision: Schema.String }),
        success: Workbench.Publication,
        error: [WorkbenchError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.publish",
          summary: "Compile a visual graph for the existing Dynamic Workflow tool without starting a run",
        }),
      ),
      HttpApiEndpoint.get("publication", "/web/workbench/workflow", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, id: Workbench.ID }),
        success: Schema.NullOr(Workbench.Publication),
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "workbench.publication", summary: "Read the current workflow publication" }),
      ),
      HttpApiEndpoint.post("check", "/web/workbench/workflow/check", {
        query: WorkspaceRoutingQuery,
        payload: Workbench.Save,
        success: Schema.Struct({ issues: Schema.Array(Schema.String) }),
      }).annotateMerge(
        OpenApi.annotations({ identifier: "workbench.check", summary: "Validate a draft workflow without running it" }),
      ),
      HttpApiEndpoint.post("run", "/web/workbench/workflow/run", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          id: Workbench.ID,
          sessionID: Schema.String,
          args: Schema.Json,
          mode: Schema.Literals(["draft", "published"]),
          requestID: optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
          nodeID: optional(Workbench.NodeID),
          expectedRevision: optional(Schema.String),
        }),
        success: Schema.Struct({ runId: Schema.String }),
        error: [WorkbenchError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.run",
          summary: "Run a visual workflow in an authorized host session",
        }),
      ),
      HttpApiEndpoint.get("runs", "/web/workbench/workflow/runs", {
        query: Schema.Struct({
          ...WorkspaceRoutingQueryFields,
          id: optional(Workbench.ID),
          scope: optional(Schema.Literal("workflow")),
          runId: optional(Schema.String),
          snapshot: optional(Schema.Literal("true")),
        }),
        success: Schema.Struct({
          runs: Schema.Array(DynamicWorkflowRunProgress),
          snapshot: optional(Workbench.Workflow),
        }),
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.runs",
          summary: "List visual runs in this project or across registered projects for one workflow",
        }),
      ),
      HttpApiEndpoint.post("stop", "/web/workbench/workflow/stop", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ runId: Schema.String }),
        success: DynamicWorkflowControlOutcome,
        error: WorkbenchError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "workbench.stop",
          summary: "Stop a visual workflow in the current project directory",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
  HttpApiGroup.make("workbench-media-preview").add(
    HttpApiEndpoint.get("play", "/web/workbench/media/play", {
      query: Schema.Struct({ ticket: Schema.String, download: optional(Schema.Literal("1")) }),
      success: HttpApiSchema.StreamUint8Array(),
    }).annotateMerge(OpenApi.annotations({ identifier: "workbenchMedia.play", summary: "Stream the media artifact authorized by a preview ticket" })),
  ),
)
