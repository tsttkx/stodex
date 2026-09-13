import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js"
import type { UserConfigValues } from "../plugins/mcpbHandler.js"

export type SecureStorageData = {
  mcpOAuth?: Record<
    string,
    {
      serverName: string
      serverUrl: string
      accessToken: string
      expiresAt: number
      refreshToken?: string
      scope?: string
      clientId?: string
      clientSecret?: string
      stepUpScope?: string
      discoveryState?: OAuthDiscoveryState
    }
  >
  mcpOAuthClientConfig?: Record<string, { clientSecret?: string }>
  mcpXaaIdp?: Record<string, { idToken: string; expiresAt: number }>
  mcpXaaIdpConfig?: Record<string, { clientSecret: string }>
  pluginSecrets?: Record<string, UserConfigValues>
}

export type SecureStorage = {
  name: string
  read(): SecureStorageData | null
  readAsync(): Promise<SecureStorageData | null>
  update(data: SecureStorageData): { success: boolean; warning?: string }
  delete(): boolean
}
