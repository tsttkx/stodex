export const projects = [
  {
    name: "ledger-summary",
    marker: "LEDGER_LUNA_FINISHED",
    task: "实现整数分金额的账本汇总：按账户分组，收入增加、支出减少，输出按账户名排序；拒绝重复交易ID、空账户、负数/非整数/非有限金额，不能修改调用方数组。",
    source: `export type Transaction = { id: string; account: string; kind: "income" | "expense"; cents: number }
export function summarize(transactions: readonly Transaction[]): { account: string; income: number; expense: number; balance: number; count: number }[] {
  throw new Error("TODO: implement ledger summary")
}
`,
    tests: `import { describe, expect, test } from "bun:test"
import { summarize, type Transaction } from "./src/index"
const item = (id: string, cents: number, kind: "income" | "expense" = "income", account = "cash"): Transaction => ({ id, cents, kind, account })
describe("ledger summary contract", () => {
  test("empty ledger", () => expect(summarize([])).toEqual([]))
  test("income", () => expect(summarize([item("a", 105)])).toEqual([{ account: "cash", income: 105, expense: 0, balance: 105, count: 1 }]))
  test("expense", () => expect(summarize([item("a", 25, "expense")])[0].balance).toBe(-25))
  test("combines both kinds", () => expect(summarize([item("a", 105), item("b", 25, "expense")])[0]).toEqual({ account: "cash", income: 105, expense: 25, balance: 80, count: 2 }))
  test("sorts accounts", () => expect(summarize([item("a", 10, "income", "z"), item("b", 20, "income", "a")]).map(x => x.account)).toEqual(["a", "z"]))
  test("does not mix accounts", () => expect(summarize([item("a", 10, "income", "a"), item("b", 20, "expense", "b")]).map(x => x.balance)).toEqual([10, -20]))
  test("zero cents still counts", () => expect(summarize([item("zero", 0)])[0].count).toBe(1))
  test("duplicate id is rejected across accounts", () => expect(() => summarize([item("dup", 1), item("dup", 2, "income", "bank")])).toThrow())
  test("empty account rejected", () => expect(() => summarize([item("a", 1, "income", "  ")])).toThrow())
  test("negative amount rejected", () => expect(() => summarize([item("a", -1)])).toThrow())
  test("fraction rejected", () => expect(() => summarize([item("a", 1.5)])).toThrow())
  test("NaN rejected", () => expect(() => summarize([item("a", NaN)])).toThrow())
  test("infinity rejected", () => expect(() => summarize([item("a", Infinity)])).toThrow())
  test("input is immutable", () => { const input = Object.freeze([Object.freeze(item("a", 50)), Object.freeze(item("b", 20, "expense"))]); expect(summarize(input)[0].balance).toBe(30) })
  test("one thousand rows", () => { const input = Array.from({ length: 1000 }, (_, i) => item(String(i), i % 2 ? 3 : 5, i % 2 ? "expense" : "income")); expect(summarize(input)[0]).toEqual({ account: "cash", income: 2500, expense: 1500, balance: 1000, count: 1000 }) })
})
`,
  },
  {
    name: "stock-reducer",
    marker: "STOCK_LUNA_FINISHED",
    task: "实现库存事件归并器：初始库存与入库/出库事件产生按SKU排序的新快照；不能出现负库存；事件ID必须唯一；库存和数量必须是非负安全整数（事件数量须大于零）；拒绝空SKU；保留初始零库存SKU；不修改输入。",
    source: `export type Movement = { id: string; sku: string; direction: "in" | "out"; quantity: number }
export function reduceStock(initial: Readonly<Record<string, number>>, events: readonly Movement[]): { sku: string; quantity: number }[] {
  throw new Error("TODO: implement stock reducer")
}
`,
    tests: `import { describe, expect, test } from "bun:test"
import { reduceStock, type Movement } from "./src/index"
const movement = (id: string, quantity: number, direction: "in" | "out" = "in", sku = "book"): Movement => ({ id, sku, direction, quantity })
describe("stock reducer contract", () => {
  test("empty", () => expect(reduceStock({}, [])).toEqual([]))
  test("retains initial zero", () => expect(reduceStock({ book: 0 }, [])).toEqual([{ sku: "book", quantity: 0 }]))
  test("new SKU inbound", () => expect(reduceStock({}, [movement("a", 4)])).toEqual([{ sku: "book", quantity: 4 }]))
  test("outbound", () => expect(reduceStock({ book: 7 }, [movement("a", 3, "out")])[0].quantity).toBe(4))
  test("ordered events", () => expect(reduceStock({}, [movement("a", 7), movement("b", 3, "out")])[0].quantity).toBe(4))
  test("rejects temporary underflow", () => expect(() => reduceStock({}, [movement("a", 1, "out"), movement("b", 5)])).toThrow())
  test("sorts SKU", () => expect(reduceStock({ z: 1, a: 2 }, []).map(x => x.sku)).toEqual(["a", "z"]))
  test("duplicate event", () => expect(() => reduceStock({}, [movement("dup", 1), movement("dup", 2)])).toThrow())
  test("empty SKU", () => expect(() => reduceStock({}, [movement("a", 1, "in", " ")])).toThrow())
  test("zero event rejected", () => expect(() => reduceStock({}, [movement("a", 0)])).toThrow())
  test("negative event rejected", () => expect(() => reduceStock({}, [movement("a", -1)])).toThrow())
  test("fraction rejected", () => expect(() => reduceStock({}, [movement("a", 1.2)])).toThrow())
  test("NaN rejected", () => expect(() => reduceStock({}, [movement("a", NaN)])).toThrow())
  test("negative initial rejected", () => expect(() => reduceStock({ book: -1 }, [])).toThrow())
  test("safe integer overflow rejected", () => expect(() => reduceStock({ book: Number.MAX_SAFE_INTEGER }, [movement("a", 1)])).toThrow())
  test("immutable inputs", () => { const initial = Object.freeze({ book: 3 }); const events = Object.freeze([Object.freeze(movement("a", 2))]); expect(reduceStock(initial, events)[0].quantity).toBe(5) })
  test("large interleaved stream", () => { const events = Array.from({ length: 800 }, (_, i) => movement(String(i), 1, i % 2 ? "out" : "in")); expect(reduceStock({}, events)[0].quantity).toBe(0) })
})
`,
  },
  {
    name: "csv-records",
    marker: "CSV_LUNA_FINISHED",
    task: "实现无外部依赖的CSV解析与序列化：支持逗号、LF/CRLF、双引号转义、带引号的换行字段、空字段和Unicode；parseCsv空字符串返回空数组，末尾单个换行不增加空行；拒绝未闭合引号、未加引号字段里的引号、闭合引号后非分隔符内容。stringifyCsv不输出末尾换行，必要时加引号，并且可往返。",
    source: `export function parseCsv(text: string): string[][] {
  throw new Error("TODO: implement CSV parser")
}
export function stringifyCsv(rows: readonly (readonly string[])[]): string {
  throw new Error("TODO: implement CSV writer")
}
`,
    tests: `import { describe, expect, test } from "bun:test"
import { parseCsv, stringifyCsv } from "./src/index"
describe("CSV contract", () => {
  test("empty input", () => expect(parseCsv("")).toEqual([]))
  test("simple row", () => expect(parseCsv("a,b,c")).toEqual([["a", "b", "c"]]))
  test("empty fields", () => expect(parseCsv(",x,")).toEqual([["", "x", ""]]))
  test("LF rows", () => expect(parseCsv("a,b\\nc,d")).toEqual([["a", "b"], ["c", "d"]]))
  test("CRLF rows", () => expect(parseCsv("a,b\\r\\nc,d\\r\\n")).toEqual([["a", "b"], ["c", "d"]]))
  test("quoted comma", () => expect(parseCsv('"a,b",c')).toEqual([["a,b", "c"]]))
  test("escaped quote", () => expect(parseCsv('"say ""hi""",x')).toEqual([['say "hi"', "x"]]))
  test("quoted newline", () => expect(parseCsv('"a\\nb",c')).toEqual([["a\\nb", "c"]]))
  test("quoted empty field", () => expect(parseCsv('""')).toEqual([[""]]))
  test("retains spaces", () => expect(parseCsv(" a , b ")).toEqual([[" a ", " b "]]))
  test("Unicode", () => expect(parseCsv("中文,🙂")).toEqual([["中文", "🙂"]]))
  test("unterminated quote", () => expect(() => parseCsv('"a')).toThrow())
  test("quote inside bare field", () => expect(() => parseCsv('a"b')).toThrow())
  test("trailing garbage", () => expect(() => parseCsv('"a"x,b')).toThrow())
  test("empty output", () => expect(stringifyCsv([])).toBe(""))
  test("simple output", () => expect(stringifyCsv([["a", "b"], ["c", "d"]])).toBe("a,b\\nc,d"))
  test("round trip", () => { const rows = [["a,b", 'say "hi"', "多行\\n内容", ""], ["中文", "🙂", "x", "y"]]; expect(parseCsv(stringifyCsv(rows))).toEqual(rows) })
  test("one thousand rows", () => { const rows = Array.from({ length: 1000 }, (_, i) => [String(i), "field," + i, '"quoted"']); expect(parseCsv(stringifyCsv(rows))).toEqual(rows) })
})
`,
  },
] as const
