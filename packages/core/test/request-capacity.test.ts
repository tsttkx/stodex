import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { spawn } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber } from "effect"
import { LLMError, LLMEvent, ProviderInternalReason, RateLimitReason } from "@stodex-ai/llm"
import type { RequestAdmission } from "@stodex-ai/llm/route"
import { RequestCapacity } from "../src/llm/request-capacity"

const roots: string[] = []
const managers: ReturnType<typeof RequestCapacity.make>[] = []
afterEach(() => {
  managers.splice(0).forEach((manager) => manager.close())
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }))
})
function setup(options?: Parameters<typeof RequestCapacity.make>[1]) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "stodex-capacity-"))
  roots.push(directory)
  const filename = path.join(directory, "capacity.sqlite")
  const manager = RequestCapacity.make(filename, options)
  managers.push(manager)
  return { manager, filename }
}
const target = (max?: number, credential = "test-secret") => ({
  url: "https://relay.example/v1/responses",
  headers: { authorization: `Bearer ${credential}` },
  policy: max ? { max } : undefined,
})
const concurrency = LLMEvent.providerError({
  message: "gateway_concurrency_limit: Concurrency limit exceeded for user",
  retryable: true,
})
function run<A, E, R>(
  manager: ReturnType<typeof RequestCapacity.make>,
  input: Parameters<RequestAdmission.Interface["acquire"]>[0],
  work: Effect.Effect<A, E, R>,
  outcome: RequestAdmission.Outcome = { type: "success" },
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const permit = yield* manager.service.acquire(input)
      yield* Effect.addFinalizer(() => permit.finish(outcome))
      return yield* work
    }),
  )
}
function waitFor(predicate: () => boolean): Effect.Effect<void> {
  return Effect.gen(function* () {
    while (!predicate()) yield* Effect.sleep(5)
  }).pipe(Effect.timeout("3 seconds"), Effect.orDie)
}

test("resolved key identity crosses models, API formats and aliases; keys and services remain independent", () => {
  expect(RequestCapacity.key(target())).toBe(
    RequestCapacity.key({ url: "wss://RELAY.example/v1/chat/completions/", headers: { "X-API-Key": "test-secret" } }),
  )
  expect(RequestCapacity.key(target())).not.toBe(RequestCapacity.key(target(undefined, "another")))
  expect(RequestCapacity.key(target())).not.toBe(
    RequestCapacity.key({ ...target(), url: "https://other.example/v1/responses" }),
  )
  expect(RequestCapacity.key(target())).not.toBe(
    RequestCapacity.key({ ...target(), url: "https://relay.example/tenant/v1/responses" }),
  )
  expect(RequestCapacity.key({ ...target(), policy: { group: "account" } })).toBe(
    RequestCapacity.key({ ...target(undefined, "another"), policy: { group: "account" } }),
  )
})

test("explicit capacity 1 serializes same-key jobs; explicit high capacity and distinct keys overlap", async () => {
  for (const max of [1, 4]) {
    const { manager } = setup()
    const state = { active: 0, peak: 0 }
    await Effect.runPromise(
      Effect.all(
        Array.from({ length: 12 }, () =>
          run(
            manager,
            target(max),
            Effect.gen(function* () {
              state.peak = Math.max(state.peak, ++state.active)
              yield* Effect.sleep(15)
              state.active--
            }),
          ),
        ),
        { concurrency: "unbounded" },
      ),
    )
    expect(state.peak).toBe(max)
    expect(manager.snapshot(target(max)).tickets).toHaveLength(0)
  }
  const { manager } = setup()
  const state = { active: 0, peak: 0 }
  await Effect.runPromise(
    Effect.all(
      ["a", "b"].map((credential) =>
        run(
          manager,
          target(1, credential),
          Effect.gen(function* () {
            state.peak = Math.max(state.peak, ++state.active)
            yield* Effect.sleep(30)
            state.active--
          }),
        ),
      ),
      { concurrency: "unbounded" },
    ),
  )
  expect(state.peak).toBe(2)
})

test("automatic growth requires real queue pressure and successful overlapping requests", async () => {
  const { manager } = setup()
  for (let i = 0; i < 8; i++) await Effect.runPromise(run(manager, target(), Effect.void))
  expect(manager.snapshot(target()).effective).toBe(1)
  const state = { active: 0, peak: 0 }
  await Effect.runPromise(
    Effect.all(
      Array.from({ length: 40 }, () =>
        run(
          manager,
          target(),
          Effect.gen(function* () {
            state.peak = Math.max(state.peak, ++state.active)
            yield* Effect.sleep(15)
            state.active--
          }),
        ),
      ),
      { concurrency: "unbounded" },
    ),
  )
  expect(state.peak).toBeGreaterThan(1)
  expect(manager.snapshot(target()).verified).toBeGreaterThan(1)
})

