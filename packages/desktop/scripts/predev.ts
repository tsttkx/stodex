import { $ } from "bun"

await $`bun ./scripts/copy-icons.ts ${process.env.STODEX_CHANNEL ?? "dev"}`

await $`cd ../stodex && bun script/build-node.ts`
