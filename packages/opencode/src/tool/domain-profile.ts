/**
 * DomainProfile —— 领域画像
 *
 * AirCoding 的 coordinator 把「编译 / 测试 / cppcheck / 逐行 Code-to-Design 表」这类
 * C++ 软件工程规则写死在调度引擎里。TechCode 面向编程/AI 教育交付，需要把这些
 * 领域相关的「如何给 Worker 下任务、如何要求 Reviewer 审查、需要什么证据才算完成」
 * 抽象成一个可注入接口，让 coordinator 本身保持领域无关（只管 DAG 调度 + 状态机）。
 *
 * 通用逻辑（降级关键词检测、DAG 入度调度、状态转换）不进这里，留在 coordinator。
 * 只有「随领域变化」的部分才定义为 profile 方法。
 */

/** 任务图中的单个任务节点（与 coordinator 的 TaskGraphTask 对齐的最小子集）。 */
export interface ProfileTask {
  id: string
  type: string
  title: string
  description?: string
  acceptance_criteria?: string[]
  scope?: {
    expected_files?: string[]
    denied_paths?: string[]
    preserved_paths?: string[]
  }
  verification?: {
    commands?: string[]
    required?: boolean
    evidence_types?: string[]
  }
  constraints?: {
    retry_budget?: number
  }
  retry_count?: number
}

/** Worker 完成后，profile 对其产出做证据门禁的结果。 */
export interface EvidenceGateResult {
  /** 证据齐全、可进入审查。 */
  ok: boolean
  /** ok=false 时，退回 Worker 补证据用的提示词。 */
  reworkPrompt?: string
  /** 供调度器日志/元数据展示的简短原因。 */
  reason?: string
}

/** Reviewer 报告的合格性门禁结果。 */
export interface ReviewGateResult {
  /** 报告合格、可采纳其结论。 */
  ok: boolean
  /** ok=false 时，退回 Reviewer 重审用的提示词。 */
  reReviewPrompt?: string
  reason?: string
}

export interface DomainProfile {
  /** 画像标识，用于日志与状态落盘。 */
  readonly id: string

  /** 给 Worker 下达生产任务的提示词（替代 C++ 版「编译+测试+cppcheck」）。 */
  buildWorkerPrompt(task: ProfileTask): string

  /** 给 Reviewer 下达审查任务的提示词（替代 C++ 版逐行 Code-to-Design 表）。 */
  buildReviewPrompt(task: ProfileTask, workerResultRef: string): string

  /** 给返工/调试任务下达的提示词。 */
  buildReworkPrompt(task: ProfileTask, errorInfo: string): string

  /** Worker 产出的证据门禁（替代 has_cppcheck）。 */
  checkWorkerEvidence(task: ProfileTask, outputText: string): EvidenceGateResult

  /** Reviewer 报告的合格性门禁（替代 hasCodeToDesignTable / 表面证据检测）。 */
  checkReviewReport(task: ProfileTask, reportText: string): ReviewGateResult
}

// ────────────────────────────────────────────────────────────────────────────
// 教育版画像
// ────────────────────────────────────────────────────────────────────────────

/**
 * 编程/AI 教育交付画像。
 *
 * 核心差异（相对 C++ 软件工程）：
 * - 「完成」不是编译通过，而是「资产被独立复核过」——题目要有独立 Solver 反向验题，
 *   材料要对齐能力点/考纲。
 * - Reviewer 不做 Code-to-Design 逐行对照，而做「能力点 ↔ 考纲」对照表。
 * - 证据类型是「独立验题 / 原创性检查」而非「cppcheck / build log」。
 */
