// @ts-nocheck

import { Stodex } from "@stodex-ai/core"
import { ReadTool } from "@stodex-ai/core/tools"

const stodex = Stodex.make({})

stodex.tool.add(ReadTool)

stodex.tool.add({
  name: "bash",
  schema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The command to run.",
      },
    },
    required: ["command"],
  },
  execute(input, ctx) {},
})

stodex.auth.add({
  provider: "openai",
  type: "api",
  value: process.env.OPENAI_API_KEY,
})

stodex.agent.add({
  name: "build",
  permissions: [],
  model: {
    id: "gpt-5-5",
    provider: "openai",
    variant: "xhigh",
  },
})

const sessionID = await stodex.session.create({
  agent: "build",
})

stodex.subscribe((event) => {
  console.log(event)
})

await stodex.session.prompt({
  sessionID,
  text: "hey what is up",
})

await stodex.session.prompt({
  sessionID,
  text: "what is up with this",
  files: [
    {
      mime: "image/png",
      uri: "data:image/png;base64,xxxx",
    },
  ],
})

await stodex.session.wait()

console.log(await stodex.session.messages(sessionID))
