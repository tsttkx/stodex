import path from "path"
import { mkdirSync } from "node:fs"
import { xdgData, xdgCache, xdgConfig, xdgState } from "xdg-basedir"
import os from "os"
import { FlockAsync } from "./util/flock-async"
import { Flag } from "./flag/values"

const app = "stodex"
const data = path.join(xdgData!, app)
const cache = path.join(xdgCache!, app)
const config = path.join(xdgConfig!, app)
const plans = path.join(config, "plans")
const state = path.join(xdgState!, app)
const tmp = path.join(os.tmpdir(), app)

const paths = {
  get home() {
    return process.env.STODEX_TEST_HOME ?? os.homedir()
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

FlockAsync.setGlobal({ state })

// These directories must exist before importing Global completes. Keeping this
// boundary synchronous also keeps its consumers out of Bun's async module graph.
;[Path.data, Path.config, Path.state, Path.tmp, Path.log, Path.bin, Path.repos].forEach(mkdir)

function mkdir(directory: string) {
  try {
    mkdirSync(directory, { recursive: true })
  } catch (error) {
    // Bun/Windows can throw EEXIST for an existing directory whose READONLY attribute is set.
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error
  }
}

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
  const config = input.config ?? Flag.STODEX_CONFIG_DIR ?? Path.config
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

export * as GlobalPaths from "./global-paths"
