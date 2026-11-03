import { mkdir } from "node:fs/promises"
import path from "node:path"

export async function startupEnvironment(directory: string) {
  await Promise.all(["home", "config", "data", "state", "cache"].map((name) => mkdir(path.join(directory, name))))
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL|TERM)$/i.test(name),
      ),
    ),
    HOME: path.join(directory, "home"),
    USERPROFILE: path.join(directory, "home"),
    STODEX_TEST_HOME: path.join(directory, "home"),
    STODEX_CONFIG_DIR: path.join(directory, "config"),
    CLAUDE_CONFIG_DIR: path.join(directory, "config"),
    XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"),
    XDG_CACHE_HOME: path.join(directory, "cache"),
    STODEX_DB: ":memory:",
    STODEX_CONFIG_CONTENT: "{}",
    STODEX_DISABLE_MODELS_FETCH: "true",
  }
}
