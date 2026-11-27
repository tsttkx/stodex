import type { StodexClient } from "@stodex-ai/sdk/v2/client"

export function browserPluginQuery(client: StodexClient, scope: string) {
  return {
    queryKey: ["builtin-browser-plugin", scope] as const,
    staleTime: 60_000,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      (await client.plugin.browser({}, { throwOnError: true, signal })).data,
  }
}
