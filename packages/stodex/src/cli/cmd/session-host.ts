import { cmd } from "./cmd"
import { SessionID } from "@stodex-ai/schema/session-id"

export const SessionHostCommand = cmd({
  command: "session-host",
  describe: false,
  builder: (yargs) =>
    yargs
      .option("session", { type: "string", demandOption: true })
      .option("directory", { type: "string", demandOption: true })
      .option("host-id", { type: "string", demandOption: true }),
  async handler(args) {
    const { SessionHost } = await import("../session-host")
    await SessionHost.run({
      sessionID: SessionID.make(args.session),
      directory: args.directory,
      hostID: args.hostId,
    })
  },
})
