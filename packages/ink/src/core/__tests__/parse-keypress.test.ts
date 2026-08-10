import { expect, test } from 'bun:test'
import { INITIAL_STATE, parseMultipleKeypresses } from '../parse-keypress.js'

test.each([
  ['SGR wheel up', '\x1b[<64;47;12M', 'wheelup', { col: 47, row: 12 }],
  ['SGR wheel down', '\x1b[<65;82;19M', 'wheeldown', { col: 82, row: 19 }],
  ['modified SGR wheel down', '\x1b[<81;33;7M', 'wheeldown', { col: 33, row: 7 }],
  ['X10 wheel up', `\x1b[M${String.fromCharCode(96, 32 + 21, 32 + 9)}`, 'wheelup', { col: 21, row: 9 }],
])('%s retains its terminal coordinates', (_name, input, keyName, mouse) => {
  const [events] = parseMultipleKeypresses(INITIAL_STATE, input)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ kind: 'key', name: keyName, mouse })
})
