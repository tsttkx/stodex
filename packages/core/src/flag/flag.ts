import { Config } from "effect"

export function truthy(key: string) {
  const value = process.env[key]?.toLowerCase()
  return value === "true" || value === "1"
}

const copy = process.env["STODEX_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"]
const fff = process.env["STODEX_DISABLE_FFF"]

function enabledByExperimental(key: string) {
  return process.env[key] === undefined ? truthy("STODEX_EXPERIMENTAL") : truthy(key)
}

export const Flag = {
  OTEL_EXPORTER_OTLP_ENDPOINT: process.env["OTEL_EXPORTER_OTLP_ENDPOINT"],
  OTEL_EXPORTER_OTLP_HEADERS: process.env["OTEL_EXPORTER_OTLP_HEADERS"],

  STODEX_AUTO_HEAP_SNAPSHOT: truthy("STODEX_AUTO_HEAP_SNAPSHOT"),
  STODEX_GIT_BASH_PATH: process.env["STODEX_GIT_BASH_PATH"],
  get STODEX_CONFIG() {
    return process.env["STODEX_CONFIG"]
  },
  get STODEX_CONFIG_CONTENT() {
    return process.env["STODEX_CONFIG_CONTENT"]
  },
  STODEX_DISABLE_AUTOUPDATE: truthy("STODEX_DISABLE_AUTOUPDATE"),
  STODEX_ALWAYS_NOTIFY_UPDATE: truthy("STODEX_ALWAYS_NOTIFY_UPDATE"),
  STODEX_DISABLE_PRUNE: truthy("STODEX_DISABLE_PRUNE"),
  STODEX_DISABLE_TERMINAL_TITLE: truthy("STODEX_DISABLE_TERMINAL_TITLE"),
  STODEX_SHOW_TTFD: truthy("STODEX_SHOW_TTFD"),
  STODEX_DISABLE_AUTOCOMPACT: truthy("STODEX_DISABLE_AUTOCOMPACT"),
  STODEX_DISABLE_MODELS_FETCH: truthy("STODEX_DISABLE_MODELS_FETCH"),
  STODEX_DISABLE_MOUSE: truthy("STODEX_DISABLE_MOUSE"),
  STODEX_FAKE_VCS: process.env["STODEX_FAKE_VCS"],
  STODEX_SERVER_PASSWORD: process.env["STODEX_SERVER_PASSWORD"],
  STODEX_SERVER_USERNAME: process.env["STODEX_SERVER_USERNAME"],
  STODEX_DISABLE_FFF: fff === undefined ? process.platform === "win32" : truthy("STODEX_DISABLE_FFF"),

  // Experimental
  STODEX_EXPERIMENTAL_FILEWATCHER: Config.boolean("STODEX_EXPERIMENTAL_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  STODEX_EXPERIMENTAL_DISABLE_FILEWATCHER: Config.boolean("STODEX_EXPERIMENTAL_DISABLE_FILEWATCHER").pipe(
    Config.withDefault(false),
  ),
  STODEX_EXPERIMENTAL_DISABLE_COPY_ON_SELECT:
    copy === undefined ? process.platform === "win32" : truthy("STODEX_EXPERIMENTAL_DISABLE_COPY_ON_SELECT"),
  STODEX_MODELS_URL: process.env["STODEX_MODELS_URL"],
  STODEX_MODELS_PATH: process.env["STODEX_MODELS_PATH"],
  STODEX_DB: process.env["STODEX_DB"],

  STODEX_WORKSPACE_ID: process.env["STODEX_WORKSPACE_ID"],
  STODEX_EXPERIMENTAL_WORKSPACES: enabledByExperimental("STODEX_EXPERIMENTAL_WORKSPACES"),

  // Evaluated at access time (not module load) because tests, the CLI, and
  // external tooling set these env vars at runtime.
  get STODEX_DISABLE_PROJECT_CONFIG() {
    return truthy("STODEX_DISABLE_PROJECT_CONFIG")
  },
  get STODEX_EXPERIMENTAL_REFERENCES() {
    return enabledByExperimental("STODEX_EXPERIMENTAL_REFERENCES")
  },
  get STODEX_TUI_CONFIG() {
    return process.env["STODEX_TUI_CONFIG"]
  },
  get STODEX_CONFIG_DIR() {
    return process.env["STODEX_CONFIG_DIR"]
  },
  get STODEX_PURE() {
    return truthy("STODEX_PURE")
  },
  get STODEX_PERMISSION() {
    return process.env["STODEX_PERMISSION"]
  },
  get STODEX_PLUGIN_META_FILE() {
    return process.env["STODEX_PLUGIN_META_FILE"]
  },
  get STODEX_CLIENT() {
    return process.env["STODEX_CLIENT"] ?? "cli"
  },
}
