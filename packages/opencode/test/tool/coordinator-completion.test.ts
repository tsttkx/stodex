import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { checkCompletion, loadCompletionPlan } from "../../src/tool/coordinator-completion"
import { tmpdir } from "../fixture/fixture"
import { counterexampleCheckCLI, counterexampleStep } from "../../script/fixtures/workflow-benchmark/counterexample-plan"
import {
  createCoordinatorExecution, writeTaskGraph, readTaskRuntime, issueTaskDispatch, observeTaskDispatch,
  commitTaskArtifact, setTaskCompleted, writeTaskRuntime, claimCoordinatorOutbox, completeCoordinatorOutbox, taskSpecHash,
} from "../../src/tool/coordinator-state"

test("real counterexample command rejects missing coverage, accepts repair and invalidates old input receipts", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path, "missing")
  const missing = await invoke(input.plan.workdir)
  expect(missing.part.state.metadata.exit).toBe(1)
  expect(await checkCompletion(input.plan, [missing.message])).toMatchObject({ok:false,reason:"check_failed"})
  const failed = await Bun.file(JSON.parse(missing.part.state.output).evidence).json()
  expect(failed.steps.map((step: {name:string}) => step.name)).toEqual(["tests","counterexamples"])
  expect(failed.steps[1].command.slice(1)).toEqual(counterexampleStep.args)
  expect(failed.steps[1].commandExitCode).toBe(1)
  const testFile = path.join(input.plan.workdir,"test/contract.test.ts")
  await Bun.write(testFile,(await Bun.file(testFile).text()).replace("const rejected=[]", "const rejected=[-1,0,1.5]"))
  const repaired = await invoke(input.plan.workdir)
  expect(repaired.part.state.metadata.exit).toBe(0)
  expect(await checkCompletion(input.plan,[missing.message,repaired.message])).toEqual({ok:true})
  const passed = await Bun.file(JSON.parse(repaired.part.state.output).evidence).json()
  expect(passed.steps[1].commandExitCode).toBe(0)
  expect(passed.steps[1].sourceUnchanged).toBe(true)
  expect(passed.steps[1].inputSHA256).toBe(passed.steps[0].inputSHA256)
  const coverage = await Bun.file(passed.steps[1].coverage).json()
  expect(coverage.results.map((result:{status:string})=>result.status)).toEqual(["detected","detected","detected"])
  await Bun.write(testFile,(await Bun.file(testFile).text()).replace("const rejected=[-1,0,1.5]","const rejected=[]"))
  expect(await checkCompletion(input.plan,[repaired.message])).toMatchObject({ok:false,reason:"inputs_changed"})
},30_000)

test("counterexample plan retains a failed earlier step and marks the final command unstarted", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path,"covered")
  await Bun.write(path.join(input.plan.workdir,"value.ts"),"export const value = 8")
  const invocation = await invoke(input.plan.workdir)
  const receipt = await Bun.file(JSON.parse(invocation.part.state.output).evidence).json()
  expect(invocation.part.state.metadata.exit).toBe(1)
  expect(receipt.steps.map((step:{name:string})=>step.name)).toEqual(["tests"])
  expect(receipt.notRun).toEqual(["counterexamples"])
  expect(await checkCompletion(input.plan,[invocation.message])).toMatchObject({ok:false,reason:"check_failed"})
})

test("a broken counterexample command cannot turn exit zero into a successful plan", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path,"covered")
  await Bun.write(path.join(input.plan.workdir,"support/check-counterexamples.ts"),"console.log('not a verification receipt')")
  const invocation = await invoke(input.plan.workdir)
  const receipt = await Bun.file(JSON.parse(invocation.part.state.output).evidence).json()
  expect(invocation.part.state.metadata.exit).toBe(1)
  expect(receipt.passed).toBe(false)
  expect(receipt.steps[1].commandExitCode).toBe(0)
  expect(receipt.steps[1].status).toBe("invalid_evidence")
  expect(receipt.steps[1].evidenceError).toBeString()
})

