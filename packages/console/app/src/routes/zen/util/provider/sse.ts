export function readEvent(chunk: string) {
  const lines = chunk.split(/\r\n|\r|\n/)
  return {
    event: lines
      .filter((line) => line.startsWith("event:"))
      .at(-1)
      ?.slice(6)
      .replace(/^ /, ""),
    data: lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n"),
  }
}
