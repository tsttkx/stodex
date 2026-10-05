import path from "path"

// Override inherited database paths before package-local tests import runtime code.
// Standalone probes must also isolate their database and HOME/XDG paths.
process.env.STODEX_DB = ":memory:"
process.env.STODEX_MODELS_PATH = path.join(import.meta.dir, "plugin", "fixtures", "models-dev.json")
process.env.STODEX_DISABLE_MODELS_FETCH = "true"
