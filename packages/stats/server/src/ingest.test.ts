import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test"
import { FirehoseClient, type PutRecordBatchCommand, type PutRecordBatchCommandOutput } from "@aws-sdk/client-firehose"
import { Effect } from "effect"

let ingest: typeof import("./ingest")
const batches: Uint8Array[][] = []
let send: ReturnType<typeof spyOn>

beforeAll(async () => {
  mock.module("sst/resource", () => ({ Resource: { LakeIngestConfig: { streamName: "fixture" } } }))
  ingest = await import("./ingest")
})

afterEach(() => {
  send?.mockRestore()
  batches.length = 0
})

function intercept(response?: (records: Uint8Array[], index: number) => PutRecordBatchCommandOutput) {
  send = spyOn(FirehoseClient.prototype, "send").mockImplementation(async (command: PutRecordBatchCommand) => {
    const records = command.input.Records!.map((record) => record.Data!)
    batches.push(records)
    if (response) return response(records, batches.length - 1)
    return { $metadata: {}, FailedPutCount: 0, RequestResponses: records.map(() => ({ RecordId: "fixture" })) }
  })
}

function write(events: unknown[]) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* ingest.Ingest
      return yield* service.write(events)
    }).pipe(Effect.provide(ingest.Ingest.layer)),
  )
}

test("ingest respects both Firehose byte and record-count batch limits", async () => {
  intercept()
  const result = await write(
    Array.from({ length: 501 }, (_, index) => ({
      _datalake_key: "fixture.events",
      index,
      text: "界".repeat(10_000),
    })),
  )
  expect(result).toEqual({ records: 501 })
  expect(batches.flat()).toHaveLength(501)
  expect(batches.every((batch) => batch.length <= 500)).toBe(true)
  expect(batches.every((batch) => batch.reduce((size, record) => size + record.byteLength, 0) <= 4 * 1024 * 1024)).toBe(
    true,
  )
  expect(batches.flat().map((record) => JSON.parse(new TextDecoder().decode(record)).index)).toEqual(
    Array.from({ length: 501 }, (_, index) => index),
  )
})

test("ingest rejects an oversized record before sending any preceding records", async () => {
  intercept()
  const events = Array.from({ length: 500 }, (_, index) => ({ _datalake_key: "fixture.events", index }))
  await expect(
    write([...events, { _datalake_key: "fixture.events", text: "x".repeat(1000 * 1024) }]),
  ).rejects.toMatchObject({ _tag: "IngestError", failed: 1 })
  expect(batches).toHaveLength(0)
})

test("ingest keeps the 500-record boundary and retries only rejected records", async () => {
  intercept((records, index) => ({
    $metadata: {},
    FailedPutCount: index === 0 ? 1 : 0,
    RequestResponses: records.map((_, record) =>
      index === 0 && record === 1 ? { ErrorCode: "InternalFailure" } : { RecordId: "fixture" },
    ),
  }))
  expect(await write(Array.from({ length: 501 }, (_, index) => ({ _datalake_key: "fixture.events", index })))).toEqual({
    records: 501,
  })
  expect(batches.map((batch) => batch.length)).toEqual([500, 1, 1])
  expect(batches[1]![0]).toBe(batches[0]![1])
})

test("ingest accepts the exact record byte limit and rejects one extra byte", async () => {
  intercept()
  await write([{ _datalake_key: "fixture.events", text: "" }])
  const overhead = batches[0]![0]!.byteLength
  batches.length = 0
  await write([{ _datalake_key: "fixture.events", text: "x".repeat(1000 * 1024 - overhead) }])
  expect(batches[0]![0]!.byteLength).toBe(1000 * 1024)
  batches.length = 0
  await expect(
    write([{ _datalake_key: "fixture.events", text: "x".repeat(1000 * 1024 - overhead + 1) }]),
  ).rejects.toMatchObject({ _tag: "IngestError", failed: 1 })
  expect(batches).toHaveLength(0)
})

test("ingest reports serialization and routing errors before dispatch", async () => {
  intercept()
  await expect(write([{ _datalake_key: "fixture.events", value: 1n }])).rejects.toMatchObject({
    _tag: "IngestError",
    failed: 1,
  })
  await expect(write([{ _datalake_key: "unsupported" }])).rejects.toMatchObject({ _tag: "IngestError", failed: 1 })
  expect(await write([null, false, []])).toEqual({ records: 0 })
  expect(batches).toHaveLength(0)
})

test("ingest returns a typed error after the finite retry budget", async () => {
  intercept((records) => ({
    $metadata: {},
    FailedPutCount: records.length,
    RequestResponses: records.map(() => ({ ErrorCode: "InternalFailure" })),
  }))
  await expect(write([{ _datalake_key: "fixture.events" }])).rejects.toMatchObject({ _tag: "IngestError", failed: 1 })
  expect(batches).toHaveLength(3)
})
