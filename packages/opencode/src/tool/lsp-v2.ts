import path from "node:path"
import { pathToFileURL } from "node:url"
import type {
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  DocumentSymbol,
  Hover,
  Location as LspLocation,
  LocationLink,
  SymbolInformation,
} from "vscode-languageserver-types"
import { Effect, Layer, Schema } from "effect"
import { Location } from "@opencode-ai/core/location"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Tool } from "@opencode-ai/core/tool/tool"
import { Tools } from "@opencode-ai/core/tool/tools"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { makeLocationNode } from "@opencode-ai/core/effect/app-node"
import { LSP as LegacyLSP } from "@/lsp/lsp"
import { Project as LegacyProject } from "@/project/project"
import { InstanceRef } from "@/effect/instance-ref"
import type { InstanceContext } from "@/project/instance-context"
import {
  formatDocumentSymbolResult,
  formatFindReferencesResult,
  formatGoToDefinitionResult,
  formatHoverResult,
  formatIncomingCallsResult,
  formatOutgoingCallsResult,
  formatPrepareCallHierarchyResult,
  formatWorkspaceSymbolResult,
} from "./lsp-formatters"

const operations = [
  "goToDefinition",
  "findReferences",
  "hover",
  "documentSymbol",
  "workspaceSymbol",
  "goToImplementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
] as const

const Input = Schema.Struct({
  operation: Schema.Literals(operations).annotate({ description: "The LSP operation to perform" }),
  filePath: Schema.String.annotate({ description: "The absolute or relative path to the file" }),
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description: "The line number (1-based, as shown in editors)",
  }),
  character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
    description: "The character offset (1-based, as shown in editors)",
  }),
})

const Output = Schema.Struct({
  operation: Schema.Literals(operations),
  result: Schema.String,
  filePath: Schema.String,
  resultCount: Schema.optional(Schema.Int),
  fileCount: Schema.optional(Schema.Int),
})

type Result = typeof Output.Type

function makeLspTool(
  location: Location.Interface,
  lsp: LegacyLSP.Interface,
  project: LegacyProject.Interface,
  fs: FSUtil.Interface,
  permission: PermissionV2.Interface,
) {
  return Tool.make({
    description:
      "Use the language server to inspect definitions, references, hover information, symbols, implementations, and call hierarchies.",
    searchHint: "code intelligence (definitions, references, symbols, hover)",
    input: Input,
    output: Output,
    toModelOutput: ({ output }) => [{ type: "text" as const, text: output.result }],
    execute: (input, context) =>
      Effect.gen(function* () {
        const file = path.isAbsolute(input.filePath) ? input.filePath : path.resolve(location.directory, input.filePath)
        const inside = FSUtil.contains(location.directory, file) || FSUtil.contains(location.project.directory, file)
        if (!inside) {
          yield* permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "external_directory",
            resources: [file],
            save: ["*"],
            source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
            metadata: { operation: input.operation, filePath: file },
          })
        }
        if (input.operation !== "workspaceSymbol" && !(yield* fs.isFile(file))) {
          return {
            operation: input.operation,
            result: `File does not exist: ${input.filePath}`,
            filePath: input.filePath,
          } satisfies Result
        }

        const legacyProject = yield* project.get(location.project.id)
        if (!legacyProject) {
          return {
            operation: input.operation,
            result: "Project context is unavailable for LSP operations",
            filePath: input.filePath,
          } satisfies Result
        }
        const instance: InstanceContext = {
          directory: location.directory,
          worktree: legacyProject.worktree,
          project: legacyProject,
        }
        const withInstance = <A>(effect: Effect.Effect<A>) => effect.pipe(Effect.provideService(InstanceRef, instance))

        if (input.operation !== "workspaceSymbol") {
          const available = yield* withInstance(lsp.hasClients(file))
          if (!available) {
            return {
              operation: input.operation,
              result: `No LSP server available for file type: ${path.extname(file)}`,
              filePath: input.filePath,
            } satisfies Result
          }
          yield* withInstance(lsp.touchFile(file, "document"))
        }

        const position = { file, line: input.line - 1, character: input.character - 1 }
        const raw: unknown = yield* withInstance(
          (() => {
            switch (input.operation) {
              case "goToDefinition":
                return lsp.definition(position)
              case "findReferences":
                return lsp.references(position)
              case "hover":
                return lsp.hover(position)
              case "documentSymbol":
                return lsp.documentSymbol(pathToUri(file))
              case "workspaceSymbol":
                return lsp.workspaceSymbol("")
              case "goToImplementation":
                return lsp.implementation(position)
              case "prepareCallHierarchy":
                return lsp.prepareCallHierarchy(position)
              case "incomingCalls":
                return lsp.incomingCalls(position)
              case "outgoingCalls":
                return lsp.outgoingCalls(position)
            }
          })(),
        )
        const count = Array.isArray(raw) ? raw.length : raw === null || raw === undefined ? 0 : 1
        const result = formatResult(input.operation, raw, location.directory)
        return {
          operation: input.operation,
          result,
          filePath: input.filePath,
          resultCount: count,
          fileCount: count === 0 ? 0 : undefined,
        } satisfies Result
      }).pipe(Effect.mapError((error) => new Tool.Failure({ message: String(error) }))),
  })
}

function pathToUri(file: string) {
  return pathToFileURL(file).href
}

function formatResult(operation: (typeof operations)[number], raw: unknown, cwd: string) {
  switch (operation) {
    case "goToDefinition":
      return formatGoToDefinitionResult(
        (Array.isArray(raw) ? raw : raw === null || raw === undefined ? null : raw) as
          | LspLocation
          | LspLocation[]
          | LocationLink
          | LocationLink[]
          | null,
        cwd,
      )
    case "findReferences":
      return formatFindReferencesResult((Array.isArray(raw) ? raw : null) as LspLocation[] | null, cwd)
    case "hover":
      return formatHoverResult((raw ?? null) as Hover | null, cwd)
    case "documentSymbol":
      return formatDocumentSymbolResult(
        (Array.isArray(raw) ? raw : null) as DocumentSymbol[] | SymbolInformation[] | null,
        cwd,
      )
    case "workspaceSymbol":
      return formatWorkspaceSymbolResult((Array.isArray(raw) ? raw : null) as SymbolInformation[] | null, cwd)
    case "prepareCallHierarchy":
      return formatPrepareCallHierarchyResult((Array.isArray(raw) ? raw : null) as CallHierarchyItem[] | null, cwd)
    case "incomingCalls":
      return formatIncomingCallsResult((Array.isArray(raw) ? raw : null) as CallHierarchyIncomingCall[] | null, cwd)
    case "outgoingCalls":
      return formatOutgoingCallsResult((Array.isArray(raw) ? raw : null) as CallHierarchyOutgoingCall[] | null, cwd)
    case "goToImplementation":
      return formatGoToDefinitionResult(
        (Array.isArray(raw) ? raw : raw === null || raw === undefined ? null : raw) as
          | LspLocation
          | LspLocation[]
          | LocationLink
          | LocationLink[]
          | null,
        cwd,
      )
  }
}

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const location = yield* Location.Service
    const lsp = yield* LegacyLSP.Service
    const project = yield* LegacyProject.Service
    const fs = yield* FSUtil.Service
    const permission = yield* PermissionV2.Service
    yield* tools.register({ LSP: makeLspTool(location, lsp, project, fs, permission) }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/lsp-v2",
  layer,
  deps: [Location.node, ToolRegistry.toolsNode, LegacyLSP.node, LegacyProject.node, FSUtil.node, PermissionV2.node],
})

export * as LspV2Tools from "./lsp-v2"
