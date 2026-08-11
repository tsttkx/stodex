import type { ImageDimensions } from "./types"
export { isFullscreenEnvEnabled } from "../fullscreen"

export const env = { terminal: process.env.TERM_PROGRAM }
export const isInputModeCharacter = (input: string) => input === "!"
export const markBackslashReturnUsed = () => {}
export const addToHistory = (_value: string) => {}
export const isModifierPressed = (_modifier: string) => false
export const prewarmModifiers = () => {}
export const getPlatform = () => (process.platform === "darwin" ? "macos" : process.platform)
export const PASTE_THRESHOLD = 800
export const isImageFilePath = (_path: string) => false
export const getImageFromClipboard = async (): Promise<
  { base64: string; mediaType: string; dimensions?: ImageDimensions } | undefined
> => undefined
export const tryReadImageFromPath = async (
  _path: string,
): Promise<{ base64: string; mediaType: string; path: string; dimensions?: ImageDimensions } | null> => null
export const logError = (_error: Error) => {}
export const normalizeFullWidthDigits = (input: string) =>
  input.replace(/[０-９]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
export const normalizeFullWidthSpace = (input: string) => input.replace(/\u3000/g, " ")
export const count = <T>(values: readonly T[], predicate: (value: T) => unknown) =>
  values.reduce((total, value) => total + (predicate(value) ? 1 : 0), 0)
export const useRegisterOverlay = (_name: string, _active?: boolean) => {}
export function useNotifications() {
  return {
    addNotification: (_notification: { key: string; text: string; priority: string; timeoutMs: number }) => {},
    removeNotification: (_key: string) => {},
  }
}