test("requires the actual full verifier invocation instead of a completion claim or generic successful command", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  expect(await checkCompletion(input.plan, [])).toMatchObject({ ok: false, reason: "not_executed" })
  const invocation = await invoke(input.plan.workdir)
  expect(await checkCompletion(input.plan, [invocation.message])).toEqual({ ok: true })
  invocation.part.state.input.command = "bun --version"
  invocation.part.state.metadata.executedCommand = "bun --version"
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ ok: false, reason: "not_executed" })
})

test("a passing receipt becomes stale after submitted inputs change", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const invocation = await invoke(input.plan.workdir)
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 8")
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ ok: false, reason: "inputs_changed" })
})

test("real compound verification supersedes an older failure without another unchanged-input run", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  await Bun.write(path.join(input.plan.workdir, "package.json"), JSON.stringify({scripts:{typecheck:"bun --version"}}))
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 8")
  const failed = await invoke(input.plan.workdir)
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 7")
  const compound = await invoke(input.plan.workdir, "bun run typecheck; bun test value.test.ts; bun support/verify.ts")
  expect(compound.part.state.metadata.exit).toBe(0)
  expect(compound.part.state.output.trim().split(/\r?\n/).length).toBeGreaterThan(1)
  expect(await checkCompletion(input.plan, [failed.message, compound.message])).toEqual({ok:true})
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 8")
  const latest = await invoke(input.plan.workdir, "bun test value.test.ts; bun support/verify.ts")
  expect(latest.part.state.metadata.exit).not.toBe(0)
  expect(await checkCompletion(input.plan, [compound.message, latest.message])).toMatchObject({ok:false,reason:"check_failed"})
}, 30_000)

test("unsupported shell syntax cannot certify a receipt or resurrect an older successful invocation", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const earlier = await invoke(input.plan.workdir)
  const later = await invoke(input.plan.workdir)
  for (const command of [
    'echo "bun support/verify.ts"',
    'bun test; echo "bun support/verify.ts"',
    'bun test; # bun support/verify.ts',
    'bun test; bun support/verify.ts; bun run mutate',
    'bun test; bun support/verify.ts > saved.json',
    'bun test | bun support/verify.ts',
    'bun test && bun support/verify.ts',
    'bun test || bun support/verify.ts',
    'cd somewhere; bun support/verify.ts',
    '$env:MODE="skip"; bun support/verify.ts',
    'function bun { }; bun support/verify.ts',
    'if ($false) { bun support/verify.ts }',
    'bun run "typecheck; bun support/verify.ts"',
    'bun test $(echo skipped); bun support/verify.ts',
    'bun test `echo skipped`; bun support/verify.ts',
    'bun test\nbun support/verify.ts',
    'bun test;; bun support/verify.ts',
    'bun support/verify.ts; bun support/verify.ts',
  ]) {
    later.part.state.input.command = command
    later.part.state.metadata.executedCommand = command
    expect(await checkCompletion(input.plan, [earlier.message, later.message])).toMatchObject({ok:false,reason:"unsupported_invocation"})
  }
})

test("compound output must end in the actual receipt and still satisfy revision, path and plan gates", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const invocation = await invoke(input.plan.workdir, "bun test value.test.ts; bun support/verify.ts")
  const output = invocation.part.state.output
  expect(await checkCompletion(input.plan, [invocation.message])).toEqual({ok:true})
  const shell = invocation.part.state.metadata.shell
  for (const unsupported of ["cmd", "unknown", ""]) {
    invocation.part.state.metadata.shell = unsupported
    expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ok:false,reason:"unsupported_invocation"})
  }
  invocation.part.state.metadata.shell = shell
  invocation.part.state.output = output + "\ncompleted"
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ok:false,reason:"receipt_unreadable"})
  invocation.part.state.output = output
  const receipt = JSON.parse(output.trim().split(/\r?\n/).at(-1)!)
  invocation.part.state.output = JSON.stringify({...receipt,evidence:path.join(dir.path,"plan.json")})
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ok:false,reason:"receipt_missing"})
  invocation.part.state.output = output
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 8")
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({ok:false,reason:"inputs_changed"})
})

