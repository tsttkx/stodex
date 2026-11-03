// Capture only the external browser process; OAuth and HTTP use the real package.
export const commands = []

export function exec(command) {
  commands.push(command)
}
