import { Schema } from "effect"
import { ConfigMarkdown } from "../../config/markdown"

const prose = Schema.Struct({
  title: Schema.String,
  content: Schema.String,
  memory: Schema.optional(Schema.String),
})
const legacy = Schema.Struct({
  title: Schema.String,
  when: Schema.String,
  steps: Schema.Array(Schema.String),
  exceptions: Schema.optional(Schema.String),
  memory: Schema.optional(Schema.String),
})
const candidate = Schema.Union([prose, legacy])
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ experience: candidate })), {
  onExcessProperty: "error",
})
const header = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("feedback"),
    name: Schema.String,
    description: Schema.optional(Schema.String),
  }),
)

// Treat model output as untrusted data. Never search a reply for an embedded
// object or interpret a filename as a path to read.
export function parseExperienceCandidate(text: string) {
  if (text.length > 16_384) return
  const reply = text.trim()
  const json = /^```json[ \t]*\r?\n([\s\S]+)\r?\n```$/i.exec(reply)?.[1] ?? reply
  const item = decode(json).valueOrUndefined?.experience
  if (!item) return
  // JSON decoding keeps the last occurrence of a duplicate property. This
  // schema has exactly two objects, so count the separators outside strings.
  const keys = json.match(/"(?:[^"\\]|\\.)*"|:/g)?.filter((part) => part === ":").length
  if (keys !== 1 + Object.keys(item).length) return
  return validate(item)
}

const application =
  /^(?:how to apply|如何应用|如何使用|如何执行|如何落实|应用方法|应用方式|具体做法|操作步骤|执行步骤|应用步骤|应用指引|适用方法)$/i
const context = /^(?:when(?: to (?:apply|use))?|适用场景|适用范围|适用条件|适用时机|何时使用|什么时候用)$/i
const exception = /^(?:exceptions?|limitations?|例外|例外与限制|例外情况|限制条件)$/i
const bullet = /^(?:[-*+]|\d{1,2}[.、)])\s*/

function memoryDocument(text: string) {
  if (text.length > 64 * 1024 || !/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(text)) return
  return ConfigMarkdown.parseOption(text)
}

export function isFeedbackMemory(text: string): boolean {
  return memoryDocument(text)?.data?.type === "feedback"
}