test("foreground dependencies precede maintenance even after a long wait", async () => {
  for (const aged of [false, true]) {
    const clock = { value: Date.now() }
    const { manager } = setup({ now: () => clock.value })
    const order: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const holder = yield* run(manager, target(1), Deferred.await(release)).pipe(Effect.forkChild)
        yield* waitFor(() => manager.snapshot(target(1)).tickets.some((ticket) => ticket.status === 1))
        const memory = yield* run(
          manager,
          { ...target(1), querySource: "session_memory" },
          Effect.sync(() => {
            order.push("memory")
          }),
        ).pipe(Effect.forkChild)
        yield* waitFor(() => manager.snapshot(target(1)).tickets.length === 2)
        if (aged) clock.value += 31_000
        const compact = yield* run(
          manager,
          { ...target(1), querySource: "compact" },
          Effect.sync(() => {
            order.push("compact")
          }),
        ).pipe(Effect.forkChild)
        yield* waitFor(() => manager.snapshot(target(1)).tickets.length === 3)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        yield* Fiber.join(memory)
        yield* Fiber.join(compact)
      }).pipe(Effect.scoped),
    )
    expect(order).toEqual(["compact", "memory"])
  }
})

test("only enough maintenance yields to serve foreground; spare slots and other keys remain usable", async () => {
  const { manager } = setup()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const permits = yield* Effect.forEach([0, 1, 2], () =>
          manager.service.acquire({ ...target(3), querySource: "session_memory" }),
        )
        const released: number[] = []
        const yielding = yield* Effect.forEach(permits, (permit, index) =>
          permit.preempt!.pipe(
            Effect.andThen(
              Effect.sync(() => {
                released.push(index)
              }),
            ),
            Effect.andThen(permit.finish({ type: "cancelled" })),
            Effect.forkChild,
          ),
        )
        yield* run(manager, target(1, "independent-key"), Effect.void)
        expect(released).toEqual([])
        const foreground = yield* run(manager, target(3), Effect.void).pipe(Effect.forkChild)
        yield* Fiber.join(foreground)
        expect(released).toEqual([2])
        yield* Effect.forEach(yielding, Fiber.interrupt)
        yield* Effect.forEach(permits, (permit) => permit.finish({ type: "success" }))
        expect(manager.snapshot(target(3)).tickets).toHaveLength(0)
      }),
    ),
  )
})

test("foreground overrides protect required summaries and spare capacity does not preempt maintenance", async () => {
  const { manager } = setup()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const summary = yield* manager.service.acquire({
          ...target(3),
          querySource: "session_memory",
          priority: "foreground",
        })
        expect(summary.preempt).toBeUndefined()
        const maintenance = yield* manager.service.acquire({ ...target(3), querySource: "session_memory" })
        const state = { yielded: false }
        const watcher = yield* maintenance.preempt!.pipe(
          Effect.andThen(
            Effect.sync(() => {
              state.yielded = true
            }),
          ),
          Effect.forkChild,
        )
        yield* run(manager, target(3), Effect.sleep(100))
        expect(state.yielded).toBe(false)
        yield* Fiber.interrupt(watcher)
        yield* maintenance.finish({ type: "success" })
        yield* summary.finish({ type: "success" })
      }),
    ),
  )
})

test("cancelling a queued request removes it without consuming a slot", async () => {
  const { manager } = setup()
  await Effect.runPromise(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const holder = yield* run(manager, target(1), Deferred.await(release)).pipe(Effect.forkChild)
      yield* waitFor(() => manager.snapshot(target(1)).tickets.length === 1)
      const queued = yield* run(manager, target(1), Effect.die("cancelled waiter ran")).pipe(Effect.forkChild)
      yield* waitFor(() => manager.snapshot(target(1)).tickets.length === 2)
      yield* Fiber.interrupt(queued)
      expect(manager.snapshot(target(1)).tickets).toHaveLength(1)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(holder)
      expect(manager.snapshot(target(1)).tickets).toHaveLength(0)
    }).pipe(Effect.scoped),
  )
})

