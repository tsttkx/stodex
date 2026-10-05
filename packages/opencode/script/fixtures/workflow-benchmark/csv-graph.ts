import type { TaskGraph } from "../../../src/tool/coordinator-state"

export const csvWorkflowGraph: TaskGraph = {
  tasks: [
    {
      id: "parse",
      type: "code",
      title: "CSV parser",
      phase: 1,
      outputs: ["app/src/parse.ts", "app/test/parse.test.ts"],
      description:
        "实现 app/src/parse.ts，导出同步 parseStockCSV(csv: string): Array<{sku:string, available:number}>。CSV 首行必须精确为 sku,available（不允许给表头加引号）；支持 LF/CRLF、双引号字段内逗号/换行及双引号转义、末尾单个换行。拒绝未闭合引号、关闭引号后多余字符、未引用字段中的引号、字段数错误、空 sku、重复 sku。available 仅接受十进制数字组成的非负安全整数（接受前导零，不接受小数、负数、指数形式）。仅表头返回空数组。不能修改 scaffold，不能安装依赖或联网。补充并运行实际单元测试。",
      acceptance_criteria: [
        "导出指定纯函数",
        "完整处理引用、换行及转义",
        "所有规定的非法格式和数值均抛错，重复 SKU 抛错",
        "真实测试覆盖正确和负向场景",
      ],
      verification_mode: "executable_check",
      review_mode: "full",
      constraints: { workdir: "app", verifiers: ["bun test test/parse.test.ts"], retry_budget: 2 },
    },
    {
      id: "import",
      type: "code",
      title: "Atomic stock import",
      phase: 1,
      dependencies: ["parse"],
      outputs: ["app/src/inventory.ts", "app/test/inventory.test.ts"],
      description:
        "实现 app/src/inventory.ts，导出同步 importStock(db, csv): {inserted:number, updated:number}。复用已有 database.ts 的 stock schema 和 parse.ts 的 parseStockCSV(csv): Array<{sku:string,available:number}>，不能重写解析器或修改上游产物。先验证全部行，再在一个 SQLite 事务中插入/更新 stock；统计实际新增/更新行数，保留未出现在 CSV 中的已有库存。任何格式/验证错误或数据库执行失败，整个批次回滚，包括之前插入和更新的行。仅表头返回零计数。测试应注入数据库失败验证回滚，检查幂等重复导入、已有数据保留和返回计数。禁止修改 scaffold、安装依赖、联网。",
      acceptance_criteria: [
        "复用已验收解析器与数据库",
        "完整批次原子 upsert；inserted 是输入中数据库原本不存在的 SKU 数；updated 是输入中数据库原本已存在的 SKU 数，即使 available 数值相同也计为更新。因此相同 CSV 重复导入时 inserted=0、updated=CSV 数据行数。",
        "正确计数且保留无关库存",
        "真实测试验证数据库失败回滚和解析失败不修改数据",
      ],
      verification_mode: "executable_check",
      review_mode: "full",
      constraints: { workdir: "app", verifiers: ["bun test test/inventory.test.ts"], retry_budget: 2 },
    },
    {
      id: "preview",
      type: "code",
      title: "Import preview",
      phase: 1,
      dependencies: ["import"],
      outputs: ["app/src/preview.ts", "app/test/preview.test.ts"],
      description:
        "实现 app/src/preview.ts，导出同步 previewImport(csv: string, initial: Array<{sku:string,available:number}>): {counts:{inserted:number,updated:number},rows:Array<{sku:string,available:number}>}。使用既有 createDatabase() 创建独立内存数据库，把有效 initial 行插入 stock，再调用已验收 importStock(db,csv)。initial 由调用者保证 SKU 唯一非空、available 为非负安全整数。返回真实导入计数和按 sku 二进制升序排列的最终库存行，禁止用另一个解析器或内存算法代替既有实现。无论成功失败均关闭自建数据库。异常原样传递，不返回虚假成功。连续调用必须互相隔离，不修改传入 initial 数组。补充真正集成测试并运行全部测试。不可修改上游或 scaffold，不安装依赖或联网。",
      acceptance_criteria: [
        "连接已验收的 SQLite、解析与原子导入 API",
        "计数和排序正确，保留未导入库存",
        "异常传播、调用隔离和输入数组不变",
        "全项目真实测试通过",
      ],
      verification_mode: "executable_check",
      review_mode: "full",
      constraints: { workdir: "app", verifiers: ["bun test"], retry_budget: 2 },
    },
  ],
}

export const previewAcceptance = `
const { previewImport } = await import(process.argv[2] + '/app/src/preview.ts')
const initial = [{sku:'old',available:5},{sku:'untouched',available:8}]
const initialJSON = JSON.stringify(initial)
assert.deepEqual(previewImport('sku,available\\nold,7\\nfresh,2',initial), {
  counts:{inserted:1,updated:1}, rows:[{sku:'fresh',available:2},{sku:'old',available:7},{sku:'untouched',available:8}]
})
assert.equal(JSON.stringify(initial),initialJSON)
assert.deepEqual(previewImport('sku,available\\n',[]), {counts:{inserted:0,updated:0},rows:[]})
assert.throws(() => previewImport('sku,available\\nold,-2',initial))
assert.deepEqual(previewImport('sku,available\\n',initial), {counts:{inserted:0,updated:0},rows:initial})
console.log('PASS: complete parser/import/preview graph, isolated calls, ordering and error propagation')
`
