import { expect, test } from 'bun:test'
import wrapText from '../src/core/wrap-text.js'
import { stringWidth } from '../src/core/stringWidth.js'

const paragraph = '我会逐题核对两份 Word 试卷，重点检查题号串行、题干与选项对应关系、答案/解析一致性、知识点标注和格式遗漏，并把发现的问题按“严重程度 + 文件 + 题号”列出来。先读取文档内容和结构，再做交叉复核。'

test.each([40, 78, 118, 120])('mixed prose fills a %i-cell row without changing the source', width => {
  const lines = wrapText(paragraph, width, 'wrap').split('\n')
  expect(lines[0]).toContain('Word 试卷')
  expect(stringWidth(lines[0]!)).toBeGreaterThanOrEqual(width - 4)
  expect(lines.every(line => stringWidth(line) <= width)).toBe(true)
  expect(lines.join('')).toBe(paragraph)
})

test('keeps Latin words, punctuation pairs, grapheme clusters and explicit paragraph breaks', () => {
  expect(wrapText('中文中文 English 说明', 12, 'wrap')).toBe('中文中文 \nEnglish 说明')
  expect(wrapText('甲乙丙，丁', 6, 'wrap')).toBe('甲乙\n丙，丁')
  expect(wrapText('甲乙（丙丁）', 6, 'wrap')).toBe('甲乙\n（丙\n丁）')
  const text = '甲乙👩🏽‍💻e\u0301汉字'
  const lines = wrapText(text, 6, 'wrap').split('\n')
  expect(lines.some(line => line.includes('👩🏽‍💻'))).toBe(true)
  expect(lines.some(line => line.includes('e\u0301'))).toBe(true)
  expect(lines.join('')).toBe(text)
  expect(wrapText('甲乙\r\n\r\nWord 试卷', 10, 'wrap')).toBe('甲乙\n\nWord 试卷')
  expect(wrapText('hello world', 8, 'wrap')).toBe('hello \nworld')
})