test("one concurrent failure cohort reduces capacity once; rate and overload do not reduce it", async () => {
  const { manager } = setup()
  await Effect.runPromise(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const fibers = yield* Effect.forEach([0, 1, 2, 3], () =>
        run(manager, target(4), Deferred.await(release), { type: "error", error: concurrency }).pipe(Effect.forkChild),
      )
      yield* waitFor(() => manager.snapshot(target(4)).tickets.filter((ticket) => ticket.status === 1).length === 4)
      yield* Deferred.succeed(release, undefined)
      yield* Effect.forEach(fibers, Fiber.join)
    }).pipe(Effect.scoped),
  )
  expect(manager.snapshot(target(4)).effective).toBe(3)
  expect(manager.snapshot(target(4)).failures).toBe(1)
  expect(manager.snapshot(target(4)).probe_at).toBeGreaterThan(Date.now() + 55_000)
  expect(
    RequestCapacity.pressure({
      type: "error",
      error: new LLMError({
        module: "test",
        method: "test",
        reason: new ProviderInternalReason({ message: "server overloaded", status: 529 }),
      }),
    }).type,
  ).toBe("none")
  expect(
    RequestCapacity.pressure({
      type: "error",
      error: new LLMError({
        module: "test",
        method: "test",
        reason: new RateLimitReason({ message: "rate limit", retryAfterMs: 9000 }),
      }),
    }),
  ).toEqual({ type: "rate", delay: 9000 })
})

test("learning survives a new manager and expires conservatively; database contains no raw key", async () => {
  const clock = { value: Date.now() }
  const { manager, filename } = setup({ now: () => clock.value })
  await Effect.runPromise(run(manager, target(8), Effect.void))
  const second = RequestCapacity.make(filename, { now: () => clock.value })
  managers.push(second)
  expect(second.snapshot(target()).effective).toBe(8)
  clock.value += 25 * 60 * 60 * 1000
  await Effect.runPromise(run(second, target(), Effect.void))
  expect(second.snapshot(target()).effective).toBe(1)
  expect(readFileSync(filename).includes(Buffer.from("test-secret"))).toBe(false)
  expect(readFileSync(filename + "-wal").includes(Buffer.from("test-secret"))).toBe(false)
})

test("alternating automatic and explicit callers preserve learned concurrency reductions until expiry", async () => {
  const clock = { value: Date.now() }
  const { manager, filename } = setup({ now: () => clock.value })
  await Effect.runPromise(run(manager, target(4), Effect.void, { type: "error", error: concurrency }))
  const learned = manager.snapshot(target())
  expect(learned.effective).toBe(1)
  expect(learned.failures).toBe(1)
  clock.value += 2_001
  const second = RequestCapacity.make(filename, { now: () => clock.value })
  managers.push(second)
  for (const max of [undefined, 4, undefined, 64, 1, undefined, 128]) {
    await Effect.runPromise(run(second, target(max), Effect.void))
    expect(second.snapshot(target())).toMatchObject({
      effective: 1,
      verified: learned.verified,
      failures: learned.failures,
      epoch: learned.epoch,
      probe_at: learned.probe_at,
      cooldown: learned.cooldown,
    })
  }
  clock.value += 25 * 60 * 60 * 1000
  await Effect.runPromise(run(second, target(64), Effect.void))
  expect(second.snapshot(target())).toMatchObject({ effective: 64, failures: 0, probe_at: 0 })
})

test("explicit configuration still raises and lowers an unpressured pool including large capacities", async () => {
  const { manager } = setup()
  for (const max of [128, undefined, 2, undefined, 512, 1, 64]) {
    const previous = manager.snapshot(target())?.effective
    await Effect.runPromise(run(manager, target(max), Effect.void))
    expect(manager.snapshot(target())).toMatchObject({ effective: max ?? previous, failures: 0 })
  }
  expect(manager.snapshot(target()).tickets).toHaveLength(0)
})

test("a smaller explicit cap tightens a learned pool without allowing later callers to reset it", async () => {
  const clock = { value: Date.now() }
  const { manager } = setup({ now: () => clock.value })
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const permits = yield* Effect.forEach([0, 1, 2, 3], () => manager.service.acquire(target(4)))
        yield* permits[0]!.finish({ type: "error", error: concurrency })
        yield* Effect.forEach(permits.slice(1), (permit) => permit.finish({ type: "success" }))
      }),
    ),
  )
  expect(manager.snapshot(target()).effective).toBe(3)
  clock.value += 2_001
  for (const max of [2, undefined, 128]) {
    await Effect.runPromise(run(manager, target(max), Effect.void))
    expect(manager.snapshot(target())).toMatchObject({ effective: 2, failures: 1 })
  }
})

