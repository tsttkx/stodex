import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import nativeSliceAnsi from '../src-claude/utils/sliceAnsi'
import ccbSliceAnsi from '../src-ccb/utils/sliceAnsi'
import sliceAnsi from '../src-ink/claude/sliceAnsi'
import inkSliceAnsi from '../../ink/src/core/utils/sliceAnsi'

const nativeHighlighting = await import('../src-claude/utils/textHighlighting')
const ccbHighlighting = await import('../src-ccb/utils/textHighlighting')
const red = '\x1b[31m'
const reset = '\x1b[39m'
const openLink = '\x1b]8;;https://example.com\x07'
const closeLink = '\x1b]8;;\x07'
const controls = ['\x1b]0;title\x07', '\x1b]2;title\x1b\\', '\x1b]9;notice\x9c']

for (const [name, slice] of [
  ['native', nativeSliceAnsi], ['ccb', ccbSliceAnsi],
  ['host', sliceAnsi], ['ink', inkSliceAnsi],
] as const) {
  describe(`${name} ANSI slicing`, () => {
    test.each(controls)('ignores non-text control sequences: %j', control => {
      expect(slice(`${control}a${control}中${control}b${control}`, 0, 4)).toBe('a中b')
      expect(slice(`a${control}中b`, 1, 3)).toBe('中')
      expect(slice(`a${control}中b`, 3)).toBe('b')
    })

    test('empty styled slices emit no reset or hyperlink sequences', () => {
      for (const text of [`${red}abc`, `${openLink}abc`, `${red}${openLink}`]) {
        expect(slice(text, 1, 1)).toBe('')
        expect(slice(text, 3)).toBe('')
        expect(slice(text, 10)).toBe('')
      }
    })

    test('retains Chinese, combining marks, and complete emoji at cell boundaries', () => {
      expect(slice('a中e\u0301👩‍💻b', 1, 3)).toBe('中')
      expect(slice('a中e\u0301👩‍💻b', 3, 4)).toBe('e\u0301')
      expect(slice('a中e\u0301👩‍💻b', 4, 6)).toBe('👩‍💻')
      expect(slice('a中e\u0301👩‍💻b', 6)).toBe('b')
    })

    test('balances color and hyperlinks around cropped text', () => {
      expect(slice(`${red}${openLink}a中b${closeLink}${reset}`, 1, 3))
        .toBe(`${red}${openLink}中${closeLink}${reset}`)
    })
  })
}

for (const [name, highlighting] of [['native', nativeHighlighting], ['ccb', ccbHighlighting]] as const) {
  describe(`${name} ANSI highlighting`, () => {
    test.each(controls)('control sequences do not throw or move highlight offsets: %j', control => {
      const segments = highlighting.segmentTextByHighlights(`${control}a${control}中文${control}b`, [
        { start: 1, end: 3, color: undefined, priority: 0 },
      ])
      expect(segments.map(segment => [segment.start, stripAnsi(segment.text), !!segment.highlight]))
        .toEqual([[0, 'a', false], [1, '中文', true], [3, 'b', false]])
      expect(segments.map(segment => segment.text).join('')).not.toContain(control)
    })

    test('compound ANSI codes do not corrupt raw string offsets', () => {
      const segments = highlighting.segmentTextByHighlights('\x1b[1;31mabcdef\x1b[0m', [
        { start: 2, end: 4, color: undefined, priority: 0 },
      ])
      expect(segments.map(segment => [segment.start, stripAnsi(segment.text), !!segment.highlight]))
        .toEqual([[0, 'ab', false], [2, 'cd', true], [4, 'ef', false]])
      for (const segment of segments) {
        expect(segment.text).toStartWith(`\x1b[1m${red}`)
      }
    })

    test('retains hyperlinks and UTF-16 search offsets across Chinese and emoji', () => {
      const text = `${openLink}中👩‍💻e\u0301文${closeLink}`
      const segments = highlighting.segmentTextByHighlights(text, [
        { start: 1, end: 6, color: undefined, priority: 0 },
      ])
      expect(segments.map(segment => stripAnsi(segment.text))).toEqual(['中', '👩‍💻', 'e\u0301文'])
      for (const segment of segments) {
        expect(segment.text).toStartWith(openLink)
        expect(segment.text).toEndWith(closeLink)
      }
    })
  })
}