export const educationProfile: DomainProfile = {
  id: "education",

  buildWorkerPrompt(task) {
    const lines: string[] = []
    lines.push(`## 生产任务：${task.title}`)
    lines.push(`资产类型：${task.type}`)
    lines.push("")
    if (task.description) {
      lines.push("### 说明")
      lines.push(task.description)
      lines.push("")
    }
    if (task.acceptance_criteria?.length) {
      lines.push("### 验收标准")
      for (const c of task.acceptance_criteria) lines.push(`- ${c}`)
      lines.push("")
    }
    lines.push("### 完成要求（教育资产）")
    lines.push("- 内容必须对齐指定的学段、难度与能力点，不得超纲或降级为「简单/中等/困难」的主观标签")
    lines.push("- 题目类资产：必须附【独立求解验题】记录——由你独立再解一遍，给出答案、解析与判断（唯一解/多解/条件不足/歧义）")
    lines.push("- 必须附【原创性说明】：确认未照抄任何原题，列出与常见题的关键差异")
    lines.push("- 产出为结构化资产，标注 source_refs / standard_refs / competency_ids")
    return lines.join("\n")
  },

  buildReviewPrompt(task, workerResultRef) {
    return [
      `## 教育资产审查：${task.title}`,
      "",
      "请对 Worker 产出做三层审查（能力点对照 → 事实/标准核查 → 独立验题复核），",
      "并输出完整报告，缺少「能力点↔考纲对照表」= 无效审查，将被退回重审。",
      "",
      "### Worker 结果引用",
      workerResultRef.slice(0, 3000),
      "",
      "### 审查输出要求",
      "一、能力点↔考纲对照表（表格，每个考查点一行）",
      "   | # | 考查点 | 能力点(competency_id) | 考纲/标准依据(standard_ref) | 匹配状态 | 说明 |",
      "   匹配状态：✅匹配 / ⚠️偏差 / ❌缺失 / 🚫超纲",
      "二、事实与标准核查（术语、事实、时效性、学段适配、难度是否与设计一致）",
      "三、独立验题复核（重解题目，核对答案唯一性、有无多解/条件不足/歧义/答案泄漏）",
      "四、原创性核查（与常见题的相似度，是否涉嫌照抄原题）",
      "五、问题列表（FAIL 时：[严重程度] 问题 — 资产位置 — 依据）",
      "",
      "### 禁止的判定依据",
      "禁止仅凭「格式正确」「看起来对」「有答案」判定 PASS，必须逐条对照能力点与考纲。",
      "",
      "### 审查结论",
      "审查结论：PASS / FAIL",
    ].join("\n")
  },

  buildReworkPrompt(task, errorInfo) {
    return [
      `## 返工任务：${task.title}`,
      "",
      "### 上一轮问题",
      errorInfo.slice(0, 2000),
      "",
      "### 返工要求",
      "1. 针对问题逐条修正，不得以「先这样/以后再改」等降级措辞蒙混",
      "2. 修正后重新做【独立求解验题】与【原创性说明】",
      "3. 保持学段、难度、能力点约束不变",
      `4. 本次为第 ${(task.retry_count ?? 0) + 1} 次返工，剩余 ${(task.constraints?.retry_budget ?? 3) - (task.retry_count ?? 0) - 1} 次机会`,
    ].join("\n")
  },

  checkWorkerEvidence(task, outputText) {
    // 题目类资产必须包含独立验题证据；非题目类（如教案）暂不强制。
    const isItem = /题|item|exam|quiz|question/i.test(task.type)
    if (!isItem) return { ok: true }
    const hasSolve = /独立求解|独立验题|重解|独立解答|independent.?solve/i.test(outputText)
    if (!hasSolve) {
      return {
        ok: false,
        reason: "缺少独立求解验题证据",
        reworkPrompt: [
          `## 补做独立验题：${task.title}`,
          "上一次产出缺少【独立求解验题】记录。",
          "请独立再解一遍本题，给出：答案、完整解析、解的判断（唯一解/多解/条件不足/歧义）。",
        ].join("\n"),
      }
    }
    return { ok: true }
  },

  checkReviewReport(task, reportText) {
    const hasTable =
      reportText.includes("能力点") &&
      (reportText.includes("对照表") || reportText.includes("考纲") || /competency/i.test(reportText))
    const hasPass = /(?:PASS|审查结论.*PASS|通过.*审查)/i.test(reportText)
    // 判 PASS 却没有能力点对照表 = 表面证据，退回重审
    if (hasPass && !hasTable) {
      return {
        ok: false,
        reason: "审查报告缺少能力点↔考纲对照表",
        reReviewPrompt: [
          `## 重审（报告不合格）：${task.title}`,
          "上一次审查被拒，原因：缺少「能力点↔考纲对照表」。",
          "必须生成表格：| # | 考查点 | 能力点 | 考纲/标准依据 | 匹配状态 | 说明 |",
          "并按三层流程（能力点对照 → 事实/标准核查 → 独立验题复核）重新审查。",
        ].join("\n"),
      }
    }
    return { ok: true }
  },
}

/** 画像注册表——将来可加 competition（赛事卷）、curriculum（课程研发）等。 */
export const DOMAIN_PROFILES: Record<string, DomainProfile> = {
  [educationProfile.id]: educationProfile,
}

/** 取画像，缺省回落到 education。 */
export function getDomainProfile(id?: string): DomainProfile {
  return (id && DOMAIN_PROFILES[id]) || educationProfile
}
