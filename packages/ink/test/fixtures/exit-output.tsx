import { renderSync, Text } from "../../src/index"

Object.assign(process.stdout, { isTTY: true, columns: 80, rows: 24 })
renderSync(<Text>ExitCleanup</Text>, { patchConsole: false, exitOnCtrlC: false })
process.exit(0)
