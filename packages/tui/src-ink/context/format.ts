import { homedir } from "node:os"
import path from "node:path"

let numberFormatterForConsistentDecimals: Intl.NumberFormat | null = null
let numberFormatterForInconsistentDecimals: Intl.NumberFormat | null = null

function getNumberFormatter(useConsistentDecimals: boolean) {
  if (useConsistentDecimals) {
    numberFormatterForConsistentDecimals ??= new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 1,
      minimumFractionDigits: 1,
    })
    return numberFormatterForConsistentDecimals
  }
  numberFormatterForInconsistentDecimals ??= new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
    minimumFractionDigits: 0,
  })
  return numberFormatterForInconsistentDecimals
}

export function formatTokens(count: number) {
  return getNumberFormatter(count >= 1000).format(count).toLowerCase().replace(".0", "")
}

export function getDisplayPath(filePath: string) {
  const relativePath = path.relative(process.cwd(), path.resolve(filePath))
  if (relativePath && !relativePath.startsWith("..")) return relativePath
  if (filePath.startsWith(homedir() + path.sep)) return "~" + filePath.slice(homedir().length)
  return filePath
}
