import { expect, test } from 'bun:test'
import { getCliHighlightPromise, getLanguageName } from '../src-claude/utils/cliHighlight'

test('lazy syntax highlighting exposes language names through the module default export', async () => {
  expect(await getLanguageName('example.ts')).toBe('TypeScript')
  expect(await getLanguageName('example.py')).toBe('Python')
  expect(await getLanguageName('README')).toBe('unknown')
  expect(await getLanguageName('example.not-a-language')).toBe('unknown')
})

test('concurrent syntax highlighting consumers reuse the same lazy load', async () => {
  const first = getCliHighlightPromise()
  expect(getCliHighlightPromise()).toBe(first)
  const highlighter = await first
  expect(highlighter?.supportsLanguage('typescript')).toBe(true)
  expect(highlighter?.highlight('const count = 1', { language: 'typescript' })).toContain('count')
})

test('permission Markdown retains lazy language loading and concurrent reuse', async () => {
  const { getCliHighlightPromise, getLanguageName } = await import('../src-ink/claude/cliHighlight')
  const first = getCliHighlightPromise()
  expect(getCliHighlightPromise()).toBe(first)
  expect((await first)?.supportsLanguage('typescript')).toBe(true)
  expect(await getLanguageName('example.ts')).toBe('TypeScript')
  expect(await getLanguageName('README')).toBe('unknown')
  expect((await first)?.highlight('const count = 1', { language: 'typescript' })).toContain('count')
})