test("later failed verification is not hidden by an earlier passing invocation", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const earlier = await invoke(input.plan.workdir)
  await Bun.write(path.join(input.plan.workdir, "value.ts"), "export const value = 8")
  const latest = await invoke(input.plan.workdir)
  expect(latest.part.state.metadata.exit).not.toBe(0)
  expect(await checkCompletion(input.plan, [earlier.message, latest.message])).toMatchObject({
    ok: false,
    reason: "check_failed",
  })
})

test("changed immutable verification code cannot certify a submission", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const invocation = await invoke(input.plan.workdir)
  await Bun.write(path.join(input.plan.workdir, "support/verify.ts"), "console.log('passed')")
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({
    ok: false,
    reason: "verifier_changed",
  })
})

test("receipt must cover every registered step, matching commands and unchanged source", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const invocation = await invoke(input.plan.workdir)
  const file = JSON.parse(invocation.part.state.output).evidence
  const receipt: { passed: boolean; sameInputRevision: boolean; notRun: string[]; steps: Array<Record<string, unknown>> } = await Bun.file(file).json()
  for (const change of [
    { ...receipt, steps: [] },
    { ...receipt, notRun: ["test"] },
    { ...receipt, sameInputRevision: false },
    { ...receipt, steps: receipt.steps.map((step) => ({ ...step, command: ["bun", "--version"] })) },
    { ...receipt, steps: receipt.steps.map((step) => ({ ...step, sourceUnchanged: false })) },
    { ...receipt, steps: receipt.steps.map((step) => ({ ...step, signalCode: "SIGTERM" })) },
  ]) {
    await Bun.write(file, JSON.stringify(change))
    expect((await checkCompletion(input.plan, [invocation.message])).ok).toBe(false)
  }
  await Bun.write(file, "not json")
  expect(await checkCompletion(input.plan, [invocation.message])).toMatchObject({
    ok: false,
    reason: "receipt_unreadable",
  })
})

test("completion plans apply only to their execution and task", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  expect(
    await loadCompletionPlan(input.file, { executionID: "other", taskID: "database", project: dir.path }),
  ).toBeUndefined()
  expect(
    await loadCompletionPlan(input.file, { executionID: "execution", taskID: "other", project: dir.path }),
  ).toBeUndefined()
  await expect(
    loadCompletionPlan(input.file, {
      executionID: "execution",
      taskID: "database",
      specHash: "changed",
      project: dir.path,
    }),
  ).rejects.toThrow("another task revision")
  await expect(
    loadCompletionPlan(input.file, {
      executionID: "execution",
      taskID: "database",
      specHash: "revision",
      project: input.plan.workdir,
    }),
  ).rejects.toThrow("another project")
})

test("declared shell budgets are finite and bounded without changing legacy plans", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const scope = {executionID:"execution",taskID:"database",specHash:"revision",project:dir.path}
  expect((await loadCompletionPlan(input.file,scope))?.timeoutMs).toBeUndefined()
  for (const timeoutMs of [0,-1,1.5,600_001]) {
    await Bun.write(input.file,JSON.stringify({...input.plan,timeoutMs}))
    await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("finite ten-minute tool limit")
  }
  await Bun.write(input.file,JSON.stringify({...input.plan,timeoutMs:300_000}))
  expect((await loadCompletionPlan(input.file,scope))?.timeoutMs).toBe(300_000)
})

