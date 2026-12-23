import { app } from "electron"
import { handleRenderer } from "../ipc"
import type { IpcMainInvokeEvent } from "electron"
import type { WslServersController } from "./servers"
import { requireWslIpcString, requireWslIpcStrings } from "./policy"
import type { WslServersState } from "../../preload/types"

export function registerWslIpcHandlers(controller: WslServersController) {
  if (process.platform !== "win32") {
    registerUnavailableWslIpcHandlers()
    return
  }

  const subscriptions = new Map<number, () => void>()
  const unsubscribe = (id: number) => {
    const off = subscriptions.get(id)
    if (!off) return
    off()
    subscriptions.delete(id)
  }

  app.once("will-quit", () => {
    subscriptions.forEach((off) => off())
    subscriptions.clear()
  })

  handleRenderer("wsl-servers-subscribe", (event) => {
    const id = event.sender.id
    if (subscriptions.has(id)) return
    subscriptions.set(
      id,
      controller.subscribe((payload) => {
        if (event.sender.isDestroyed()) {
          unsubscribe(id)
          return
        }
        event.sender.send("wsl-servers-event", payload)
      }),
    )
    event.sender.once("destroyed", () => unsubscribe(id))
  })
  handleRenderer("wsl-servers-unsubscribe", (event) => unsubscribe(event.sender.id))
  handleRenderer("wsl-servers-get-state", () => controller.getState())
  handleRenderer("wsl-servers-probe-runtime", () => controller.probeRuntime())
  handleRenderer("wsl-servers-refresh-distros", () => controller.refreshDistros())
  handleRenderer("wsl-servers-install-wsl", () => controller.installWsl())
  handleRenderer("wsl-servers-install-distro", (_event: IpcMainInvokeEvent, name: string) =>
    controller.installDistro(requireWslIpcString("distro", name)),
  )
  handleRenderer("wsl-servers-probe-addable", (_event: IpcMainInvokeEvent, distros: string[]) =>
    controller.probeAddable(requireWslIpcStrings("distro", distros)),
  )
  handleRenderer("wsl-servers-install-stodex", (_event: IpcMainInvokeEvent, name: string) =>
    controller.installStodex(requireWslIpcString("distro", name)),
  )
  handleRenderer("wsl-servers-open-terminal", (_event: IpcMainInvokeEvent, name: string) =>
    controller.openTerminal(requireWslIpcString("distro", name)),
  )
  handleRenderer("wsl-servers-add", (_event: IpcMainInvokeEvent, distro: string) =>
    controller.addServer(requireWslIpcString("distro", distro)),
  )
  handleRenderer("wsl-servers-remove", (_event: IpcMainInvokeEvent, id: string) =>
    controller.removeServer(requireWslIpcString("server id", id)),
  )
  handleRenderer("wsl-servers-start", (_event: IpcMainInvokeEvent, id: string) =>
    controller.startServer(requireWslIpcString("server id", id)),
  )
}

function registerUnavailableWslIpcHandlers() {
  const unavailable = () => {
    throw new Error("WSL is only available on Windows")
  }
  const state = (): WslServersState => ({
    runtime: {
      available: false,
      version: null,
      error: "WSL is only available on Windows",
    },
    installed: [],
    online: [],
    distroProbes: {},
    stodexChecks: {},
    pendingRestart: false,
    servers: [],
    job: null,
  })

  handleRenderer("wsl-servers-subscribe", (event) => {
    event.sender.send("wsl-servers-event", { type: "state", state: state() })
  })
  handleRenderer("wsl-servers-unsubscribe", () => undefined)
  handleRenderer("wsl-servers-get-state", () => state())
  handleRenderer("wsl-servers-probe-runtime", unavailable)
  handleRenderer("wsl-servers-refresh-distros", unavailable)
  handleRenderer("wsl-servers-install-wsl", unavailable)
  handleRenderer("wsl-servers-install-distro", unavailable)
  handleRenderer("wsl-servers-probe-addable", unavailable)
  handleRenderer("wsl-servers-install-stodex", unavailable)
  handleRenderer("wsl-servers-open-terminal", unavailable)
  handleRenderer("wsl-servers-add", unavailable)
  handleRenderer("wsl-servers-remove", unavailable)
  handleRenderer("wsl-servers-start", unavailable)
}
