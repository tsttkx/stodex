import { expect, test } from 'bun:test'
import { instances, renderSync, ThemeProvider } from '@anthropic/ink'
import { PassThrough } from 'node:stream'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { ContextVisualization } from '../src-claude/components/ContextVisualization'
import type { ContextData } from '../src-claude/utils/analyzeContext'

test('native context view preserves cached rendering across data changes and empty optional sections', async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 45, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const chunks: string[] = []
  stdout.on('data', chunk => chunks.push(chunk.toString()))
  const view = (data: ContextData) => <ThemeProvider initialState="dark"><ContextVisualization data={data} /></ThemeProvider>
  const data: ContextData = {
    categories: [{ name: 'Messages', tokens: 1000, color: 'success' }],
    totalTokens: 1000, maxTokens: 10000, rawMaxTokens: 10000, percentage: 10,
    gridRows: [[{ color: 'success', isFilled: true, categoryName: 'Messages', tokens: 1000, percentage: 10, squareFullness: 1 }]],
    model: 'review-model', memoryFiles: [], mcpTools: [], agents: [],
    isAutoCompactEnabled: true, apiUsage: null,
  }
  const instance = renderSync(view(data), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  async function frame(expected: string) {
    const deadline = Date.now() + 4000
    let output = ''
    while (Date.now() < deadline) {
      const start = chunks.length
      instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
      await Bun.sleep(50)
      output = stripAnsi(chunks.slice(start).join('')).replace(/\s/g, '')
      if (output.includes(expected)) return output
    }
    throw new Error(`Context view did not update: ${output}`)
  }
  try {
    expect(await frame('review-model')).toContain('Messages:1ktokens')
    const populated: ContextData = {
      ...data,
      memoryFiles: [{ path: 'AGENTS.md', type: 'project', tokens: 40 }],
      mcpTools: [{ name: 'lookup', serverName: 'docs', tokens: 20, isLoaded: true }],
      agents: [{ agentType: 'research', source: 'projectSettings', tokens: 30 }],
      skills: { totalSkills: 1, includedSkills: 1, tokens: 20, skillFrontmatter: [{ name: 'review', source: 'userSettings', tokens: 20 }] },
      systemPromptSections: [{ name: 'private-prompt', tokens: 20 }],
      messageBreakdown: {
        toolCallTokens: 10, toolResultTokens: 20, attachmentTokens: 0,
        assistantMessageTokens: 20, userMessageTokens: 20,
        toolCallsByType: [], attachmentsByType: [],
      },
    }
    instance.rerender(view(populated))
    const current = await frame('Customagents')
    expect(current).toContain('research')
    expect(current).toContain('lookup')
    expect(current).toContain('Memoryfiles')
    expect(current).toContain('Skills')
    expect(current).not.toContain('ANT-ONLY')
    expect(current).not.toContain('private-prompt')
    instance.rerender(view(populated))
    expect(await frame('Customagents')).toContain('research')
    stdout.columns = 70
    instance.rerender(view({ ...data, totalTokens: 2000, percentage: 20 }))
    const cleared = await frame('2k/10k')
    expect(cleared).not.toContain('Customagents')
    expect(cleared).not.toContain('Memoryfiles')
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