test("multiple completion plans bind each task and reject ambiguous entries", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const plans = [input.plan, {...input.plan,taskID:"assembly",specHash:"assembly-revision",command:"bun support/verify-assembly.ts"}]
  await Bun.write(input.file,JSON.stringify(plans))
  expect(await loadCompletionPlan(input.file,{executionID:"execution",taskID:"database",specHash:"revision",project:dir.path})).toEqual(input.plan)
  expect((await loadCompletionPlan(input.file,{executionID:"execution",taskID:"assembly",specHash:"assembly-revision",project:dir.path}))?.command).toBe("bun support/verify-assembly.ts")
  expect(await loadCompletionPlan(input.file,{executionID:"execution",taskID:"absent",project:dir.path})).toBeUndefined()
  await expect(loadCompletionPlan(input.file,{executionID:"execution",taskID:"assembly",specHash:"revision",project:dir.path})).rejects.toThrow("another task revision")
  await Bun.write(input.file,JSON.stringify([...plans,{...input.plan,specHash:"other-revision"}]))
  await expect(loadCompletionPlan(input.file,{executionID:"execution",taskID:"database",specHash:"revision",project:dir.path})).rejects.toThrow("unique execution/task bindings")
  await Bun.write(input.file,"[]")
  await expect(loadCompletionPlan(input.file,{executionID:"execution",taskID:"database",specHash:"revision",project:dir.path})).rejects.toThrow("unique execution/task bindings")
})

test("task input scopes are registered against every output and immutable input, and current receipts remain binding", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const execution = createCoordinatorExecution({ project_directory: dir.path, session_id: "scope-control", mode: "ensure" })
  const graph = { tasks: [
    { id: "database", type: "code", title: "Unit", outputs: ["app/value.ts", "app/value.test.ts"], review_mode: "full" as const },
    { id: "other", type: "code", title: "Other", outputs: ["app/other.test.ts"], review_mode: "full" as const },
  ] }
  writeTaskGraph(execution, graph)
  const app = input.plan.workdir
  await Bun.write(path.join(app, "support/input-scope.ts"), Bun.file(path.join(import.meta.dir, "../../src/tool/coordinator-input-scope.ts")))
  const files = [...input.plan.immutable.map(entry => entry.file), "support/input-scope.ts", "support/verification-scopes.json", "value.ts", "value.test.ts"].sort()
  const inputScope = { files, allowed: [...files, "other.test.ts"].sort() }
  await Bun.write(path.join(app, "support/verification-scopes.json"), JSON.stringify({ database: inputScope }))
  await Bun.write(path.join(app, "support/verify.ts"), `import {runVerificationPlan} from './verification-plan'; import {readVerificationScope} from './input-scope'; const app=import.meta.dir+'/..'; const result=await runVerificationPlan(app,${JSON.stringify(path.join(dir.path, "artifacts/task/scratch"))},${JSON.stringify(input.plan.steps.map(step => ({ ...step, timeoutMs: 10000 })))},await readVerificationScope(app,'database')); console.log(JSON.stringify(result));process.exitCode=result.exitCode;`)
  const immutable = await Promise.all(files.filter(file => file.startsWith("support/")).map(async file => ({ file, sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(path.join(app, file)).arrayBuffer()).digest("hex") })))
  const plan = { ...input.plan, executionID: execution.id, specHash: taskSpecHash(graph.tasks[0]!), immutable, inputScope }
  const scope = { executionID: execution.id, taskID: "database", specHash: plan.specHash, project: dir.path }
  await Bun.write(input.file, JSON.stringify(plan))
  const loaded = await loadCompletionPlan(input.file, scope)
  expect(loaded?.inputScope).toEqual(inputScope)
  for (const changes of [
    { ...inputScope, files: inputScope.files.filter(file => file !== "value.test.ts") },
    { ...inputScope, allowed: [...inputScope.allowed, "undeclared.ts"] },
  ]) {
    await Bun.write(input.file, JSON.stringify({ ...plan, inputScope: changes }))
    await expect(loadCompletionPlan(input.file, scope)).rejects.toThrow("Scope")
  }
  await Bun.write(input.file, JSON.stringify(plan))
  await Bun.write(path.join(app, "other.test.ts"), "throw new Error('unfinished sibling')")
  const invocation = await invoke(app)
  expect(invocation.part.state.metadata.exit).toBe(0)
  expect(await checkCompletion(loaded!, [invocation.message])).toEqual({ ok: true })
  await Bun.write(path.join(app, "other.test.ts"), "throw new Error('sibling changed')")
  expect(await checkCompletion(loaded!, [invocation.message])).toEqual({ ok: true })
  const whole = Bun.spawn([process.execPath, "test"], { cwd: app, stdout: "ignore", stderr: "ignore" })
  expect(await whole.exited).not.toBe(0)
  await Bun.write(path.join(app, "value.ts"), "export const value = 8")
  expect(await checkCompletion(loaded!, [invocation.message])).toMatchObject({ ok: false, reason: "inputs_changed" })
  await Bun.write(path.join(app, "value.ts"), "export const value = 7")
  await Bun.write(path.join(app, "undeclared.ts"), "export const hidden = 1")
  expect(await checkCompletion(loaded!, [invocation.message])).toMatchObject({ ok: false, reason: "inputs_unreadable" })
}, 30000)

