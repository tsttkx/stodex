import { expect, test } from "bun:test"
import { cortexFetch } from "@opencode-ai/core/plugin/provider/snowflake-cortex"

test("Cortex SSE conversion preserves every byte boundary and trailing data", async () => {
  const source =
    'data: {"choices":[{"delta":{"role":"","content":"中文🙂"}}]}\n\n' +
    'data: {"choices":[{"delta":{"role" : "","content":"done"}}]}'
  const bytes = new TextEncoder().encode(source)
  const expected = source.replaceAll('"role":""', '"role":"assistant"').replaceAll('"role" : ""', '"role":"assistant"')
  for (let split = 1; split < bytes.length; split++) {
    const response = await cortexFetch(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, split))
              controller.enqueue(bytes.slice(split))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    )("https://test.invalid")
    expect(await response.text()).toBe(expected)
  }
})

test("Cortex SSE conversion propagates cancellation to the upstream reader", async () => {
  const cancelled = Promise.withResolvers<unknown>()
  const response = await cortexFetch(
    async () =>
      new Response(
        new ReadableStream({
          cancel: cancelled.resolve,
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  )("https://test.invalid")
  await response.body!.cancel("finished")
  expect(await cancelled.promise).toBe("finished")
})

test("Cortex SSE conversion propagates upstream failure", async () => {
  const response = await cortexFetch(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("upstream failed"))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  )("https://test.invalid")
  await expect(response.text()).rejects.toThrow("upstream failed")
})
