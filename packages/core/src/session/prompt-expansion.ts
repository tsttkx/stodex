export * as PromptExpansion from "./prompt-expansion"

import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { PromptInput } from "@stodex-ai/schema/prompt-input"
import { AgentV2 } from "../agent"
import { CommandV2 } from "../command"
import { StatusLine } from "../status-line"
import { FSUtil } from "../fs-util"
import { Location } from "../location"
import { LocationMutation } from "../location-mutation"
import { MCPResource } from "../mcp-resource"
import { PermissionV2 } from "../permission"
import { Reference } from "../reference"
import { Token } from "../util/token"
import { FileAttachment, Prompt } from "./prompt"
import { tryParseShellCommand } from "./shell-quote"
import { collectBoundedResponseBody } from "../tool/http-body"
import { BatchPrompt } from "../plugin/command/batch"

const ATTACHMENT_TIMEOUT = "1 second"
const MAX_DIR_ENTRIES = 1_000
const MAX_FILE_SIZE = 0.25 * 1024 * 1024
const MAX_LINES_TO_READ = 2_000
const MAX_OUTPUT_TOKENS = 25_000
const PDF_TARGET_RAW_SIZE = 20 * 1024 * 1024
const PDF_AT_MENTION_INLINE_THRESHOLD = 10
const MAX_REMOTE_ATTACHMENT_BYTES = 20 * 1024 * 1024
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])

export const needsNativeExpansion = (input: PromptInput.Prompt) =>
  input.text.startsWith("/") ||
  extractAtMentionedFiles(input.text).length > 0 ||
  extractMcpResourceMentions(input.text).length > 0 ||
  extractAgentMentions(input.text).length > 0 ||
  !!input.files?.some((file) => !file.uri.startsWith("data:"))

export const resolveExplicit = (input: PromptInput.Prompt) => {
  const files = input.files?.map((file) => {
    const dataMime = file.uri.match(/^data:([^;,]+)[;,]/i)?.[1]
    const target = URL.canParse(file.uri) ? new URL(file.uri).pathname : (file.name ?? file.uri)
    return FileAttachment.make({
      ...file,
      mime: dataMime ?? (target.endsWith("/") ? "application/x-directory" : FSUtil.mimeType(target)),
    })
  })
  return Prompt.make({
    text: input.text,
    ...(input.subtask === undefined ? {} : { subtask: input.subtask }),
    ...(files === undefined ? {} : { files }),
    ...(input.agents === undefined ? {} : { agents: input.agents }),
    ...(input.additionalDirectories === undefined
      ? {}
      : { additionalDirectories: input.additionalDirectories }),
    ...(input.additionalDirectoryInstructions === undefined
      ? {}
      : { additionalDirectoryInstructions: input.additionalDirectoryInstructions }),
    ...(input.format === undefined ? {} : { format: input.format }),
    ...(input.system === undefined ? {} : { system: input.system }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.execution === undefined ? {} : { execution: input.execution }),
  })
}

export const resolve = Effect.fn("PromptExpansion.resolve")(function* (
  input: PromptInput.Prompt,
  context: {
    readonly permissions: PermissionV2.Ruleset
    readonly filesystem: FSUtil.Interface
    readonly http: HttpClient.HttpClient
    readonly agent?: AgentV2.ID
  },
) {
  const agents = yield* AgentV2.Service
  const commands = yield* CommandV2.Service
  const text = yield* expandTemplate(input.text, commands)
  const resolvedInput = { ...input, text }
  const selected = yield* agents.resolve(context.agent)
  const permissions = PermissionV2.merge(selected?.permissions ?? [], context.permissions)
  const explicitFiles = yield* processExplicitFiles(
    resolvedInput.files ?? [],
    permissions,
    context.filesystem,
    context.http,
  )
  // Time out individual lookups. One slow PDF or MCP server must not discard completed attachments.
  const expanded = yield* Effect.all(
    {
      files: processAtMentionedFiles(text, permissions, context.filesystem),
      resources: processMcpResourceAttachments(text),
    },
    { concurrency: "unbounded" },
  )
  const mentionedAgents = processAgentMentions(text, yield* agents.all(), permissions)
  const explicit = resolveExplicit({ ...resolvedInput, files: undefined })
  const resolvedAgents = [
    ...(explicit.agents ?? []),
    ...mentionedAgents
      .filter((name) => !explicit.agents?.some((agent) => agent.name === name))
      .map((name) => ({ name })),
  ]
  return Prompt.make({
    text,
    ...(input.subtask === undefined ? {} : { subtask: input.subtask }),
    ...(explicitFiles.length + expanded.files.length + expanded.resources.length === 0
      ? {}
      : { files: [...explicitFiles, ...expanded.files, ...expanded.resources] }),
    ...(resolvedAgents.length === 0 ? {} : { agents: resolvedAgents }),
    ...(explicit.additionalDirectories === undefined ? {} : { additionalDirectories: explicit.additionalDirectories }),
    ...(explicit.additionalDirectoryInstructions === undefined
      ? {}
      : { additionalDirectoryInstructions: explicit.additionalDirectoryInstructions }),
    ...(input.format === undefined ? {} : { format: input.format }),
    ...(input.system === undefined ? {} : { system: input.system }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.execution === undefined ? {} : { execution: input.execution }),
  })
})

