import assert from "node:assert/strict"

// Relax CHECKs only for a declared invalid input. The independent runtime probe
// must still establish that this produces the intended defect in the real app.
// This does not parse or rewrite application TypeScript or supply its solution.
export function allowSQLCounterexample(sql: string, table: string, patch: Record<string, string | number | null>) {
  assert.ok(table.length && Object.keys(patch).length)
  const predicate = Object.entries(patch)
    .map(([column, value]) => {
      assert.ok(column.length)
      assert.ok(typeof value !== "number" || Number.isFinite(value))
      const literal =
        value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`
      return `"${column.replaceAll('"', '""')}" IS ${literal}`
    })
    .join(" AND ")
  const tokens = sqlTokens(sql)
  const stack: number[] = []
  const closes = new Map<number, number>()
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "symbol") continue
    if (token.value === "(") stack.push(index)
    if (token.value !== ")") continue
    const start = stack.pop()
    assert.notEqual(start, undefined, "Unbalanced SQL parentheses")
    closes.set(start!, index)
  }
  assert.equal(stack.length, 0, "Unbalanced SQL parentheses")
  const edits: Array<{ start: number; end: number; text: string }> = []
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "word" || token.value.toUpperCase() !== "CREATE") continue
    let next = index + 1
    const word = (value: string) => tokens[next]?.kind === "word" && tokens[next]?.value.toUpperCase() === value
    if (word("TEMP") || word("TEMPORARY")) next++
    if (!word("TABLE")) continue
    next++
    if (word("IF")) {
      next++
      assert.ok(word("NOT"))
      next++
      assert.ok(word("EXISTS"))
      next++
    }
    if (tokens[next + 1]?.value === ".") next += 2
    const name = tokens[next]
    if (!name || !["word", "identifier"].includes(name.kind) || name.value.toLowerCase() !== table.toLowerCase())
      continue
    next++
    if (tokens[next]?.value !== "(") continue
    const end = closes.get(next)
    assert.notEqual(end, undefined)
    for (let cursor = next + 1; cursor < end!; cursor++) {
      const check = tokens[cursor]!
      if (check.kind !== "word" || check.value.toUpperCase() !== "CHECK") continue
      const open = tokens[cursor + 1]
      if (open?.kind !== "symbol" || open.value !== "(") continue
      const closeIndex = closes.get(cursor + 1)
      assert.ok(closeIndex !== undefined && closeIndex < end!)
      const close = tokens[closeIndex]!
      edits.push({ start: open.end, end: close.start, text: `(${sql.slice(open.end, close.start)}) OR (${predicate})` })
      cursor = closeIndex
    }
  }
  return {
    checks: edits.length,
    sql: edits
      .sort((a, b) => b.start - a.start)
      .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), sql),
  }
}

export type SQLRelation =
  | { kind: "unique" | "primary" | "notnull"; table: string; columns: string[] }
  | { kind: "foreign" | "delete"; table: string; columns: string[]; target: string; targetColumns: string[]; onDelete: string }