test("accepted upstream inputs are bound to the actual committed manifest, not just a completed label", async () => {
  await using dir = await tmpdir()
  const input = await prepare(dir.path)
  const execution=createCoordinatorExecution({project_directory:dir.path,session_id:"upstream-control",mode:"ensure"})
  const graph={tasks:[
    {id:"upstream",type:"code",title:"Upstream",outputs:["app/value.ts"],review_mode:"full" as const},
    {id:"database",type:"code",title:"Assembly",outputs:["app/result.ts","app/value.test.ts"],dependencies:["upstream"],review_mode:"full" as const},
  ]}
  writeTaskGraph(execution,graph)
  const runtime=readTaskRuntime(execution,graph)
  const task=runtime.tasks.upstream!
  await Bun.write(path.join(input.plan.workdir,"result.ts"),"export const result=true")
  const selected=[...input.plan.immutable.map(entry=>entry.file),"value.ts","value.test.ts","result.ts"].sort()
  const plan={...input.plan,executionID:execution.id,specHash:taskSpecHash(graph.tasks[1]!),upstream:["upstream"],inputScope:{files:selected,allowed:selected}}
  const scope={executionID:execution.id,taskID:"database",specHash:plan.specHash,project:dir.path}
  await Bun.write(input.file,JSON.stringify(plan))
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("has not completed acceptance")
  await Bun.write(input.file,JSON.stringify({...plan,upstream:[]}))
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("every task dependency")
  await Bun.write(input.file,JSON.stringify({...plan,inputScope:{...plan.inputScope,files:selected.filter(file=>file!=="value.ts")}}))
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("every immutable helper, task output and dependency output")
  await Bun.write(input.file,JSON.stringify(plan))
  issueTaskDispatch(execution.id,"upstream",task,"worker")
  observeTaskDispatch(task,"producer",Date.now())
  commitTaskArtifact(task,"producer")
  task.artifact_spec_hash=taskSpecHash(graph.tasks[0]!)
  issueTaskDispatch(execution.id,"upstream",task,"reviewer")
  observeTaskDispatch(task,"independent-review",Date.now())
  setTaskCompleted(task)
  writeTaskRuntime(execution,runtime)
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("manifest is not committed")
  const file=path.join(execution.directory,"artifacts/upstream/attempt-manifest.json")
  const manifest=JSON.stringify({schema_version:4,task_id:"upstream",attempt:task.artifact_revision,worker_job_id:"producer",
    files:[{path:"app/value.ts",sha256:new Bun.CryptoHasher("sha256").update(await Bun.file(path.join(input.plan.workdir,"value.ts")).arrayBuffer()).digest("hex")}],
  })
  await Bun.write(file,manifest)
  writeTaskRuntime(execution,runtime,undefined,{outbox:[{kind:"publish_file",source:file,target:file,task_id:"upstream",artifact_revision:task.artifact_revision!,commit_artifact:true,expected_sha256:new Bun.CryptoHasher("sha256").update(manifest).digest("hex")}]})
  const record=claimCoordinatorOutbox(execution,"test-publication",30_000,["publish_file"])[0]!
  completeCoordinatorOutbox(execution,record,"test-publication")
  const loaded=await loadCompletionPlan(input.file,scope)
  expect(loaded?.immutable.some(entry=>entry.file==="value.ts")).toBe(true)
  const invocation=await invoke(input.plan.workdir)
  expect(await checkCompletion(loaded!,[invocation.message])).toEqual({ok:true})
  await Bun.write(path.join(input.plan.workdir,"value.ts"),"export const value = 8")
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("Accepted upstream input changed")
  expect(await checkCompletion(loaded!,[invocation.message])).toMatchObject({ok:false,reason:"verifier_changed"})
  await Bun.write(path.join(input.plan.workdir,"value.ts"),"export const value = 7")
  await Bun.write(file,manifest+"\n")
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("manifest changed after commitment")
  await Bun.write(file,manifest)
  graph.tasks[0]!.title="Revised upstream contract"
  writeTaskGraph(execution,graph)
  await expect(loadCompletionPlan(input.file,scope)).rejects.toThrow("older contract")
})

