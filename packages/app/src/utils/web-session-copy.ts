import type { StodexClient } from "@stodex-ai/sdk/v2/client"
import { deriveBranchTitle } from "@stodex-ai/schema/session-branch"
import { Identifier } from "./id"
import { ScopedKey, type ServerScope } from "./server-scope"

const admissions = new Map<string, { id: string; messageID: string }>()

export function parseWebSessionCopy(text: string) {
  const match = /^\s*\/(fork|branch)(?:\s+([\s\S]*))?$/i.exec(text)
  if (!match) return
  return { name: match[1]!.toLowerCase(), arguments: match[2]?.trim() ?? "" }
}

/** CLI AgentView fork admission IDs survive an uncertain response; a successful new invocation gets new IDs. */
export async function forkWebSession(client: StodexClient, scope: ServerScope, sessionID: string, prompt?: string) {
  const key = JSON.stringify([ScopedKey.from(scope, sessionID), prompt?.trim() ?? ""])
  const admission = admissions.get(key) ?? {
    id: Identifier.descending("session"),
    messageID: Identifier.ascending("message"),
  }
  admissions.set(key, admission)
  const response = await client.v2.agentView.fork(
    {
      sessionID,
      agentViewFork: {
        id: admission.id,
        ...(prompt?.trim() ? { prompt: prompt.trim(), messageID: admission.messageID } : {}),
      },
    },
    { throwOnError: true },
  )
  admissions.delete(key)
  return response.data.data
}

/** Reuse CLI foreground branching and its shared title rule; no AgentView execution is dispatched. */
export async function branchWebSession(client: StodexClient, sessionID: string, sourceTitle?: string, title?: string) {
  const forked = (await client.session.fork({ sessionID }, { throwOnError: true })).data
  return (
    await client.session.update(
      { sessionID: forked.id, title: deriveBranchTitle(sourceTitle, title) },
      { throwOnError: true },
    )
  ).data
}
