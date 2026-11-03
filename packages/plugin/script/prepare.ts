import { fileURLToPath } from "node:url"
import { prepareOptions, preparePackage } from "@stodex-ai/script/prepare-package"
import cli from "../../stodex/package.json"

export function preparePluginPackage(input: { version?: string; build?: boolean; pack?: boolean } = {}) {
  return preparePackage({
    source: fileURLToPath(new URL("..", import.meta.url)),
    version: input.version ?? process.env.STODEX_VERSION ?? cli.version,
    build: input.build === false ? undefined : "build",
    pack: input.pack,
  })
}

if (import.meta.main) console.log(JSON.stringify(await preparePluginPackage(prepareOptions(cli.version)), null, 2))
