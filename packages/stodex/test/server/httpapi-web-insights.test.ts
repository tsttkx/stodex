import { afterEach, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Database } from "@stodex-ai/core/database/database"
import { SessionInputTable } from "@stodex-ai/core/session/sql"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { ModelV2 } from "@stodex-ai/core/model"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { Session } from "@/session/session"
import { InsightsReport } from "@/server/routes/instance/httpapi/groups/web-insights"
import { disposeAllInstances, provideInstanceEffect, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { TestLLMServer, reply } from "../lib/llm-server"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const app = AppNodeBuilder.build(
  LayerNode.group([InstanceStore.node, Session.node, Database.node, CrossSpawnSpawner.node]),
  [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })]],
)
const it = testEffect(Layer.mergeAll(app, httpApiLayer))
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live(
  "insights uses the target model, persists a session-owned report, and admits no main-session prompt",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      // Narrative sections run concurrently even when history is empty. Match
      // requests by their question so arrival order cannot hide a missing section.
      const sections = [
        {
          question: "identify project areas",
          marker: "insights-project-area",
          response: { areas: [{ name: "insights-project-area", session_count: 0, description: "No project history yet." }] },
        },
        {
          question: "describe the user's interaction style",
          marker: "insights-interaction-style",
          response: { narrative: "insights-interaction-style", key_pattern: "Not enough history for a pattern." },
        },
        {
          question: "identify what's working well",
          marker: "insights-working-well",
          response: {
            intro: "No completed workflow is available to evaluate.",
            impressive_workflows: [{ title: "insights-working-well", description: "Record a workflow before evaluating its outcome." }],
          },
        },
        {
          question: "identify friction points",
          marker: "insights-friction-points",
          response: {
            intro: "No observed friction is available.",
            categories: [{ category: "insights-friction-points", description: "Insufficient conversation evidence." }],
          },
        },
        {
          question: "suggest improvements",
          marker: "insights-improvements",
          response: { usage_patterns: [{ title: "insights-improvements", suggestion: "Start with a concrete task." }] },
        },
        {
          question: "identify future opportunities",
          marker: "insights-future-opportunities",
          response: {
            intro: "Evaluate opportunities after completing a task.",
            opportunities: [{ title: "insights-future-opportunities", whats_possible: "Build a repeatable task with a verifiable outcome." }],
          },
        },
        {
          question: "find a memorable moment",
          marker: "insights-memorable-moment",
          response: { headline: "insights-memorable-moment", detail: "There are no completed sessions yet." },
        },
        {
          question: 'writing an "At a Glance" summary',
          marker: "insights-at-a-glance",
          response: {
            whats_working: "insights-at-a-glance",
            whats_hindering: "There is no conversation history to analyze yet.",
            quick_wins: "Complete a concrete task before drawing conclusions.",
            ambitious_workflows: "Evaluate broader workflows after recording real sessions.",
          },
        },
      ]
      for (const section of sections) {
        yield* llm.pushMatch(
          (hit) => JSON.stringify(hit.body.messages).includes(section.question.replaceAll('"', '\\"')),
          reply().text(JSON.stringify(section.response)),
        )
      }
      const directory = yield* tmpdirScoped({ git: true })
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "stodex.json"),
          JSON.stringify({
            formatter: false,
            lsp: false,
            autoMemoryEnabled: false,
            providers: {
              test: {
                name: "Test",
                api: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: llm.url, settings: {} },
                request: { body: { apiKey: "test-key" } },
                models: {
                  "test-model": {
                    api: { id: "test-model" },
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    limit: { context: 100_000, output: 10_000 },
                  },
                },
              },
            },
          }),
        ),
      )
      const target = yield* Session.use
        .create({
          title: "Insights target",
          agent: "general",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("test-model") },
        })
        .pipe(provideInstanceEffect(directory))
      const other = yield* Session.use.create({ title: "Other session" }).pipe(provideInstanceEffect(directory))
      const response = yield* requestInDirectory(`/session/${target.id}/insights`, directory, { method: "POST" })
      expect(response.status).toBe(200)
      const result = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(InsightsReport)))
      expect(result.sessionID).toBe(target.id)
      expect(result.html).toContain("Stodex")
      expect(yield* llm.calls).toBe(8)
      for (const section of sections) expect(result.html).toContain(section.marker)
      expect(yield* llm.pending).toBe(0)
      expect((yield* llm.inputs).every((body) => body.model === "test-model")).toBe(true)
      const read = yield* requestInDirectory(`/session/${target.id}/insights/${result.id}`, directory)
      expect(read.status).toBe(200)
      expect(yield* read.json).toEqual(result)
      const encodedRead = yield* requestInDirectory(`/session/${target.id}/insights/${result.id}`, encodeURIComponent(directory))
      expect(encodedRead.status).toBe(200)
      expect(yield* encodedRead.json).toEqual(result)
      const wrongOwner = yield* requestInDirectory(`/session/${other.id}/insights/${result.id}`, directory)
      expect(wrongOwner.status).toBe(404)
      const otherDirectory = yield* tmpdirScoped({ git: true })
      for (const request of [
        { route: `/session/${target.id}/insights`, method: "POST" },
        { route: `/session/${target.id}/insights/${result.id}`, method: "GET" },
      ] as const) {
        const wrongDirectory = yield* requestInDirectory(request.route, otherDirectory, { method: request.method })
        expect(wrongDirectory.status).toBe(400)
        expect(yield* wrongDirectory.json).toMatchObject({
          message: "Session does not belong to the selected working directory",
        })
        const wrongQuery = yield* HttpClientRequest.make(request.method)(
          `${request.route}?${new URLSearchParams({ directory: otherDirectory })}`,
        ).pipe(
          HttpClientRequest.setHeader("x-stodex-directory", encodeURIComponent(directory)),
          HttpClient.execute,
        )
        expect(wrongQuery.status).toBe(400)
        expect(yield* wrongQuery.json).toMatchObject({
          message: "Session does not belong to the selected working directory",
        })
      }
      const selectedQuery = yield* HttpClientRequest.get(
        `/session/${target.id}/insights/${result.id}?${new URLSearchParams({ directory })}`,
      ).pipe(
        HttpClientRequest.setHeader("x-stodex-directory", encodeURIComponent(otherDirectory)),
        HttpClient.execute,
      )
      expect(selectedQuery.status).toBe(200)
      expect(yield* selectedQuery.json).toEqual(result)
      const invalid = yield* requestInDirectory(`/session/${target.id}/insights/not-a-report`, directory)
      expect(invalid.status).toBe(400)
      const missing = yield* requestInDirectory("/session/ses_missing_insights/insights", directory, { method: "POST" })
      expect(missing.status).toBe(404)
      expect(yield* llm.calls).toBe(8)
      const database = yield* Database.Service
      expect(yield* database.db.select().from(SessionInputTable).all().pipe(Effect.orDie)).toHaveLength(0)
    }).pipe(Effect.provide(TestLLMServer.layer)),
  { timeout: 60_000 },
)
