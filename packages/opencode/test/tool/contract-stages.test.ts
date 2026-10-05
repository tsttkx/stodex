import {expect,test} from "bun:test"
import {schemaWorkflowGraph} from "../../script/fixtures/workflow-benchmark/schema-graph"
import {contractStageGraph,schemaStageSteps} from "../../script/fixtures/workflow-benchmark/contract-stages"
import {regressionVerificationSteps} from "../../script/fixtures/workflow-benchmark/verification-plan"
import {counterexampleStep} from "../../script/fixtures/workflow-benchmark/counterexample-plan"

test("delivery units preserve all outputs and full review with a real dependency", () => {
  const original=schemaWorkflowGraph(false)
  original.tasks[0]!.outputs!.push("app/test/contract.test.ts")
  const before=JSON.stringify(original)
  const result=contractStageGraph(original)
  expect(JSON.stringify(original)).toBe(before)
  expect(result.tasks.map(task=>task.id)).toEqual(["schema","assembly"])
  expect(result.tasks.map(task=>task.review_mode)).toEqual(["full","full"])
  expect(result.tasks[1]!.dependencies).toEqual(["schema"])
  expect(result.tasks[0]!.outputs).toHaveLength(8)
  expect(result.tasks.flatMap(task=>task.outputs!).sort()).toEqual([...original.tasks[0]!.outputs!].sort())
  expect(result.tasks[1]!.outputs!.some(file=>result.tasks[0]!.outputs!.includes(file))).toBe(false)
  expect(result.tasks[1]!.constraints).toEqual(original.tasks[0]!.constraints)
  expect(result.tasks[1]!.acceptance_criteria).toEqual(original.tasks[0]!.acceptance_criteria)
  expect(schemaStageSteps.map(step=>step.name)).toEqual(["api","schema-types","schema-tests","schema-metadata"])
  expect([...regressionVerificationSteps,counterexampleStep]).toHaveLength(8)
})

test("stage adaptation refuses an incomplete contract or a different graph", () => {
  expect(()=>contractStageGraph(schemaWorkflowGraph(false))).toThrow()
  expect(()=>contractStageGraph(schemaWorkflowGraph(true))).toThrow()
})