const expandTemplate = Effect.fn("PromptExpansion.expandTemplate")(function* (
  input: string,
  commands: CommandV2.Interface,
) {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(input)
  if (!match?.[1]) return input
  const command = yield* commands.get(match[1])
  if (!command) return input
  if (match[1] === "batch" && command.template === BatchPrompt.template) {
    const location = yield* Location.Service
    return BatchPrompt.command(match[2], location.vcs?.type === "git")
  }
  if (match[1] === "statusline") return StatusLine.commandPrompt(match[2])
  return substituteArguments(command.template, match[2])
})

export function parseArguments(args: string): string[] {
  if (!args || !args.trim()) return []
  const result = tryParseShellCommand(args, (key) => `$${key}`)
  if (!result.success) return args.split(/\s+/).filter(Boolean)
  return result.tokens.filter((token): token is string => typeof token === "string")
}

export function substituteArguments(content: string, args: string | undefined, appendIfNoPlaceholder = true) {
  if (args === undefined) return content
  const placeholders = /\$ARGUMENTS(?:\[(\d+)\])?|\$(\d+)(?!\w)/g
  if (content.search(placeholders) === -1)
    return appendIfNoPlaceholder && args ? `${content}\n\nARGUMENTS: ${args}` : content
  const parsedArgs = parseArguments(args)
  return content.replace(placeholders, (_, indexed: string | undefined, shorthand: string | undefined) => {
    const index = indexed ?? shorthand
    return index === undefined ? args : (parsedArgs[Number(index)] ?? "")
  })
}

const processAtMentionedFiles = Effect.fn("PromptExpansion.processAtMentionedFiles")(function* (
  input: string,
  permissions: PermissionV2.Ruleset,
  fs: FSUtil.Interface,
) {
  const mentions = extractAtMentionedFiles(input)
  if (!mentions.length) return []
  const location = yield* Location.Service
  const mutation = yield* LocationMutation.Service
  const references = yield* Reference.Service
  const availableReferences = yield* references.list().pipe(Effect.timeout(ATTACHMENT_TIMEOUT), Effect.catch(() => Effect.void))
  if (!availableReferences) return []
  return yield* Effect.forEach(
    mentions,
    (mention) =>
      Effect.gen(function* () {
        const parsed = parseAtMentionedFileLines(mention)
        const expanded = resolveAtMentionPath(parsed.filename, location.directory, availableReferences)
        if (!expanded) return
        return yield* materializePath({
          path: expanded,
          origin: "at-mention",
          lineStart: parsed.lineStart,
          lineEnd: parsed.lineEnd,
          permissions,
          fs,
          mutation,
        }).pipe(Effect.timeout(FSUtil.mimeType(expanded) === "application/pdf" ? "12 seconds" : ATTACHMENT_TIMEOUT))
      }).pipe(Effect.catch(() => Effect.void)),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((files) => files.filter((file): file is FileAttachment => file !== undefined)))
})

