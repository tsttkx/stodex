import type {
  ComputerExecutor,
  DisplayGeometry,
  InstalledApp,
  ResolvePrepareCaptureResult,
  RunningApp,
  ScreenshotResult,
} from '@ant/computer-use-mcp'

/** The existing Swift bridge contract consumed by the copied macOS adapter. */
export type ComputerUseAPI = {
  display: {
    getSize(displayId?: number): DisplayGeometry
    listAll(): DisplayGeometry[]
  }
  apps: {
    prepareDisplay(
      allowedBundleIds: string[],
      hostBundleId: string,
      displayId?: number,
    ): Promise<{ hidden: string[]; activated?: string }>
    previewHideSet: ComputerExecutor['previewHideSet']
    findWindowDisplays: ComputerExecutor['findWindowDisplays']
    appUnderPoint: ComputerExecutor['appUnderPoint']
    listInstalled(): Promise<InstalledApp[]>
    iconDataUrl(path: string): string | null
    listRunning(): RunningApp[]
    open(bundleId: string): Promise<void>
    unhide(bundleIds: string[]): Promise<void>
  }
  screenshot: {
    captureExcluding(
      allowedBundleIds: string[],
      quality?: number,
      width?: number,
      height?: number,
      displayId?: number,
    ): Promise<ScreenshotResult>
    captureRegion(
      allowedBundleIds: string[],
      x: number,
      y: number,
      width: number,
      height: number,
      outputWidth?: number,
      outputHeight?: number,
      quality?: number,
      displayId?: number,
    ): Promise<ScreenshotResult>
  }
  resolvePrepareCapture(
    allowedBundleIds: string[],
    hostBundleId: string,
    quality: number,
    width: number,
    height: number,
    displayId?: number,
  ): Promise<ResolvePrepareCaptureResult>
}

/** Stodex does not ship the private Swift service or operate macOS devices. */
export function requireComputerUseSwift(): ComputerUseAPI {
  throw new Error('Private Swift computer-use services are disabled in Stodex')
}
