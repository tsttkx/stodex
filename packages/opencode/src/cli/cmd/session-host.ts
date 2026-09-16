import { cmd } from "./cmd"
import { SessionSchema } from "@opencode-ai/core/session/schema"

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
      sessionID: SessionSchema.ID.make(args.session),
      directory: args.directory,
      hostID: args.hostId,
    })
  },
})