const processExplicitFiles = Effect.fn("PromptExpansion.processExplicitFiles")(function* (
  files: ReadonlyArray<PromptInput.FileAttachment>,
  permissions: PermissionV2.Ruleset,
  fs: FSUtil.Interface,
  http: HttpClient.HttpClient,
) {
  const location = yield* Location.Service
  const mutation = yield* LocationMutation.Service
  return yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        if (file.uri.startsWith("data:")) return resolveExplicit({ text: "", files: [file] }).files?.[0]
        const local = file.uri.startsWith("file:")
          ? fileURLToPath(file.uri)
          : path.isAbsolute(FSUtil.windowsPath(file.uri)) || !URL.canParse(file.uri)
            ? expandPath(file.uri, location.directory)
            : undefined
        if (!local) {
          const remote = new URL(file.uri)
          if (remote.protocol !== "http:" && remote.protocol !== "https:")
            return resolveExplicit({ text: "", files: [file] }).files?.[0]
          return yield* materializeRemote(file, remote, http)
        }
        const materialized = yield* materializePath({ path: local, origin: "file", permissions, fs, mutation })
        if (!materialized) return
        return FileAttachment.make({
          ...materialized,
          description: file.description,
          source: file.source,
        })
      }).pipe(Effect.catch(() => Effect.void)),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((resolved) => resolved.filter((file): file is FileAttachment => file !== undefined)))
})

const materializeRemote = Effect.fn("PromptExpansion.materializeRemote")(function* (
  file: PromptInput.FileAttachment,
  remote: URL,
  http: HttpClient.HttpClient,
) {
  const response = yield* http
    .execute(HttpClientRequest.get(remote.href))
    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.timeout("30 seconds"))
  const bytes = yield* collectBoundedResponseBody(
    response,
    MAX_REMOTE_ATTACHMENT_BYTES,
    () => new Error(`Remote attachment exceeds ${MAX_REMOTE_ATTACHMENT_BYTES} bytes`),
  )
  const mime =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() || FSUtil.mimeType(remote.pathname)
  const name = file.name ?? path.basename(remote.pathname) ?? remote.href
  if (mime === "application/pdf") {
    if (bytes.byteLength === 0 || Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") return
    return FileAttachment.make({
      uri: dataURL(mime, bytes),
      mime,
      origin: "file",
      name,
      description: file.description,
      fileSize: bytes.byteLength,
      source: file.source,
    })
  }
  if (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json")) {
    if (bytes.byteLength > MAX_FILE_SIZE) return
    const content = yield* decodeText(bytes)
    if (Token.estimate(content) > MAX_OUTPUT_TOKENS) return
    return FileAttachment.make({
      uri: dataURL("text/plain", addLineNumbers(content, 1)),
      mime: "text/plain",
      origin: "file",
      name,
      description: file.description,
      source: file.source,
    })
  }
  return FileAttachment.make({
    uri: dataURL(mime, bytes),
    mime,
    name,
    description: file.description,
    source: file.source,
  })
})

