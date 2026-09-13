/** Voice capture is not available in Stodex. Never probe or open audio devices. */
const unavailableReason = 'Voice recording is disabled in Stodex'

export type RecordingAvailability = {
  available: boolean
  reason: string | null
}

export async function checkVoiceDependencies(): Promise<{
  available: boolean
  missing: string[]
  installCommand: string | null
}> {
  return { available: false, missing: [unavailableReason], installCommand: null }
}

export async function requestMicrophonePermission(): Promise<boolean> {
  return false
}

export async function checkRecordingAvailability(): Promise<RecordingAvailability> {
  return { available: false, reason: unavailableReason }
}

export async function startRecording(
  _onData: (chunk: Buffer) => void,
  _onEnd: () => void,
  _options?: { silenceDetection?: boolean },
): Promise<boolean> {
  return false
}

export function stopRecording(): void {}
export function _resetArecordProbeForTesting(): void {}
export function _resetAlsaCardsForTesting(): void {}