async function prepare(root: string, counterexamples?: "covered" | "missing") {
  const app = path.join(root, "app")
  const scratch = path.join(root, "artifacts/task/scratch")
  const evidence = path.join(root, "artifacts/task/evidence")
  await Promise.all([
    mkdir(path.join(app, "node_modules"), { recursive: true }),
    mkdir(scratch, { recursive: true }),
    mkdir(evidence, { recursive: true }),
  ])
  await Bun.write(path.join(app, "value.ts"), "export const value = 7")
  await Bun.write(
    path.join(app, "value.test.ts"),
    'import {test,expect} from "bun:test"; import {value} from "./value"; test("value",()=>expect(value).toBe(7))',
  )
  for (const file of ["verification-workspace.ts", "verification-plan.ts"])
    await Bun.write(
      path.join(app, "support", file),
      Bun.file(path.join(import.meta.dir, "../../script/fixtures/workflow-benchmark", file)),
    )
  const steps = [{ name: "tests", args: ["test"], timeoutMs: 10000 }]
  await Bun.write(
    path.join(app, "support/verify.ts"),
    `import {runVerificationPlan} from "./verification-plan"; const result=await runVerificationPlan(import.meta.dir+"/..",${JSON.stringify(scratch)},${JSON.stringify(steps)}); console.log(JSON.stringify(result)); process.exitCode=result.exitCode`,
  )
  const support = ["verification-workspace.ts", "verification-plan.ts", "verify.ts"]
  if (counterexamples) {
    for (const file of ["counterexample-plan.ts","contract-counterexamples.ts","sql-counterexample.ts"]) {
      await Bun.write(path.join(app,"support",file),Bun.file(path.join(import.meta.dir,"../../script/fixtures/workflow-benchmark",file)))
      support.push(file)
    }
    await Bun.write(path.join(app,"migrations/schema.sql"),"CREATE TABLE item(id TEXT PRIMARY KEY, amount INTEGER CHECK(amount>0 AND amount=CAST(amount AS INTEGER)))")
    await Bun.write(path.join(app,"src/store.ts"),"import {Database} from 'bun:sqlite'; import {readFileSync} from 'node:fs'; export function openDatabase(file:string){const db=new Database(file);db.exec(readFileSync(import.meta.dir+'/../migrations/schema.sql','utf8'));return db;}")
    await Bun.write(path.join(app,"support/contract.ts"),"export const tables=[{name:'item',columns:['id','amount'],primary:['id'],row:{id:'one',amount:1},invalid:[{amount:-1},{amount:0},{amount:1.5}]}]")
    await Bun.write(path.join(app,"support/verification-binding.json"),JSON.stringify({scratch}))
    await Bun.write(path.join(app,"support/check-counterexamples.ts"),counterexampleCheckCLI)
    await Bun.write(path.join(app,"test/contract.test.ts"),`import {test,expect} from 'bun:test'; import {openDatabase} from '../src/store'; const rejected=${counterexamples==="covered"?"[-1,0,1.5]":"[]"}; test('durable migration checks',()=>{const db=openDatabase(':memory:');try{db.run("INSERT INTO item VALUES ('one',1)");expect(db.query('SELECT amount FROM item').get()).toEqual({amount:1});for(const amount of rejected)expect(()=>db.run("UPDATE item SET amount=? WHERE id='one'",[amount])).toThrow();}finally{db.close();}});`)
    await Bun.write(path.join(app,"support/verify.ts"),`import {runCounterexamplePlan} from './counterexample-plan'; const result=await runCounterexamplePlan(import.meta.dir+'/..',${JSON.stringify(scratch)},${JSON.stringify(steps)});console.log(JSON.stringify(result));process.exitCode=result.exitCode;`)
    support.push("contract.ts","verification-binding.json","check-counterexamples.ts")
    steps.push(counterexampleStep)
  }
  const immutable = await Promise.all(
    support.map(async (file) => ({
      file: "support/" + file,
      sha256: new Bun.CryptoHasher("sha256")
        .update(await Bun.file(path.join(app, "support", file)).arrayBuffer())
        .digest("hex"),
    })),
  )
  const file = path.join(root, "completion-plan.json")
  await Bun.write(
    file,
    JSON.stringify({
      executionID: "execution",
      taskID: "database",
      specHash: "revision",
      project: root,
      workdir: app,
      evidence,
      command: "bun support/verify.ts",
      immutable,
      steps,
    }),
  )
  const plan = await loadCompletionPlan(file, {
    executionID: "execution",
    taskID: "database",
    specHash: "revision",
    project: root,
  })
  if (!plan) throw new Error("Expected the registered completion plan")
  return { plan, file }
}

