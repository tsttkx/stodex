import type { MessageBundle } from "./state"
import { setClipboard, stringWidth } from "@anthropic/ink"
import { marked, type Tokens } from "marked"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const MAX_LOOKBACK = 20
const COPY_DIRECTORY = path.join(tmpdir(), "stodex")
const RESPONSE_FILENAME = "response.md"

export function collectRecentClaudeAssistantTexts(messages: readonly MessageBundle[]) {
  return messages
    .toReversed()
    .filter((message) => message.info.role === "assistant")
    .flatMap((message) => {
      const text = message.parts
        .filter((part): part is Extract<MessageBundle["parts"][number], { type: "text" }> => part.type === "text" && !part.synthetic)
        .map((part) => part.text)
        .join("\n\n")
        .trim()
      return text ? [text] : []
    })
    .slice(0, MAX_LOOKBACK)
}

export function selectClaudeCopyText(messages: readonly MessageBundle[], argument?: string) {
  const texts = collectRecentClaudeAssistantTexts(messages)
  if (texts.length === 0) return { error: "No assistant message to copy" as const }
  const value = argument?.trim()
  if (!value) return { text: texts[0]!, age: 0, count: texts.length }
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) return { error: `Usage: /copy [N] where N is 1 (latest), 2, 3, … Got: ${value}` as const }
  if (number > texts.length) return { error: `Only ${texts.length} assistant ${texts.length === 1 ? "message" : "messages"} available to copy` as const }
  return { text: texts[number - 1]!, age: number - 1, count: texts.length }
}

export type ClaudeCodeBlock = { code: string; lang?: string }

export function extractClaudeCodeBlocks(markdown: string): ClaudeCodeBlock[] {
  return marked.lexer(markdown).flatMap((token) => {
    if (token.type !== "code") return []
    const code = token as Tokens.Code
    return [{ code: code.text, lang: code.lang || undefined }]
  })
}

export function claudeCopyFileExtension(lang?: string) {
  const sanitized = lang?.replace(/[^a-zA-Z0-9]/g, "")
  return sanitized && sanitized !== "plaintext" ? `.${sanitized}` : ".txt"
}

export function claudeCopyDescription(text: string) {
  return `${text.length} chars, ${claudeCopyLineCount(text)} lines`
}

export function claudeCopyLineCount(text: string) {
  return text.split("\n").length
}

export function truncateClaudeCopyLine(text: string, maxLength: number) {
  const firstLine = text.split("\n")[0] ?? ""
  if (stringWidth(firstLine) <= maxLength) return firstLine
  const targetWidth = maxLength - 1
  return `${[...firstLine].reduce((result, character) => {
    if (result.done) return result
    const width = stringWidth(character)
    if (result.width + width > targetWidth) return { ...result, done: true }
    return { text: result.text + character, width: result.width + width, done: false }
  }, { text: "", width: 0, done: false }).text}…`
}

export async function writeClaudeCopyFile(text: string, filename: string) {
  await mkdir(COPY_DIRECTORY, { recursive: true })
  const filePath = path.join(COPY_DIRECTORY, filename)
  await Bun.write(filePath, text)
  return filePath
}

export async function copyClaudeContent(text: string, filename = RESPONSE_FILENAME) {
  const raw = await setClipboard(text)
  if (raw) process.stdout.write(raw)
  const detail = `${text.length} characters, ${claudeCopyLineCount(text)} lines`
  return writeClaudeCopyFile(text, filename)
    .then((filePath) => `Copied to clipboard (${detail})\nAlso written to ${filePath}`)
    .catch(() => `Copied to clipboard (${detail})`)
}

export const claudeCopyResponseFilename = RESPONSE_FILENAME