test("a late failure from a pre-probe request still rejects the higher allowance", async () => {
  const { manager } = setup()
  await Effect.runPromise(run(manager, target(4), Effect.void))
  await Effect.runPromise(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()
      const old = yield* run(manager, target(), Deferred.await(release), { type: "error", error: concurrency }).pipe(
        Effect.forkChild,
      )
      yield* waitFor(() => manager.snapshot(target()).tickets.some((ticket) => ticket.status === 1))
      const busy = yield* Effect.all(
        Array.from({ length: 30 }, () => run(manager, target(), Effect.sleep(40))),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild)
      yield* waitFor(() => manager.snapshot(target()).effective > 4)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(old)
      expect(manager.snapshot(target()).failures).toBe(1)
      expect(manager.snapshot(target()).effective).toBeLessThanOrEqual(4)
      yield* Fiber.join(busy)
    }).pipe(Effect.scoped),
  )
}, 15_000)

test("rate cooldown is shared without reducing capacity, and a reduced pool recovers only under demand", async () => {
  const clock = { value: Date.now() }
  const { manager } = setup({ now: () => clock.value })
  const rate = new LLMError({
    module: "test",
    method: "test",
    reason: new RateLimitReason({ message: "rate limit", retryAfterMs: 9000 }),
  })
  await Effect.runPromise(run(manager, target(4), Effect.void, { type: "error", error: rate }))
  expect(manager.snapshot(target(4)).effective).toBe(4)
  expect(manager.snapshot(target(4)).cooldown).toBe(clock.value + 9000)
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = { value: false }
      const waiting = yield* run(
        manager,
        target(4),
        Effect.sync(() => {
          entered.value = true
        }),
      ).pipe(Effect.forkChild)
      yield* waitFor(() => manager.snapshot(target(4)).tickets.length === 1)
      yield* Effect.sleep(75)
      expect(entered.value).toBe(false)
      clock.value += 9001
      yield* Fiber.join(waiting)
    }).pipe(Effect.scoped),
  )
  await Effect.runPromise(run(manager, target(4), Effect.void, { type: "error", error: concurrency }))
  expect(manager.snapshot(target(4)).effective).toBe(1)
  clock.value += 60_001
  await Effect.runPromise(run(manager, target(4), Effect.void))
  expect(manager.snapshot(target(4)).effective).toBe(1)
  await Effect.runPromise(
    Effect.all(
      Array.from({ length: 25 }, () => run(manager, target(4), Effect.sleep(15))),
      { concurrency: "unbounded" },
    ),
  )
  expect(manager.snapshot(target(4)).effective).toBeGreaterThan(1)
  expect(manager.snapshot(target(4)).effective).toBeLessThanOrEqual(4)
})

test("independent processes share capacity; live stale owners are retained and dead owners drain before reuse", async () => {
  const clock = { value: Date.now() }
  const { manager, filename } = setup({ now: () => clock.value })
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dir, "fixtures/request-capacity-worker.ts"), filename, "1", "hold"],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code) => reject(new Error(`Worker exited early: ${code}`)))
      child.stdout.once("data", () => resolve())
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = { value: false }
        // Advancing beyond any lease TTL must not steal a live process's request.
        clock.value += 120_000
        const waiting = yield* run(
          manager,
          target(1),
          Effect.sync(() => {
            entered.value = true
          }),
        ).pipe(Effect.forkChild)
        yield* waitFor(() => manager.snapshot(target(1)).tickets.length === 2)
        yield* Effect.sleep(100)
        expect(entered.value).toBe(false)
        child.kill()
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode !== null) resolve()
              else child.once("exit", () => resolve())
            }),
        )
        clock.value += 251
        yield* waitFor(() => manager.snapshot(target(1)).tickets.some((ticket) => ticket.status === 2))
        expect(entered.value).toBe(false)
        clock.value += 15_001
        yield* Fiber.join(waiting)
        expect(entered.value).toBe(true)
        expect(manager.snapshot(target(1)).tickets).toHaveLength(0)
      }).pipe(Effect.scoped),
    )
  } finally {
    child.kill()
  }
}, 15_000)

test("separate processes really overlap under a high limit", async () => {
  const { manager, filename } = setup()
  const children = [0, 1, 2].map(() =>
    spawn(
      process.execPath,
      [path.join(import.meta.dir, "fixtures/request-capacity-worker.ts"), filename, "3", "hold"],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    ),
  )
  try {
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve, reject) => {
            child.once("error", reject)
            child.once("exit", (code) => reject(new Error(`Worker exited early: ${code}`)))
            child.stdout.once("data", () => resolve())
          }),
      ),
    )
    expect(manager.snapshot(target(3)).tickets.filter((ticket) => ticket.status === 1)).toHaveLength(3)
    expect(new Set(manager.snapshot(target(3)).tickets.map((ticket) => ticket.pid)).size).toBe(3)
  } finally {
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve()
            child.once("exit", () => resolve())
            child.kill()
          }),
      ),
    )
  }
}, 15_000)
