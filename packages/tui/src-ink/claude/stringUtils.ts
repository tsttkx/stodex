export function countCharInString(value: string, character: string) {
  let count = 0
  for (const current of value) if (current === character) count++
  return count
}

