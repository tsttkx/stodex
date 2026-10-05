import path from "path"

// The Stodex alias takes precedence over OPENCODE_DB, including inherited values.
// This hook is for package-local `bun test`; standalone `bun run` probes must
// isolate both database aliases and HOME/XDG paths before importing source.
process.env.STODEX_DB = ":memory:"
process.env.OPENCODE_DB = ":memory:"
process.env.OPENCODE_MODELS_PATH = path.join(import.meta.dir, "plugin", "fixtures", "models-dev.json")
process.env.OPENCODE_DISABLE_MODELS_FETCH = "true"
