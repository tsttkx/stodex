import type { ElectronAPI } from "../preload/types"

declare global {
  interface Window {
    api: ElectronAPI
    __STODEX__?: {
      deepLinks?: string[]
    }
  }
}
