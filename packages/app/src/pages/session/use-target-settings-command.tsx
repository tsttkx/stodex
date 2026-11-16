import { isWebInterface, usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSettingsCommand } from "@/components/settings-dialog"
import { createSessionOwnership } from "./session-ownership"
import { useSessionLayout } from "./session-layout"

// Reuse the actual session/draft providers, including its existing PermissionProvider.
export function useTargetSettingsCommand() {
  const platform = usePlatform()
  if (!isWebInterface(platform)) return
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const sync = useServerSync()
  const { params, sessionKey } = useSessionLayout()
  const ownership = createSessionOwnership(sessionKey)
  useSettingsCommand({
    // Keep the outer home-page fallback registration alive when this owner unmounts.
    key: "settings.target",
    target: () => {
      const owner = ownership.capture()
      const directorySDK = sdk()
      const capturedSDK = serverSDK()
      return {
        sessionID: params.id,
        directory: directorySDK.directory,
        sdk: capturedSDK,
        sync: sync(),
        current: () => owner.current() && sdk() === directorySDK && serverSDK() === capturedSDK,
      }
    },
  })
}
