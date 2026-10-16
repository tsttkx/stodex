import { Effect } from "effect"
import { RequestCapacity } from "../../src/llm/request-capacity"

const manager = RequestCapacity.make(process.argv[2]!)
const input = {
  url: "https://relay.example/v1/responses",
  headers: { authorization: "Bearer test-secret" },
  policy: { max: Number(process.argv[3] ?? 1) },
}
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const permit = yield* manager.service.acquire(input)
      yield* Effect.addFinalizer(() => permit.finish({ type: "success" }))
      process.stdout.write("acquired\n")
      if (process.argv[4] === "hold") yield* Effect.never
      else yield* Effect.sleep(150)
    }),
  ),
)
manager.close()
