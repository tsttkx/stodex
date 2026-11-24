import type { ElectronApplication } from "@playwright/test"
import { writeFile } from "node:fs/promises"

export async function captureLibraryWindow(app: ElectronApplication, path: string, clip?: { x: number; y: number; width: number; height: number }) {
  const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
    const window = BrowserWindow.getAllWindows()[0]
    // Refresh the hidden test window before capturing the current renderer frame.
    await window.webContents.capturePage()
    await window.webContents.executeJavaScript(`(async () => {
      const layers = new Set(document.querySelectorAll('.wb-sheet, .wb-sheet-backdrop, [role="menu"]'))
      const opening = document.getAnimations().filter(animation =>
        animation.effect instanceof KeyframeEffect && layers.has(animation.effect.target) &&
        animation.effect.getComputedTiming().endTime <= 500)
      await Promise.allSettled(opening.map(animation => animation.finished))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    const snapshot = await window.webContents.capturePage(rect)
    if (window.isVisible() || snapshot.isEmpty()) throw new Error("Could not capture the background test window")
    return snapshot.toPNG().toString("base64")
  }, clip)
  await writeFile(path, Buffer.from(png, "base64"))
}