// Supports literal Drizzle table FKs/PKs, explicit NOT NULL columns and
// non-partial unique indexes. NULL relaxation is restricted to one column.
// Unsupported syntax returns no mutation; the runtime probe must additionally
// prove the intended behavioral change before a test failure receives credit.
export function changeSQLRelation(sql: string, relation: SQLRelation) {
  assert.ok(relation.table && relation.columns.length && relation.columns.every(Boolean))
  if (relation.kind === "notnull") assert.equal(relation.columns.length, 1)
  if (relation.kind === "foreign" || relation.kind === "delete") {
    assert.ok(relation.target && relation.targetColumns.length === relation.columns.length && relation.targetColumns.every(Boolean))
    assert.ok(["RESTRICT", "NO ACTION", "CASCADE", "SET NULL"].includes(relation.onDelete))
  }
  const tokens = sqlTokens(sql)
  const word = (index: number, value: string) => tokens[index]?.kind === "word" && tokens[index]?.value.toUpperCase() === value
  const identifier = (index: number, value?: string) => {
    const token = tokens[index]
    return !!token && (token.kind === "word" || token.kind === "identifier") && (value === undefined || token.value.toLowerCase() === value.toLowerCase())
  }
  const closes = new Map<number, number>()
  const stack: number[] = []
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "symbol") continue
    if (token.value === "(") stack.push(index)
    if (token.value !== ")") continue
    const start = stack.pop()
    assert.notEqual(start, undefined, "Unbalanced SQL parentheses")
    closes.set(start!, index)
  }
  assert.equal(stack.length, 0, "Unbalanced SQL parentheses")
  const columns = (start: number, names: string[]) => {
    const end = closes.get(start)
    if (end !== start + names.length * 2 || tokens[start]?.value !== "(") return undefined
    if (!names.every((name, index) => identifier(start + 1 + index * 2, name) && (index === names.length - 1 || tokens[start + 2 + index * 2]?.value === ","))) return undefined
    return end + 1
  }
  const edits: Array<{ start: number; end: number; text: string }> = []
  for (const [index] of tokens.entries()) {
    // Only top-level CREATE statements, never words inside a trigger body or a
    // table expression. Generated migrations separate statements by semicolons.
    if (!word(index, "CREATE") || (index > 0 && tokens[index - 1]?.value !== ";")) continue
    let cursor = index + 1
    if (relation.kind === "unique") {
      if (!word(cursor, "UNIQUE") || !word(cursor + 1, "INDEX")) continue
      const unique = tokens[cursor]!
      cursor += 2
      if (word(cursor, "IF") && word(cursor + 1, "NOT") && word(cursor + 2, "EXISTS")) cursor += 3
      if (!identifier(cursor)) continue
      cursor++
      if (tokens[cursor]?.value === "." && identifier(cursor + 1)) cursor += 2
      if (!word(cursor, "ON") || !identifier(cursor + 1, relation.table)) continue
      const end = columns(cursor + 2, relation.columns)
      if (end === undefined || (tokens[end] && tokens[end]?.value !== ";")) continue
      edits.push({ start: unique.start, end: unique.end, text: "" })
      continue
    }
    if (word(cursor, "TEMP") || word(cursor, "TEMPORARY")) cursor++
    if (!word(cursor, "TABLE")) continue
    cursor++
    if (word(cursor, "IF") && word(cursor + 1, "NOT") && word(cursor + 2, "EXISTS")) cursor += 3
    if (tokens[cursor + 1]?.value === ".") cursor += 2
    if (!identifier(cursor, relation.table)) continue
    const open = cursor + 1
    const end = closes.get(open)
    if (end === undefined) continue
    let start = open + 1
    // Split only top-level table clauses, respecting commas inside expressions.
    for (let next = start; next <= end; next++) {
      if (closes.has(next)) {
        next = closes.get(next)!
        continue
      }
      if (next !== end && tokens[next]?.value !== ",") continue
      let key = start
      if (word(key, "CONSTRAINT") && identifier(key + 1)) key += 2
      if (relation.kind === "primary" && word(key, "PRIMARY") && word(key + 1, "KEY")) {
        if (columns(key + 2, relation.columns) === next && start > open + 1)
          edits.push({ start: tokens[start - 1]!.start, end: tokens[next - 1]!.end, text: "" })
      }
      if ((relation.kind === "primary" && relation.columns.length === 1) || relation.kind === "notnull") {
        // Literal column declarations only; skip nested CHECK expressions and
        // modifiers whose semantics would be changed by removing two words.
        if (identifier(start, relation.columns[0]) && key === start) {
          for (let at = start + 1; at < next; at++) {
            if (closes.has(at)) { at = closes.get(at)!; continue }
            const match = relation.kind === "primary" ? word(at, "PRIMARY") && word(at + 1, "KEY") : word(at, "NOT") && word(at + 1, "NULL")
            if (!match || ["ON", "ASC", "DESC", "AUTOINCREMENT"].some(value => word(at + 2, value))) continue
            const named = word(at - 2, "CONSTRAINT") && identifier(at - 1)
            edits.push({ start: tokens[named ? at - 2 : at]!.start, end: tokens[at + 1]!.end, text: "" })
          }
        }
      }
      if ((relation.kind === "foreign" || relation.kind === "delete") && word(key, "FOREIGN") && word(key + 1, "KEY")) {
        const reference = columns(key + 2, relation.columns)
        if (reference !== undefined && word(reference, "REFERENCES") && identifier(reference + 1, relation.target)) {
          const after = columns(reference + 2, relation.targetColumns)
          if (after !== undefined) {
            // Both mutations require the original declared action, so a broken
            // baseline cannot be relabeled a successfully injected defect.
            const action = Array.from({ length: next - after }, (_, offset) => after + offset)
              .find((at) => word(at, "ON") && word(at + 1, "DELETE"))
            const expected = relation.onDelete.toUpperCase().split(" ")
            if (action !== undefined && expected.every((value, offset) => word(action + 2 + offset, value))) {
              if (relation.kind === "foreign") edits.push({ start: tokens[start - 1]!.start, end: tokens[next - 1]!.end, text: "" })
              if (relation.kind === "delete") edits.push({
                start: tokens[action + 2]!.start,
                end: tokens[action + 1 + expected.length]!.end,
                text: ["RESTRICT", "NO ACTION"].includes(relation.onDelete.toUpperCase()) ? "CASCADE" : "RESTRICT",
              })
            }
          }
        }
      }
      start = next + 1
    }
  }
  assert.ok(edits.length <= 1, "Ambiguous relation mutation")
  const changed = edits.reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), sql)
  return {
    changes: edits.length,
    // A NOT NULL obligation can also be enforced by typeof()/CHECK. Relax
    // those only for this NULL value, keeping every other row constrained.
    sql: relation.kind === "notnull" && edits.length
      ? allowSQLCounterexample(changed, relation.table, { [relation.columns[0]!]: null }).sql
      : changed,
  }
}