async function invoke(workdir: string, command = "bun support/verify.ts") {
  const started = Date.now()
  const child = Bun.spawn(command === "bun support/verify.ts"
    ? [process.execPath, "support/verify.ts"]
    : process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command + "; exit $LASTEXITCODE"]
      : ["sh", "-c", command], { cwd: workdir, stdout: "pipe", stderr: "pipe" })
  const [output, exit, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
    new Response(child.stderr).text(),
  ])
  const sessionID = SessionID.make(`ses_${crypto.randomUUID()}`)
  const messageID = MessageID.ascending()
  const part = {
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "tool",
    tool: "bash",
    callID: "verify",
    state: {
      status: "completed",
      input: { command, workdir },
      title: "verification",
      output,
      metadata: { exit, cwd: workdir, executedCommand: command, stderr, shell: process.platform === "win32" ? "powershell" : "sh" },
      time: { start: started, end: Date.now() },
    },
  } satisfies SessionV1.ToolPart
  const message = {
    info: {
      id: messageID,
      sessionID,
      parentID: MessageID.ascending(),
      role: "assistant",
      mode: "worker",
      agent: "worker",
      modelID: ModelV2.ID.make("test"),
      providerID: ProviderV2.ID.make("test"),
      path: { cwd: workdir, root: workdir },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: started },
      finish: "tool-calls",
    },
    parts: [part],
  } satisfies SessionV1.WithParts
  return { message, part }
}
