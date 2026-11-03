import { fileURLToPath } from "node:url"
import { prepareOptions, preparePackage } from "@stodex-ai/script/prepare-package"
import cli from "../../../stodex/package.json"

export function prepareSdkPackage(input: { version?: string; build?: boolean; pack?: boolean } = {}) {
  return preparePackage({
    source: fileURLToPath(new URL("..", import.meta.url)),
    version: input.version ?? process.env.STODEX_VERSION ?? cli.version,
    build: input.build === false ? undefined : "build:dist",
    pack: input.pack,
  })
}

if (import.meta.main) console.log(JSON.stringify(await prepareSdkPackage(prepareOptions(cli.version)), null, 2))
