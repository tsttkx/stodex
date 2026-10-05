export async function transformSnowflakeResponse(response: Response) {
  if (!response.ok && response.status === 400) {
    try {
      const errorData = await response.clone().json()
      const errorMessage =
        errorData && typeof errorData === "object"
          ? String(("message" in errorData && errorData.message) || ("error" in errorData && errorData.error) || "")
          : ""
      if (errorMessage.toLowerCase().includes("conversation complete")) {
        return new Response(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "", role: "assistant" } }],
          }),
          { status: 200, headers: new Headers({ "content-type": "application/json" }) },
        )
      }
    } catch {}
  }

  if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    const encoder = new TextEncoder()
    let pending = ""
    const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
      new TransformStream<string, Uint8Array>({
        transform(text, controller) {
          pending += text
          const end = pending.lastIndexOf("\n") + 1
          if (!end) return
          controller.enqueue(encoder.encode(pending.slice(0, end).replace(/"role"\s*:\s*""/g, '"role":"assistant"')))
          pending = pending.slice(end)
        },
        flush(controller) {
          if (pending) {
            controller.enqueue(encoder.encode(pending.replace(/"role"\s*:\s*""/g, '"role":"assistant"')))
          }
        },
      }),
    )
    return new Response(stream, { headers: response.headers, status: response.status })
  }

  return response
}
