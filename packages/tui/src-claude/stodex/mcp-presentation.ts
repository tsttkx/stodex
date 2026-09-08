import type {
  ContentBlockParam,
  ImageBlockParam,
  TextBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'

export type MCPToolResult = string | ContentBlockParam[] | undefined

function isTextBlock(block: ContentBlockParam): block is TextBlockParam {
  return block.type === 'text'
}

function isImageBlock(block: ContentBlockParam): block is ImageBlockParam {
  return block.type === 'image'
}

export function getContentSizeEstimate(content: MCPToolResult): number {
  if (!content) return 0
  if (typeof content === 'string') return Math.round(content.length / 4)
  return content.reduce((total, block) => {
    if (isTextBlock(block)) return total + Math.round(block.text.length / 4)
    if (isImageBlock(block)) return total + 1600
    return total
  }, 0)
}