const materializePath = Effect.fn("PromptExpansion.materializePath")(function* (input: {
  readonly path: string
  readonly origin: "file" | "at-mention"
  readonly lineStart?: number
  readonly lineEnd?: number
  readonly permissions: PermissionV2.Ruleset
  readonly fs: FSUtil.Interface
  readonly mutation: LocationMutation.Interface
}) {
  const target = yield* input.mutation
    .resolve({ path: input.path, kind: "directory" })
    .pipe(Effect.catch(() => Effect.void))
  if (!target) return
  if (
    target.externalDirectory &&
    PermissionV2.evaluate(target.externalDirectory.action, target.externalDirectory.resource, input.permissions)
      .effect !== "allow"
  )
    return
  if (PermissionV2.evaluate("read", target.resource, input.permissions).effect === "deny") return
  const info = yield* input.fs.stat(target.canonical).pipe(Effect.catch(() => Effect.void))
  if (!info) return
  if (info.type === "Directory") {
    const entries = yield* input.fs.readDirectoryEntries(target.canonical).pipe(Effect.catch(() => Effect.void))
    if (!entries) return
    const names = entries.slice(0, MAX_DIR_ENTRIES).map((entry) => entry.name)
    if (entries.length > MAX_DIR_ENTRIES) names.push(`\u2026 and ${entries.length - MAX_DIR_ENTRIES} more entries`)
    return FileAttachment.make({
      uri: dataURL("application/x-directory", names.join("\n")),
      mime: "application/x-directory",
      origin: input.origin,
      name: target.canonical,
    })
  }
  if (info.type !== "File") return
  const fileSize = Number(info.size)
  const mime = FSUtil.mimeType(target.canonical)
  if (mime === "application/pdf" && input.origin === "at-mention") {
    const pageCount = yield* getPDFPageCount(target.canonical)
    const effectivePageCount = pageCount ?? Math.ceil(fileSize / (100 * 1024))
    if (effectivePageCount > PDF_AT_MENTION_INLINE_THRESHOLD)
      return FileAttachment.make({
        uri: pathToFileURL(target.canonical).href,
        mime: "application/x-pdf-reference",
        origin: input.origin,
        name: target.canonical,
        pageCount: effectivePageCount,
        fileSize,
      })
  }
  if (mime === "application/pdf" && (fileSize === 0 || fileSize > PDF_TARGET_RAW_SIZE)) return
  if (mime !== "application/pdf" && fileSize > MAX_FILE_SIZE) return
  const bytes = yield* input.fs.readFile(target.canonical).pipe(Effect.catch(() => Effect.void))
  if (!bytes) return
  if (mime === "application/pdf") {
    if (Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") return
    return FileAttachment.make({
      uri: dataURL(mime, bytes),
      mime,
      origin: input.origin,
      name: target.canonical,
      fileSize,
    })
  }
  if (IMAGE_MIMES.has(mime))
    return FileAttachment.make({
      uri: dataURL(mime, bytes),
      mime,
      origin: input.origin,
      name: target.canonical,
    })
  const content = yield* decodeText(bytes).pipe(Effect.catch(() => Effect.void))
  if (content === undefined) return
  const selected = selectLines(content, input.lineStart, input.lineEnd)
  if (selected === undefined) return
  const bounded =
    Token.estimate(selected.content) <= MAX_OUTPUT_TOKENS
      ? selected
      : selectLines(content, input.lineStart ?? 1, (input.lineStart ?? 1) + MAX_LINES_TO_READ - 1)
  if (!bounded || Token.estimate(bounded.content) > MAX_OUTPUT_TOKENS) return
  return FileAttachment.make({
    uri: dataURL("text/plain", addLineNumbers(bounded.content, bounded.startLine)),
    mime: "text/plain",
    origin: input.origin,
    name: target.canonical,
  })
})

const getPDFPageCount = Effect.fn("PromptExpansion.getPDFPageCount")((filename: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const child = Bun.spawn(["pdfinfo", filename], { stdout: "pipe", stderr: "ignore", signal })
      // pdfinfo can fill the pipe with metadata before printing the page count or exiting.
      const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
      if (code !== 0) return
      const match = /^Pages:\s+(\d+)/m.exec(output)
      if (!match?.[1]) return
      const count = Number.parseInt(match[1], 10)
      return Number.isNaN(count) ? undefined : count
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(undefined) }),
    Effect.catch(() => Effect.succeed(undefined)),
  ),
)

const processAgentMentions = (input: string, agents: ReadonlyArray<AgentV2.Info>, permissions: PermissionV2.Ruleset) =>
  extractAgentMentions(input).flatMap((mention) => {
    const agentType = mention.replace("agent-", "")
    const agent = agents.find((candidate) => candidate.id === agentType)
    if (
      !agent ||
      agent.hidden ||
      agent.mode === "primary" ||
      PermissionV2.evaluate("task", agent.id, permissions).effect === "deny"
    )
      return []
    return [agent.id]
  })

const processMcpResourceAttachments = Effect.fn("PromptExpansion.processMcpResourceAttachments")(function* (
  input: string,
) {
  const mentions = extractMcpResourceMentions(input)
  if (!mentions.length) return []
  const service = yield* MCPResource.Service
  const resources = yield* service.list().pipe(Effect.timeout(ATTACHMENT_TIMEOUT), Effect.catch(() => Effect.void))
  if (!resources) return []
  return yield* Effect.forEach(
    mentions,
    (mention) =>
      Effect.gen(function* () {
        const [server, ...uriParts] = mention.split(":")
        const uri = uriParts.join(":")
        if (!server || !uri) return
        const resource = resources.find((item) => item.server === server && item.uri === uri)
        if (!resource) return
        const result = yield* service.read(server, uri).pipe(Effect.timeout(ATTACHMENT_TIMEOUT))
        if (!result?.contents.length)
          return FileAttachment.make({
            uri: dataURL(
              "application/x-mcp-resource",
              `<mcp-resource server="${server}" uri="${uri}">(No content)</mcp-resource>`,
            ),
            mime: "application/x-mcp-resource",
            origin: "mcp-resource",
            name: resource.name,
            description: resource.description,
          })
        const blocks = result.contents.flatMap((item) =>
          "text" in item
            ? [
                "Full contents of resource:",
                item.text,
                "Do NOT read this resource again unless you think it may have changed, since you already have the full contents.",
              ]
            : [`[Binary content: ${item.mimeType ?? "application/octet-stream"}]`],
        )
        return FileAttachment.make({
          uri: dataURL(
            "application/x-mcp-resource",
            blocks.length > 0
              ? blocks.join("\n")
              : `<mcp-resource server="${server}" uri="${uri}">(No displayable content)</mcp-resource>`,
          ),
          mime: "application/x-mcp-resource",
          origin: "mcp-resource",
          name: resource.name,
          description: resource.description,
          blocks,
        })
      }).pipe(Effect.catch(() => Effect.void)),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((files) => files.filter((file): file is FileAttachment => file !== undefined)))
})