function sqlTokens(sql: string) {
  const result: Array<{
    kind: "word" | "identifier" | "literal" | "symbol"
    value: string
    start: number
    end: number
  }> = []
  for (let offset = 0; offset < sql.length; ) {
    const start = offset
    const character = sql[offset]!
    if (/\s/.test(character)) {
      offset++
      continue
    }
    if (sql.startsWith("--", offset)) {
      const end = sql.indexOf("\n", offset + 2)
      offset = end === -1 ? sql.length : end + 1
      continue
    }
    if (sql.startsWith("/*", offset)) {
      const end = sql.indexOf("*/", offset + 2)
      assert.notEqual(end, -1, "Unterminated SQL comment")
      offset = end + 2
      continue
    }
    if (["'", '"', "`", "["].includes(character)) {
      const endQuote = character === "[" ? "]" : character
      let value = ""
      offset++
      while (offset < sql.length) {
        if (sql[offset] !== endQuote) {
          value += sql[offset++]!
          continue
        }
        if (character !== "[" && sql[offset + 1] === endQuote) {
          value += endQuote
          offset += 2
          continue
        }
        break
      }
      assert.ok(offset < sql.length, "Unterminated SQL quoted token")
      offset++
      result.push({ kind: character === "'" ? "literal" : "identifier", value, start, end: offset })
      continue
    }
    if (/[A-Za-z_]/.test(character)) {
      offset++
      while (offset < sql.length && /[A-Za-z0-9_$]/.test(sql[offset]!)) offset++
      result.push({ kind: "word", value: sql.slice(start, offset), start, end: offset })
      continue
    }
    result.push({ kind: "symbol", value: character, start, end: ++offset })
  }
  return result
}
