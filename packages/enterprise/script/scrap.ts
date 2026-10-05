import { Share } from "../src/core/share"

// read share id from args
const args = process.argv.slice(2)
if (args.length !== 1) {
  console.error("Usage: bun script/scrap.ts <shareID>")
  process.exit(1)
}
const shareID = args[0]

await Share.removeAdmin({ id: shareID })