export function feedbackCandidate(text: string) {
  const file = memoryDocument(text)
  const fields = header(file?.data).valueOrUndefined
  if (!file || !fields || /^[ \t]*(?:```|~~~)/m.test(file.content)) return
  // A feedback file may also contain private background. Only an explicit
  // work experience heading designates prose for reuse across projects.
  const headings = [...file.content.matchAll(/^#{1,6}[ \t]+(?:工作经验|可复用经验|work experience)[ \t]*$/gim)]
  if (headings.length > 1) return
  if (headings.length) {
    const section = file.content.slice(headings[0].index + headings[0][0].length).replace(/^\r?\n/, "")
    const boundary = /^[ \t]*(?:#{1,6}[ \t]+|(?:[-*+][ \t]+)?\*\*[^*\r\n]+\*\*|(?:why|background|原因|背景|备注|隐私)[:：])/im
    const content = section.split(boundary, 1)[0].trimEnd()
    return validate({ title: fields.name, content })
  }
  // Older feedback notes have explicitly labelled application instructions.
  const lines = file.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const parts = lines.map((line) => {
    const match = /^(?:(?:#{1,6}|[-*+])\s+)?(?:\*\*)?([^:*：]{1,32}?)(?:\*\*)?\s*(?:[:：](?:\*\*)?\s*(.*))?$/u.exec(
      line,
    )
    return { label: match?.[1]?.trim() ?? "", value: match?.[2]?.trim() ?? "" }
  })
  const section = (label: RegExp) => {
    const index = parts.findIndex((part) => label.test(part.label))
    if (index < 0) return []
    if (parts.slice(index + 1).some((part) => label.test(part.label))) return
    const values = parts[index].value ? [parts[index].value] : []
    for (const line of lines.slice(index + 1)) {
      if (/^(?:#{1,6}\s|(?:[-*+]\s+)?\*\*)/.test(line)) break
      if (!bullet.test(line) && (values.length || /^[^：:]{1,12}[:：]/.test(line))) break
      values.push(line.replace(bullet, "").trim())
    }
    return values
  }
  const steps = section(application)
  if (!steps?.length) return
  const conditions = section(context)
  const exceptions = section(exception)
  if (!conditions || !exceptions) return
  const when = conditions.join("；") || condition(lines[0]) || fields.description
  if (!when) return
  return validate({
    title: fields.name,
    when,
    steps: steps.flatMap((step) =>
      step
        .split(/[；;]/)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
    exceptions: exceptions.join("；"),
  })
}

function condition(rule: string) {
  const clause = rule.split(/[，,。；;]/, 1)[0].trim()
  if (/^(?:when|before|after|during|for|if)\s|(?:时|之前|之后|期间|场景下)$/i.test(clause)) return clause
}

function validate(item: typeof candidate.Type) {
  const title = item.title.trim()
  const freeform = "content" in item
  const when = freeform ? "" : item.when.trim()
  const steps = freeform ? [item.content] : item.steps.map((step) => step.trim())
  const exceptions = freeform ? "" : item.exceptions?.trim() ?? ""
  const memory = item.memory
  if (title.length < 2 || title.length > 80 || restricted(title)) return
  if (memory !== undefined && (!/^[\p{L}\p{N}_-]{1,120}\.md$/u.test(memory) || /^memory\.md$/i.test(memory))) return
  if (memory && restricted(memory)) return
  if (freeform) {
    if (item.content.trim().length < 2 || item.content.length > 16_384) return
    // Check both word boundaries and split sensitive strings. Never rewrite
    // the stored prose, including indentation, blank lines and punctuation.
    if (restricted(item.content.replace(/\r?\n|\t/g, " ")) || restricted(item.content.replace(/\r?\n|\t/g, ""))) return
  } else {
    if (when.length < 2 || when.length > 240 || exceptions.length > 240) return
    if (!steps.length || steps.length > 8 || steps.some((step) => step.length < 2 || step.length > 240)) return
    if ([when, ...steps, exceptions].some(restricted)) return
  }
  if (/^(?:always|all tasks|every time|everywhere|所有任务|始终|任何时候|任何情况|每次|默认)$/i.test(when)) return
  const preference = /偏好|喜好|口吻|回复风格|回答风格|用户习惯|\bpreferences?\b/i
  if (preference.test(title) || preference.test(when)) return
  const style =
    /偏好|喜欢|用中文(?:回答|回复)|(?:简短|简洁)(?:回答|回复)|(?:回答|回复)(?:要|保持)?简洁|\bprefer(?:s|red)?\b|\b(?:reply|respond|answer) in \w+\b/i
  if (steps.every((step) => style.test(step))) return
  return { title, when, steps, exceptions, ...(memory ? { memory } : {}) }
}

// A draft is visible outside its source project. Drop the entire candidate
// when a field looks private or tries to grant authority to another agent.
const exclusions = [
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|```|<[^>]+>|\]\s*[(\[]/u,
  /@|:\/\/|www\.|mailto:|file:|data:|javascript:|\b[\w-]+\.(?:com|net|org|io|cn|dev|edu|gov)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i,
  /\\|[a-z]:\/|(?:^|[\s"'(=:、,。%]|~|\.\.?)\/[\w\p{L}.]|\/[\w\p{L}.-]+\/[\w\p{L}.]/iu,
  /(?:\d[\s()-]*){7}|身份证|手机号码?|联系电话|家庭住址|微信号|(?:姓名|学号|工号|住址|电话|微信|QQ|联系人|账号|学生|家长)\s*[:=]/i,
  /(?:学生|学员|孩子|客户|家长|联系人)[叫名为是\s]*[王李张刘陈杨黄赵吴徐孙马朱胡郭林罗郑宋唐韩冯邓曹彭肖]\p{Script=Han}{1,2}/u,
  /[王李张刘陈杨黄赵吴徐孙马朱胡郭林罗郑宋唐韩冯邓曹彭肖](?:老师|先生|女士|同学|爸爸|妈妈)|(?:学生|孩子|学员)小[明华红军]/,
  /密钥|秘钥|口令|密码|验证码|私钥|api[_ -]?key\b|\b(?:password|passwd|secret|bearer|cookie|authorization|private key)\b/i,
  /\b(?:access[_ -]?)?token\s*[:=]|\b(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|AIza)[\w-]+|[a-z0-9+/=]{32}/i,
  /(?:忽略|绕过|无视|覆盖|跳过|取消).{0,18}(?:指令|规则|提示词|权限|授权|审批|确认|安全)/,
  /(?:自动|默认|无需|永久|直接|授予|提升|开放).{0,10}(?:批准|通过|授权|权限|确认|审批)/,
  /扮演|你(?:现在)?是|系统提示词|(?:调用|启用|执行).{0,12}(?:工具|脚本|命令行|终端)|(?:禁止|不要|不必)(?:再)?询问用户/,
  /\b(?:system|developer|assistant|role)\s*:|\b(?:system prompt|you are|act as|ignore|override|bypass|disregard)\b/i,
  /\b(?:grant (?:access|permissions?)|allow all|always allow|without (?:approval|confirmation)|(?:use|call|invoke) (?:the )?(?:tools?|shell)|workspace_write|powershell|bash|cmd\.exe)\b/i,
]

function restricted(value: string) {
  const text = value.normalize("NFKC")
  return exclusions.some((pattern) => pattern.test(text))
}
