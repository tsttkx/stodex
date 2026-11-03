import { Ansi, Box, useTheme } from "@anthropic/ink"
import { LRUCache } from "lru-cache"
import { marked } from "marked"
import type { Token, Tokens } from "marked"
import React, { Suspense, use, useMemo, useRef } from "react"
import type { CliHighlight } from "./claude/cliHighlight"
import { getCliHighlightPromise } from "./claude/cliHighlight"
import { MarkdownTable } from "./claude/MarkdownTable"
import { hashContent } from "./claude/hash"
import { configureMarked, formatToken } from "./claude/markdown"

type Props = {
  children: string
  dimColor?: boolean
}

const tokenCache = new LRUCache<string, Token[]>({ max: 500 })
const markdownSyntax = /[#*`|[>\-_~]|\n\n|^\d+\. |\n\d+\. /
const strippedTags = /<(commit_analysis|context|function_analysis|pr_analysis)>.*?<\/\1>\n?/gs

function hasMarkdownSyntax(content: string) {
  return markdownSyntax.test(content)
}

function stripPromptXMLTags(content: string) {
  return content.replace(strippedTags, "").trim()
}

function cachedLexer(content: string) {
  if (!hasMarkdownSyntax(content)) {
    return [
      {
        type: "paragraph",
        raw: content,
        text: content,
        tokens: [{ type: "text", raw: content, text: content }],
      } as Token,
    ]
  }
  const key = hashContent(content)
  const hit = tokenCache.get(key)
  if (hit) return hit
  const tokens = marked.lexer(content)
  tokenCache.set(key, tokens)
  return tokens
}

export function Markdown(props: Props) {
  const content = useMemo(() => {
    configureMarked()
    const tokens = cachedLexer(stripPromptXMLTags(props.children))
    let code = false
    marked.walkTokens(tokens, (token) => { if (token.type === "code") code = true })
    return { tokens, code }
  }, [props.children])
  const plain = <MarkdownBody tokens={content.tokens} dimColor={props.dimColor} highlight={null} />
  if (!content.code) return plain
  return (
    <Suspense fallback={plain}>
      <MarkdownWithHighlight tokens={content.tokens} dimColor={props.dimColor} />
    </Suspense>
  )
}

type TokenProps = { tokens: Token[]; dimColor?: boolean }

function MarkdownWithHighlight(props: TokenProps) {
  const highlight = use(getCliHighlightPromise())
  return <MarkdownBody {...props} highlight={highlight} />
}

function MarkdownBody({ tokens, dimColor, highlight }: TokenProps & { highlight: CliHighlight | null }) {
  const [theme] = useTheme()

  const elements = useMemo(() => {
    const elements: React.ReactNode[] = []
    let nonTableContent = ""

    function flushNonTableContent() {
      if (!nonTableContent) return
      elements.push(
        <Ansi key={elements.length} dimColor={dimColor}>
          {nonTableContent.trim()}
        </Ansi>,
      )
      nonTableContent = ""
    }

    for (const token of tokens) {
      if (token.type === "table") {
        flushNonTableContent()
        elements.push(<MarkdownTable key={elements.length} token={token as Tokens.Table} highlight={highlight} />)
        continue
      }
      nonTableContent += formatToken(token, theme, 0, null, null, highlight)
    }

    flushNonTableContent()
    return elements
  }, [tokens, dimColor, highlight, theme])

  return (
    <Box flexDirection="column" gap={1}>
      {elements}
    </Box>
  )
}

export function StreamingMarkdown({ children }: { children: string }) {
  "use no memo"
  configureMarked()

  const stripped = stripPromptXMLTags(children)
  const stablePrefixRef = useRef("")

  if (!stripped.startsWith(stablePrefixRef.current)) stablePrefixRef.current = ""

  const boundary = stablePrefixRef.current.length
  const tokens = marked.lexer(stripped.substring(boundary))
  let lastContentIndex = tokens.length - 1
  while (lastContentIndex >= 0 && tokens[lastContentIndex]!.type === "space") lastContentIndex--

  let advance = 0
  for (let index = 0; index < lastContentIndex; index++) advance += tokens[index]!.raw.length
  if (advance > 0) stablePrefixRef.current = stripped.substring(0, boundary + advance)

  const stablePrefix = stablePrefixRef.current
  const unstableSuffix = stripped.substring(stablePrefix.length)
  return (
    <Box flexDirection="column" gap={1}>
      {stablePrefix ? <Markdown>{stablePrefix}</Markdown> : null}
      {unstableSuffix ? <Markdown>{unstableSuffix}</Markdown> : null}
    </Box>
  )
}
