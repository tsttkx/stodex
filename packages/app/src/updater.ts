import type { Accessor } from "solid-js"

type UpdateStatus =
  | { status: "disabled" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "downloading"; version: string; percent?: number }
  | { status: "verifying"; version: string; percent?: number }
  | { status: "cancelled" }
  | { status: "available"; version: string; url: string }
  | { status: "ready"; version: string }
  | { status: "up-to-date" }
  | { status: "installing"; version: string }
  | { status: "error"; message: string }

export type UpdaterState = UpdateStatus & { automatic?: boolean }

export type UpdaterPlatform = {
  state: Accessor<UpdaterState>
  setAutomatic(enabled: boolean): Promise<void>
  check(): Promise<UpdaterState>
  cancel(): Promise<UpdaterState>
  install(): Promise<void>
}
