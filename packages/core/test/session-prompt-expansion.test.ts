import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import {
  extractAgentMentions,
  extractAtMentionedFiles,
  extractMcpResourceMentions,
  parseAtMentionedFileLines,
  resolve,
  resolveAtMentionPath,
  substituteArguments,
} from "@opencode-ai/core/session/prompt-expansion"
import { DateTime, Effect, Layer } from "effect"
import { HttpClient } from "effect/unstable/http"
import { Model } from "@opencode-ai/llm"
import { AgentV2 } from "@opencode-ai/core/agent"
import { CommandV2 } from "@opencode-ai/core/command"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Location } from "@opencode-ai/core/location"
import { LocationMutation } from "@opencode-ai/core/location-mutation"
import { MCPResource } from "@opencode-ai/core/mcp-resource"
import { Reference } from "@opencode-ai/core/reference"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { FileAttachment } from "@opencode-ai/core/session/prompt"
import { toLLMMessages } from "@opencode-ai/core/session/runner/to-llm-message"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const model = Model.make({ id: "model", provider: "provider", route })

describe("Claude prompt expansion", () => {
  test("extracts Claude quoted, regular, and line-range at mentions", () => {
    expect(extractAtMentionedFiles('Read @src/main.ts#L10-20 and @"docs/my file.md" then @src/main.ts#L10-20')).toEqual(
      ["docs/my file.md", "src/main.ts#L10-20"],
    )
    expect(parseAtMentionedFileLines("src/main.ts#L10-20")).toEqual({
      filename: "src/main.ts",
      lineStart: 10,
      lineEnd: 20,
    })
    expect(parseAtMentionedFileLines("README.md#heading")).toEqual({ filename: "README.md" })
  })

  test("extracts both Claude agent mention forms without treating quoted agents as files", () => {
    expect(extractAgentMentions('Use @agent-explore and @"code-reviewer (agent)"')).toEqual([
      "code-reviewer",
      "agent-explore",
    ])
    expect(extractAtMentionedFiles('@"code-reviewer (agent)"')).toEqual([])
  })

  test("preserves Unicode file mentions and existing sentence punctuation boundaries", () => {
    expect(extractAtMentionedFiles("Read @配置 @docs/指南 @café @cafe\u0301 @src/index.ts, @src/components?"))
      .toEqual(["配置", "docs/指南", "café", "cafe\u0301", "src/index.ts", "src/components"])
  })

  test("preserves Unicode MCP resource URI endings", () => {
    expect(extractMcpResourceMentions("Read @docs:文档 @docs:docs://指南 @docs:docs://cafe\u0301."))
      .toEqual(["docs:文档", "docs:docs://指南", "docs:docs://cafe\u0301"])
  })

  test("extracts Claude MCP resource mentions with URI colons intact", () => {
    expect(extractMcpResourceMentions("Read @docs:file:///guide.md and @api:https://example.test/v1")).toEqual([
      "docs:file:///guide.md",
      "api:https://example.test/v1",
    ])
  })

  test("substitutes Claude command arguments with shell-quote parsing", () => {
    expect(substituteArguments('Review $ARGUMENTS[0] with $1 and "$ARGUMENTS"', '"src/my file.ts" strict')).toBe(
      'Review src/my file.ts with strict and "\"src/my file.ts\" strict"',
    )
    expect(substituteArguments("Review this", "src/main.ts")).toBe("Review this\n\nARGUMENTS: src/main.ts")
    expect(substituteArguments("Keep $ARGUMENTS", undefined)).toBe("Keep $ARGUMENTS")
  })

  test("command arguments are inserted literally and never expanded a second time", () => {
    expect(substituteArguments("Review $ARGUMENTS", "$&")).toBe("Review $&")
    expect(substituteArguments("First=$ARGUMENTS[0], Second=$1", "'$1' second")).toBe("First=$1, Second=second")
    expect(substituteArguments("$ARGUMENTS", "$ARGUMENTS")).toBe("$ARGUMENTS")
  })

  test("resolves configured reference aliases without allowing path escape", () => {
    const referencePath = AbsolutePath.make(path.resolve("references/docs"))
    const docs = new Reference.Info({
      name: "docs",
      path: referencePath,
      source: Reference.LocalSource.make({ type: "local", path: referencePath }),
    })

    expect(resolveAtMentionPath("docs/api/README.md", path.resolve("project"), [docs])).toBe(
      path.join(referencePath, "api", "README.md"),
    )
    expect(resolveAtMentionPath("docs/../outside.md", path.resolve("project"), [docs])).toBeUndefined()
    expect(resolveAtMentionPath("src/main.ts", path.resolve("project"), [docs])).toBe(
      path.resolve("project/src/main.ts"),
    )
  })

  test("materializes real line ranges and caps real directories at 1000 entries", async () => {
    await using tmp = await tmpdir()
    const folder = `${tmp.path}/folder`
    await fs.mkdir(folder)
    await fs.writeFile(`${tmp.path}/sample.txt`, "alpha\nbeta\ngamma\ndelta")
    await fs.writeFile(`${tmp.path}/explicit.txt`, "explicit content")
    await fs.writeFile(`${tmp.path}/配置`, "Unicode attachment")
    await Promise.all(
      Array.from({ length: 1_001 }, (_, index) =>
        fs.writeFile(`${folder}/entry-${String(index).padStart(4, "0")}`, ""),
      ),
    )
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const mcp = Layer.succeed(
      MCPResource.Service,
      MCPResource.Service.of({
        list: () =>
          Effect.succeed([{ server: "docs", uri: "docs://指南", name: "Guide", description: "Project guide" }]),
        read: () => Effect.succeed({ contents: [{ uri: "docs://指南", text: "resource result" }] }),
      }),
    )
    const layer = LayerNode.compile(
      LayerNode.group([
        LayerNodePlatform.filesystem,
        LayerNodePlatform.httpClient,
        FSUtil.node,
        AgentV2.node,
        CommandV2.node,
        Location.node,
        LocationMutation.node,
        MCPResource.node,
        Reference.node,
      ]),
      [
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [MCPResource.node, mcp],
      ],
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const filesystem = yield* FSUtil.Service
        const http = yield* HttpClient.HttpClient
        const commands = yield* CommandV2.Service
        const agents = yield* AgentV2.Service
        yield* agents.transform((editor) =>
          editor.update(AgentV2.ID.make("explore"), (agent) => {
            agent.mode = "subagent"
            agent.hidden = false
          }),
        )
        yield* commands.transform((editor) =>
          editor.update("inspect", (command) => {
            command.template =
              "Inspect @sample.txt#L2-3 and @folder and @配置 and @docs:docs://指南 with @agent-explore $ARGUMENTS"
          }),
        )
        const prompt = yield* resolve(
          {
            text: "/inspect carefully",
            additionalDirectories: [tmp.path],
            additionalDirectoryInstructions: true,
            files: [{ uri: pathToFileURL(`${tmp.path}/explicit.txt`).href, description: "Explicit context" }],
          },
          {
            filesystem,
            http,
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
        )
        const denied = yield* resolve(
          { text: "Use @agent-explore" },
          {
            filesystem,
            http,
            permissions: [{ action: "task", resource: "explore", effect: "deny" }],
          },
        )
        return { prompt, denied }
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
    const prompt = result.prompt
    expect(prompt.additionalDirectories).toEqual([tmp.path])
    expect(prompt.additionalDirectoryInstructions).toBe(true)
    const contents = prompt.files?.map((file) =>
      Buffer.from(file.uri.slice(file.uri.indexOf(",") + 1), "base64").toString("utf8"),
    )

    expect(contents?.[0]).toBe("1\texplicit content")
    expect(prompt.text).toBe(
      "Inspect @sample.txt#L2-3 and @folder and @配置 and @docs:docs://指南 with @agent-explore carefully",
    )
    expect(prompt.agents).toEqual([{ name: "explore" }])
    expect(result.denied.agents).toBeUndefined()
    expect(prompt.files?.[0]?.description).toBe("Explicit context")
    expect(contents?.[1]).toBe("2\tbeta\n3\tgamma")
    expect(contents?.[2]?.split("\n")).toHaveLength(1_001)
    expect(contents?.[2]?.split("\n").at(-1)).toBe("\u2026 and 1 more entries")
    expect(contents?.[3]).toBe("1\tUnicode attachment")
    expect(contents?.[4]).toBe(
      "Full contents of resource:\nresource result\nDo NOT read this resource again unless you think it may have changed, since you already have the full contents.",
    )
  })

  test("replays materialized files, directories, and agents as Claude model-visible context", () => {
    const message = SessionMessage.User.make({
      id: SessionMessage.ID.make("msg_prompt_expansion"),
      type: "user",
      text: "Inspect @src/main.ts and @src",
      files: [
        FileAttachment.make({
          uri: `data:text/plain;base64,${Buffer.from("10\tconst value = 1").toString("base64")}`,
          mime: "text/plain",
          origin: "at-mention",
          name: "/project/src/main.ts",
        }),
        FileAttachment.make({
          uri: `data:application/x-directory;base64,${Buffer.from("main.ts\nutil.ts").toString("base64")}`,
          mime: "application/x-directory",
          origin: "at-mention",
          name: "/project/src",
        }),
        FileAttachment.make({
          uri: `data:application/x-mcp-resource;base64,${Buffer.from("Full contents of resource:\nAPI guide").toString("base64")}`,
          mime: "application/x-mcp-resource",
          origin: "mcp-resource",
          name: "API guide",
          blocks: ["Full contents of resource:", "API guide"],
        }),
      ],
      agents: [{ name: "explore" }],
      time: { created: DateTime.makeUnsafe(0) },
    })

    const messages = toLLMMessages([message], model)

    expect(messages).toHaveLength(7)
    expect(messages[0]?.content).toEqual([{ type: "text", text: message.text }])
    expect(messages.map((item) => item.role)).toEqual(["user", "user", "user", "user", "user", "user", "user"])
    expect(messages.slice(1).map((item) => item.content)).toEqual([
      [
        {
          type: "text",
          text: '<system-reminder>\nCalled the Read tool with the following input: {"file_path":"/project/src/main.ts"}\n</system-reminder>',
        },
      ],
      [
        {
          type: "text",
          text: "<system-reminder>\nResult of calling the Read tool:\n10\tconst value = 1\n</system-reminder>",
        },
      ],
      [
        {
          type: "text",
          text: '<system-reminder>\nCalled the Bash tool with the following input: {"command":"ls /project/src","description":"Lists files in /project/src"}\n</system-reminder>',
        },
      ],
      [
        {
          type: "text",
          text: "<system-reminder>\nResult of calling the Bash tool:\nmain.ts\nutil.ts\n</system-reminder>",
        },
      ],
      [
        { type: "text", text: "<system-reminder>\nFull contents of resource:\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\nAPI guide\n</system-reminder>" },
      ],
      [
        {
          type: "text",
          text: '<system-reminder>\nThe user has expressed a desire to invoke the agent "explore". Please invoke the agent appropriately, passing in the required context to it. \n</system-reminder>',
        },
      ],
    ])
    expect(message.time.created).toEqual(DateTime.makeUnsafe(0))
  })

  test("replays inline text and directory attachments without an origin as Claude tool context", () => {
    const message = SessionMessage.User.make({
      id: SessionMessage.ID.make("msg_inline_attachments"),
      type: "user",
      text: "Inspect the attached inputs",
      files: [
        FileAttachment.make({
          uri: `data:text/plain;base64,${Buffer.from("1\tinline text").toString("base64")}`,
          mime: "text/plain",
          name: "client-only.txt",
        }),
        FileAttachment.make({
          uri: `data:application/x-directory;base64,${Buffer.from("one.ts\ntwo.ts").toString("base64")}`,
          mime: "application/x-directory",
          name: "client-directory",
        }),
      ],
      time: { created: DateTime.makeUnsafe(0) },
    })

    const messages = toLLMMessages([message], model)

    expect(messages[0]?.content).toEqual([{ type: "text", text: message.text }])
    expect(JSON.stringify(messages)).not.toContain('"type":"media"')
    expect(messages.map((item) => item.content)).toEqual([
      [{ type: "text", text: message.text }],
      [
        {
          type: "text",
          text: '<system-reminder>\nCalled the Read tool with the following input: {"file_path":"client-only.txt"}\n</system-reminder>',
        },
      ],
      [
        {
          type: "text",
          text: "<system-reminder>\nResult of calling the Read tool:\n1\tinline text\n</system-reminder>",
        },
      ],
      [
        {
          type: "text",
          text: '<system-reminder>\nCalled the Bash tool with the following input: {"command":"ls client-directory","description":"Lists files in client-directory"}\n</system-reminder>',
        },
      ],
      [
        {
          type: "text",
          text: "<system-reminder>\nResult of calling the Bash tool:\none.ts\ntwo.ts\n</system-reminder>",
        },
      ],
    ])
  })

  test("replays at-mentioned images through Read without duplicating them in the user prompt", () => {
    const explicit = FileAttachment.make({
      uri: "data:image/png;base64,ZXhwbGljaXQ=",
      mime: "image/png",
      name: "explicit.png",
    })
    const mentioned = FileAttachment.make({
      uri: "data:image/png;base64,bWVudGlvbmVk",
      mime: "image/png",
      origin: "at-mention",
      name: "/project/mentioned.png",
    })
    const messages = toLLMMessages(
      [
        SessionMessage.User.make({
          id: SessionMessage.ID.make("msg_prompt_image"),
          type: "user",
          text: "Inspect @mentioned.png",
          files: [explicit, mentioned],
          time: { created: DateTime.makeUnsafe(0) },
        }),
      ],
      model,
    )

    expect(messages.map((item) => item.role)).toEqual(["user", "user", "user"])
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Inspect @mentioned.png" },
      { type: "media", mediaType: "image/png", data: explicit.uri, filename: "explicit.png" },
    ])
    expect(messages[1]?.content).toEqual([
      {
        type: "text",
        text: '<system-reminder>\nCalled the Read tool with the following input: {"file_path":"/project/mentioned.png"}\n</system-reminder>',
      },
    ])
    expect(messages[2]?.content).toEqual([
      {
        type: "media",
        mediaType: "image/png",
        data: mentioned.uri,
        filename: "/project/mentioned.png",
      },
    ])
  })

  test("inlines small PDFs and emits Claude references for large at-mentioned PDFs", async () => {
    await using tmp = await tmpdir()
    const small = Buffer.from("%PDF-1.4\nsmall")
    const large = Buffer.alloc(11 * 100 * 1024)
    large.write("%PDF-1.4")
    await fs.writeFile(`${tmp.path}/small.pdf`, small)
    await fs.writeFile(`${tmp.path}/large.pdf`, large)
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const layer = LayerNode.compile(
      LayerNode.group([
        LayerNodePlatform.filesystem,
        LayerNodePlatform.httpClient,
        FSUtil.node,
        AgentV2.node,
        CommandV2.node,
        Location.node,
        LocationMutation.node,
        MCPResource.node,
        Reference.node,
      ]),
      [
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [
          MCPResource.node,
          Layer.succeed(
            MCPResource.Service,
            MCPResource.Service.of({ list: () => Effect.succeed([]), read: () => Effect.succeed(undefined) }),
          ),
        ],
      ],
    )
    const prompt = await Effect.runPromise(
      Effect.gen(function* () {
        const filesystem = yield* FSUtil.Service
        const http = yield* HttpClient.HttpClient
        return yield* resolve(
          { text: "Inspect @small.pdf and @large.pdf" },
          { filesystem, http, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        )
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )

    expect(prompt.files).toHaveLength(2)
    expect(prompt.files?.[0]).toMatchObject({
      mime: "application/pdf",
      origin: "at-mention",
      name: path.join(tmp.path, "small.pdf"),
      fileSize: small.length,
    })
    expect(prompt.files?.[0]?.uri).toBe(`data:application/pdf;base64,${small.toString("base64")}`)
    expect(prompt.files?.[1]).toMatchObject({
      mime: "application/x-pdf-reference",
      origin: "at-mention",
      name: path.join(tmp.path, "large.pdf"),
      pageCount: 11,
      fileSize: large.length,
    })
    expect(prompt.files?.[1]?.uri).toBe(pathToFileURL(path.join(tmp.path, "large.pdf")).href)

    const messages = toLLMMessages(
      [
        SessionMessage.User.make({
          id: SessionMessage.ID.make("msg_prompt_pdf"),
          type: "user",
          ...prompt,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      ],
      model,
    )
    expect(messages.map((item) => item.role)).toEqual(["user", "user", "user", "user", "user"])
    expect(messages[3]?.content).toEqual([
      {
        type: "media",
        mediaType: "application/pdf",
        data: prompt.files![0]!.uri,
        filename: path.join(tmp.path, "small.pdf"),
      },
    ])
    expect(messages[4]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining(
        `PDF file: ${path.join(tmp.path, "large.pdf")} (11 pages, 1.1MB). This PDF is too large to read all at once.`,
      ),
    })
  })

  test.skipIf(!Bun.which("pdfinfo"))("reads PDF page counts while draining metadata larger than the pipe buffer", async () => {
    await using tmp = await tmpdir()
    const chunks = ["%PDF-1.4\n"]
    const offsets = [0]
    for (const object of [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
      `<< /Title (${"metadata".repeat(256 * 1024)}) >>`,
    ]) {
      offsets.push(Buffer.byteLength(chunks.join("")))
      chunks.push(`${offsets.length - 1} 0 obj\n${object}\nendobj\n`)
    }
    const xref = Buffer.byteLength(chunks.join(""))
    chunks.push(`xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 5 /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
    await Bun.write(path.join(tmp.path, "metadata.pdf"), chunks.join(""))
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const layer = LayerNode.compile(LayerNode.group([
      LayerNodePlatform.filesystem, LayerNodePlatform.httpClient, FSUtil.node, AgentV2.node,
      CommandV2.node, Location.node, LocationMutation.node, MCPResource.node, Reference.node,
    ]), [
      [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
      [MCPResource.node, Layer.succeed(MCPResource.Service, MCPResource.Service.of({
        list: () => Effect.succeed([]), read: () => Effect.succeed(undefined),
      }))],
    ])
    const prompt = await Effect.runPromise(Effect.gen(function* () {
      const filesystem = yield* FSUtil.Service
      const http = yield* HttpClient.HttpClient
      return yield* resolve({ text: "Inspect @metadata.pdf" }, {
        filesystem, http, permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
    }).pipe(Effect.scoped, Effect.provide(layer)))
    expect(prompt.files).toHaveLength(1)
    expect(prompt.files?.[0]?.mime).toBe("application/pdf")
    expect(prompt.files?.[0]?.uri).toStartWith("data:application/pdf;base64,")
  }, 30_000)

  test("materializes remote attachments before provider lowering", async () => {
    await using tmp = await tmpdir()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/note.txt": () => new Response("remote text", { headers: { "content-type": "text/plain; charset=utf-8" } }),
        "/image.png": () => new Response(Buffer.from("remote image"), { headers: { "content-type": "image/png" } }),
      },
    })
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    const layer = LayerNode.compile(
      LayerNode.group([
        LayerNodePlatform.filesystem,
        LayerNodePlatform.httpClient,
        FSUtil.node,
        AgentV2.node,
        CommandV2.node,
        Location.node,
        LocationMutation.node,
        MCPResource.node,
        Reference.node,
      ]),
      [
        [Location.node, Layer.succeed(Location.Service, Location.Service.of(location(ref)))],
        [
          MCPResource.node,
          Layer.succeed(
            MCPResource.Service,
            MCPResource.Service.of({ list: () => Effect.succeed([]), read: () => Effect.succeed(undefined) }),
          ),
        ],
      ],
    )
    const prompt = await Effect.runPromise(
      Effect.gen(function* () {
        const filesystem = yield* FSUtil.Service
        const http = yield* HttpClient.HttpClient
        return yield* resolve(
          {
            text: "Inspect the remote attachments",
            files: [
              { uri: `${server.url}note.txt`, name: "note.txt" },
              { uri: `${server.url}image.png`, name: "image.png" },
            ],
          },
          { filesystem, http, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        )
      }).pipe(Effect.scoped, Effect.provide(layer)),
    ).finally(() => server.stop(true))

    expect(prompt.files).toMatchObject([
      { mime: "text/plain", origin: "file", name: "note.txt" },
      { mime: "image/png", name: "image.png" },
    ])
    expect(
      Buffer.from(prompt.files?.[0]?.uri.slice(prompt.files[0].uri.indexOf(",") + 1) ?? "", "base64").toString(),
    ).toBe("1\tremote text")
    expect(prompt.files?.[1]?.uri).toBe(`data:image/png;base64,${Buffer.from("remote image").toString("base64")}`)

    const messages = toLLMMessages(
      [
        SessionMessage.User.make({
          id: SessionMessage.ID.make("msg_prompt_remote"),
          type: "user",
          ...prompt,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      ],
      model,
    )
    expect(messages[0]?.content).toContainEqual({
      type: "media",
      mediaType: "image/png",
      data: prompt.files![1]!.uri,
      filename: "image.png",
    })
    expect(messages[1]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining('Called the Read tool with the following input: {"file_path":"note.txt"}'),
    })
  })
})
