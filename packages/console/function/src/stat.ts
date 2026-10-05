import { and, Database, inArray } from "@opencode-ai/console-core/drizzle/index.js"
import { ModelTpsRateLimitTable } from "@opencode-ai/console-core/schema/ip.sql.js"
import { z } from "zod"

type Result = Record<string, { interval: number; qualify: number; unqualify: number }[]>
const input = z.object({ ids: z.array(z.string()) })

export default {
  async fetch(request: Request) {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })

    const body = input.safeParse(await request.json().catch(() => undefined))
    if (!body.success) return new Response("Invalid request body", { status: 400 })
    const ids = body.data.ids
    if (ids.length === 0) return Response.json({} satisfies Result)

    const toInterval = (date: Date) =>
      parseInt(
        date
          .toISOString()
          .replace(/[^0-9]/g, "")
          .substring(0, 12),
      )
    const now = Date.now()
    const intervals = Array.from({ length: 30 }, (_, i) => toInterval(new Date(now - i * 60 * 1000)))

    const rows = await Database.use((tx) =>
      tx
        .select()
        .from(ModelTpsRateLimitTable)
        .where(and(inArray(ModelTpsRateLimitTable.id, ids), inArray(ModelTpsRateLimitTable.interval, intervals))),
    )

    const rowsByKey = new Map(rows.map((row) => [`${row.id}:${row.interval}`, row]))
    const result: Result = Object.fromEntries(
      ids.map((id) => [
        id,
        intervals.map((interval) => {
          const row = rowsByKey.get(`${id}:${interval}`)
          return { interval, qualify: row?.qualify ?? 0, unqualify: row?.unqualify ?? 0 }
        }),
      ]),
    )
    return Response.json(result)
  },
}
