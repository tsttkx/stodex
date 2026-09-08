import path from "path"
import fs from "fs/promises"
import { xdgData, xdgCache, xdgConfig, xdgState } from "xdg-basedir"
import os from "os"
import { Context, Effect, Layer } from "effect"
import { Flock } from "./util/flock"
import { Flag } from "./flag/flag"
import { makeGlobalNode } from "./effect/app-node"

const app = "stodex"
const data = path.join(xdgData!, app)
const cache = path.join(xdgCache!, app)
const config = path.join(xdgConfig!, app)
const plans = path.join(config, "plans")
const state = path.join(xdgState!, app)
const tmp = path.join(os.tmpdir(), app)

const paths = {
  get home() {
    return process.env.OPENCODE_TEST_HOME ?? os.homedir()
  },
  data,
  bin: path.join(cache, "bin"),
  log: path.join(data, "log"),
  repos: path.join(data, "repos"),
  cache,
  config,
  plans,
  state,
  tmp,
}

export const Path = paths

Flock.setGlobal({ state })

await Promise.all([
  mkdir(Path.data),
  mkdir(Path.config),
  mkdir(Path.state),
  mkdir(Path.tmp),
  mkdir(Path.log),
  mkdir(Path.bin),
  mkdir(Path.repos),
])

async function mkdir(directory: string) {
  await fs.mkdir(directory, { recursive: true }).catch((error) => {
    // Bun/Windows can throw EEXIST for an existing directory whose READONLY attribute is set.
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error
  })
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Global") {}

export interface Interface {
  readonly home: string
  readonly data: string
  readonly cache: string
  readonly config: string
  readonly plans: string
  readonly state: string
  readonly tmp: string
  readonly bin: string
  readonly log: string
  readonly repos: string
}

export function make(input: Partial<Interface> = {}): Interface {
  const config = input.config ?? Flag.STODEX_CONFIG_DIR ?? Flag.OPENCODE_CONFIG_DIR ?? Path.config
  return {
    home: Path.home,
    data: Path.data,
    cache: Path.cache,
    state: Path.state,
    tmp: Path.tmp,
    bin: Path.bin,
    log: Path.log,
    repos: Path.repos,
    ...input,
    config,
    plans: input.plans ?? path.join(config, "plans"),
  }
}

const layer = Layer.effect(
  Service,
  Effect.sync(() => Service.of(make())),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [] })

export const layerWith = (input: Partial<Interface>) =>
  Layer.effect(
    Service,
    Effect.sync(() => Service.of(make(input))),
  )

export * as Global from "./global"
