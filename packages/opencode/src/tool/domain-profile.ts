/**
 * 领域知识层（可插拔）
 *
 * 架构原则：控制流（5 个 prompt + coordinator 状态机）与领域知识彻底解耦。
 * - 流程层只认 `verification_mode`（验证方式的本质类别，有限枚举，控死）。
 * - 领域层是可独立增删的外部数据（<worktree>/.stodex/domains/<ref>.json），
 *   本文件只负责「定义数据结构 + 加载校验 + verification_mode 的证据门禁」，
 *   不包含任何具体领域的 if 分支。
 *
 * 理论锚点 Evidence-Centered Design (ECD)：
 * - Competency Model（考察什么能力）→ 任务的 competency_ids
 * - Evidence Model（什么证据算合格）→ verification_mode + DomainProfile.evidence_spec
 * - Task Model（交付物如何结构化）→ DomainProfile.production_checklist
 */

import fs from "fs"
import path from "path"

// ── Evidence Model 分类：验证方式的本质类别（流程层穷举，唯一控死的枚举）──
export const VERIFICATION_MODES = [
  "executable_check", // 可执行验证：能运行出对错（沙箱/独立求解/对拍）
  "factual_verification", // 事实核查：能查资料核实（权威来源+时效）
  "reproducible_process", // 结构化复现：能重走流程复现（种子/切分/指标/基线）
  "behavioral_trace", // 行为轨迹：看过程而非最终值（运行轨迹/关键帧/事件序列）
  "human_judgment", // 兜底：无可靠自动验证 → 强制人工门禁
] as const

export type VerificationMode = (typeof VERIFICATION_MODES)[number]

export function isValidVerificationMode(m: unknown): m is VerificationMode {
  return typeof m === "string" && (VERIFICATION_MODES as readonly string[]).includes(m)
}

/** intake 产出的任务清单：领域无关的结构特征。domain_ref 是不透明查表键。 */
export interface TaskManifest {
  verification_mode: VerificationMode
  atomic_unit: string // single_item | trace | experiment | project | script | document
  requires_ground_truth: boolean
  domain_ref: string
  constraints?: Record<string, unknown>
}

/** 某领域方向的 ECD Evidence Model + Task Model 数据化。纯数据，不含逻辑。 */
export interface DomainProfile {
  ref: string
  display_name: string
  default_verification_mode: VerificationMode
  /** Task Model：交付物如何结构化（运行时注入 worker）。 */
  production_checklist: string[]
  /** Evidence Model：判定合格需要什么证据。 */
  evidence_spec: { required: string[]; optional?: string[] }
  /** 审查端领域专项检查（运行时注入 reviewer）。 */
  review_checklist: string[]
  /** 审查报告必须包含的内容项（领域可在 profile 中要求专项对照内容）；缺则退回重审。通用任务留空。 */
  review_report_must_include?: string[]
  difficulty_dimensions?: string[]
}

// ── verification_mode → 证据门禁规则（流程层穷举，稳定，不随领域增长）──

export interface ModeGate {
  label: string
  /** worker 输出中要求出现的证据信号；命中任一即视为提供了该类证据。 */
  evidenceSignals: RegExp[]
  /** 缺证据时的返工指引。 */
  reworkHint: string
  /**
   * 仅用于**审查提示词措辞**：提醒 reviewer 此类无可靠自动验证、结论需标注待人工确认。
   * 它**不构成门禁**——真正的人工放行由任务的 `approval_mode: "human"` 显式声明，
   * 走 awaiting_human_approval 状态 + approve_task 控制动作。
   * （不要把它接回门禁：human_judgment 同时是 verification_mode 的兜底默认值，
   * 挂门禁会让所有漏标任务都需要人工逐个批准。）
   */
  requiresHuman?: boolean
}

const MODE_GATES: Record<VerificationMode, ModeGate> = {
  executable_check: {
    label: "可执行验证",
    // 预检目标是"确认 worker 声称真的跑过验证"，识别常见真实表述，别把真验证拒在措辞上（真检由 reviewer 做）
    evidenceSignals: [
      /独立求解|独立复核|重解|重跑|运行结果|运行输出|执行输出|sandbox|对拍|编译|compile|逐字节|比对|交叉验证|交叉校验/i,
      /\d+\s*\/\s*\d+\s*(组|条|项|个)?\s*(全部)?\s*(通过|一致|正确|OK|AC)/i,
    ],
    reworkHint:
      "补充【可执行验证】证据：真正编译/运行一遍（或独立重解、对拍），把运行输出与比对结果写进 evidence.md。" +
      "证据必须包含明确的验证痕迹（如「运行输出」「对拍」「编译」「逐字节比对」「N/N 全部通过」等字样及对应内容），只写结论不算。",
  },
  factual_verification: {
    label: "事实核查",
    evidenceSignals: [/来源|出处|权威|核对|时效|截至|参考资料/i],
    reworkHint: "补充【事实核查】证据：列出权威来源与时效性说明，核对关键事实。",
  },
  reproducible_process: {
    label: "结构化复现",
    evidenceSignals: [/随机种子|seed|数据切分|指标|baseline|基线|复现步骤/i],
    reworkHint: "补充【复现】证据：随机种子、数据切分、指标计算、基线对比，确保可复现。",
  },
  behavioral_trace: {
    label: "行为轨迹",
    evidenceSignals: [/运行轨迹|关键帧|事件序列|状态变化|执行过程/i],
    reworkHint: "补充【行为轨迹】证据：运行轨迹 / 关键帧 / 事件序列，展示过程而非仅最终值。",
  },
  human_judgment: {
    label: "人工判定",
    evidenceSignals: [],
    reworkHint: "此类无可靠自动验证，需人工最终确认。",
    requiresHuman: true,
  },
}

export function getModeGate(mode: VerificationMode): ModeGate {
  return MODE_GATES[mode] ?? MODE_GATES.human_judgment
}

/**
 * 加载 domain profile：<worktree>/.stodex/domains/<ref>.json，带最小 schema 校验。
 * 校验不过或文件缺失返回 null（worker 退化为纯通用流程，不注入领域清单）。
 * 「数据填对没有」的质量责任落在这一层。
 */
export function loadDomainProfile(worktree: string, ref: string): DomainProfile | null {
  if (!ref) return null
  const file = path.join(worktree, ".stodex", "domains", `${ref}.json`)
  let data: unknown
  try {
    data = JSON.parse(fs.readFileSync(file, "utf-8"))
  } catch {
    return null
  }
  const d = data as Partial<DomainProfile>
  if (
    typeof d?.ref !== "string" ||
    typeof d?.display_name !== "string" ||
    !isValidVerificationMode(d?.default_verification_mode) ||
    !Array.isArray(d?.production_checklist) ||
    !Array.isArray(d?.review_checklist) ||
    typeof d?.evidence_spec !== "object" ||
    !Array.isArray((d?.evidence_spec as { required?: unknown })?.required)
  ) {
    return null
  }
  return d as DomainProfile
}