export function extractAtMentionedFiles(content: string): string[] {
  const quotedAtMentionRegex = /(^|\s)@"([^"]+)"/g
  // Preserve Unicode path endings while excluding surrounding sentence punctuation.
  const regularAtMentionRegex = /(^|\s)@([^\s]*[\p{L}\p{N}\p{M}_])/gu
  const quotedMatches: string[] = []
  const regularMatches: string[] = []
  let match
  while ((match = quotedAtMentionRegex.exec(content)) !== null) {
    if (match[2] && !match[2].endsWith(" (agent)")) quotedMatches.push(match[2])
  }
  const regularMatchArray = content.match(regularAtMentionRegex) || []
  regularMatchArray.forEach((match) => {
    const filename = match.slice(match.indexOf("@") + 1)
    if (!filename.startsWith('"')) regularMatches.push(filename)
  })
  return [...new Set([...quotedMatches, ...regularMatches])]
}

export function extractAgentMentions(content: string): string[] {
  const results: string[] = []
  const quotedAgentRegex = /(^|\s)@"([\w:.@-]+) \(agent\)"/g
  let match
  while ((match = quotedAgentRegex.exec(content)) !== null) {
    if (match[2]) results.push(match[2])
  }
  const unquotedAgentRegex = /(^|\s)@(agent-[\w:.@-]+)/g
  const unquotedMatches = content.match(unquotedAgentRegex) || []
  for (const item of unquotedMatches) results.push(item.slice(item.indexOf("@") + 1))
  return [...new Set(results)]
}

export function extractMcpResourceMentions(content: string): string[] {
  const atMentionRegex = /(^|\s)@([^\s]+:[^\s]*[\p{L}\p{N}\p{M}_])/gu
  const matches = content.match(atMentionRegex) || []
  return [...new Set(matches.map((match) => match.slice(match.indexOf("@") + 1)))]
}

export function parseAtMentionedFileLines(mention: string) {
  const match = mention.match(/^([^#]+)(?:#L(\d+)(?:-(\d+))?)?(?:#[^#]*)?$/)
  if (!match) return { filename: mention }
  const lineStart = match[2] ? Number.parseInt(match[2], 10) : undefined
  const lineEnd = match[3] ? Number.parseInt(match[3], 10) : lineStart
  return { filename: match[1] ?? mention, lineStart, lineEnd }
}

export function resolveAtMentionPath(input: string, directory: string, references: ReadonlyArray<Reference.Info>) {
  const normalized = input.replaceAll("\\", "/")
  const [name, ...rest] = normalized.split("/")
  const reference = references.find((item) => item.name === name)
  if (!reference) return expandPath(input, directory)
  const target = path.resolve(reference.path, rest.join("/"))
  if (!FSUtil.contains(reference.path, target)) return
  return target
}

function expandPath(input: string, directory: string) {
  const value = input.trim()
  if (!value) return path.resolve(directory).normalize("NFC")
  if (value === "~") return os.homedir().normalize("NFC")
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2)).normalize("NFC")
  return path.resolve(directory, FSUtil.windowsPath(value)).normalize("NFC")
}

const decodeText = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: (cause) => new FSUtil.FileSystemError({ method: "decode prompt attachment", cause }),
  })

const selectLines = (content: string, lineStart?: number, lineEnd?: number) => {
  const startLine = lineStart ?? 1
  if (startLine < 1 || (lineEnd !== undefined && lineEnd < startLine)) return
  if (lineStart === undefined) return { content, startLine }
  const lines = content.split(/\r?\n/)
  if (startLine > lines.length) return
  return { content: lines.slice(startLine - 1, lineEnd).join("\n"), startLine }
}

const addLineNumbers = (content: string, startLine: number) =>
  content
    .split(/\r?\n/)
    .map((line, index) => `${index + startLine}\t${line}`)
    .join("\n")

const dataURL = (mime: string, content: string | Uint8Array) =>
  `data:${mime};base64,${Buffer.from(content).toString("base64")}`
