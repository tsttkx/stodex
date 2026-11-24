import { createUniqueId, For, Show } from "solid-js"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { WorkbenchIcon } from "./icon"
import "./library-templates.css"

export type LibraryTemplate =
  | { kind: "page"; title: string; content: string }
  | { kind: "slides"; title: string; slides: { title: string; body: string }[] }

type Preview = {
  tone: "green" | "blue" | "amber" | "violet" | "teal" | "slate"
  lines: string[]
}
type Template = LibraryTemplate & { preview: Preview }

const catalog: Record<"zh" | "en", Template[]> = {
  zh: [
    {
      kind: "page",
      title: "工作清单",
      content:
        "## 今日重点\n\n- [ ] 写下今天需要完成的事\n- [ ] 确定最先处理的一项\n\n## 稍后处理\n\n- [ ] 记录可以顺延的任务\n",
      preview: { tone: "green", lines: ["今日重点", "写下今天需要完成的事", "确定最先处理的一项"] },
    },
    {
      kind: "page",
      title: "项目进展",
      content:
        "## 当前进度\n\n写下本阶段的目标和进展。\n\n| 事项 | 状态 | 下一步 |\n| --- | --- | --- |\n| 阶段交付 | 进行中 | 确认截止日期 |\n\n## 风险与决策\n\n- 记录需要解决的问题\n",
      preview: { tone: "blue", lines: ["当前进度", "事项　状态　下一步", "阶段交付　进行中"] },
    },
    {
      kind: "page",
      title: "会议纪要",
      content:
        "## 会议信息\n\n- 日期\n- 参会人\n- 议题\n\n## 已确认的决定\n\n- 记录本次达成的共识\n\n## 后续行动\n\n| 行动 | 负责人 | 截止时间 |\n| --- | --- | --- |\n| 待补充 |  |  |\n",
      preview: { tone: "violet", lines: ["会议信息", "日期、参会人、议题", "已确认的决定"] },
    },
    {
      kind: "page",
      title: "每周计划",
      content:
        "## 本周目标\n\n- [ ] 写下本周最重要的成果\n\n| 日期 | 计划 | 备注 |\n| --- | --- | --- |\n| 周一至周三 |  |  |\n| 周四至周五 |  |  |\n\n## 周末复盘\n\n记录完成情况和下周安排。\n",
      preview: { tone: "amber", lines: ["本周目标", "写下本周最重要的成果", "周一至周五安排"] },
    },
    {
      kind: "page",
      title: "行程安排",
      content:
        "## 出行信息\n\n- 目的地\n- 日期\n- 联系方式\n\n## 每日安排\n\n| 时间 | 地点 | 活动 |\n| --- | --- | --- |\n| 第一天 |  |  |\n| 第二天 |  |  |\n\n## 出行准备\n\n- [ ] 核对交通和住宿信息\n",
      preview: { tone: "teal", lines: ["出行信息", "目的地与出行日期", "每日时间和地点"] },
    },
    {
      kind: "page",
      title: "开支计划",
      content:
        "## 预算目标\n\n写下统计周期和总预算。\n\n| 类别 | 计划 | 实际 |\n| --- | --- | --- |\n| 日常支出 |  |  |\n| 专项支出 |  |  |\n\n## 待确认开支\n\n- 记录大额或临时支出\n",
      preview: { tone: "green", lines: ["预算目标", "类别　计划　实际", "记录待确认的开支"] },
    },
    {
      kind: "slides",
      title: "季度规划",
      slides: [
        { title: "季度规划", body: "记录本季度的重点、衡量方式和里程碑。" },
        { title: "目标与指标", body: "列出可验收的成果。\n填写每项目标的指标和确认方式。" },
        { title: "实施安排", body: "先明确范围和时间点。\n交付后记录偏差与复盘结论。" },
      ],
      preview: { tone: "blue", lines: ["目标与指标", "里程碑和实施安排"] },
    },
    {
      kind: "slides",
      title: "周进度简报",
      slides: [
        { title: "周进度简报", body: "每周记录交付、变化和需要支持的事项。" },
        { title: "本周交付", body: "完成事项\n进行中事项" },
        { title: "风险与下周计划", body: "需要处理的风险\n下周优先安排" },
      ],
      preview: { tone: "amber", lines: ["本周交付", "风险与下周计划"] },
    },
    {
      kind: "slides",
      title: "作品精选",
      slides: [
        { title: "作品精选", body: "展示有代表性的作品和它们解决的问题。" },
        { title: "代表作品", body: "在此放入作品图片。\n简述目标、过程和成果。" },
        { title: "创作回顾", body: "整理最有价值的发现，以及接下来想探索的方向。" },
      ],
      preview: { tone: "violet", lines: ["代表作品", "目标、过程和成果"] },
    },
    {
      kind: "slides",
      title: "新品介绍",
      slides: [
        { title: "新品介绍", body: "一句话说明产品为谁解决什么问题。" },
        { title: "应用场景", body: "列出一个真实场景并说明操作步骤。" },
        { title: "发布安排", body: "写下发布计划和反馈渠道。" },
      ],
      preview: { tone: "teal", lines: ["产品定位", "应用场景与发布安排"] },
    },
    {
      kind: "slides",
      title: "视觉规范",
      slides: [
        { title: "视觉规范", body: "用简明规则统一对外展示的视觉样式。" },
        { title: "标识与色彩", body: "放入标识示例并标注主色和辅助色。" },
        { title: "文字与示例", body: "说明标题、正文和插图的用法。" },
      ],
      preview: { tone: "slate", lines: ["标识与色彩", "文字与示例"] },
    },
  ],
  en: [
    {
      kind: "page",
      title: "Work checklist",
      content:
        "## Today's priorities\n\n- [ ] List what needs to get done\n- [ ] Choose the first task\n\n## Later\n\n- [ ] Capture tasks that can wait\n",
      preview: { tone: "green", lines: ["Today's priorities", "List what needs to get done", "Choose the first task"] },
    },
    {
      kind: "page",
      title: "Project progress",
      content:
        "## Current progress\n\nDescribe the current milestone and progress.\n\n| Item | Status | Next step |\n| --- | --- | --- |\n| Milestone delivery | In progress | Confirm the due date |\n\n## Risks and decisions\n\n- Record anything that needs attention\n",
      preview: { tone: "blue", lines: ["Current progress", "Item · Status · Next step", "Milestone delivery"] },
    },
    {
      kind: "page",
      title: "Meeting notes",
      content:
        "## Meeting details\n\n- Date\n- Attendees\n- Agenda\n\n## Decisions\n\n- Record the decisions made\n\n## Follow-up\n\n| Action | Owner | Due |\n| --- | --- | --- |\n| Add an action |  |  |\n",
      preview: { tone: "violet", lines: ["Meeting details", "Date, attendees and agenda", "Decisions"] },
    },
    {
      kind: "page",
      title: "Weekly plan",
      content:
        "## This week's goals\n\n- [ ] Set the most important goal\n\n| Days | Plan | Notes |\n| --- | --- | --- |\n| Monday to Wednesday |  |  |\n| Thursday to Friday |  |  |\n\n## Week in review\n\nRecord progress and next week's priorities.\n",
      preview: { tone: "amber", lines: ["This week's goals", "Set the most important goal", "Plan the week"] },
    },
    {
      kind: "page",
      title: "Trip itinerary",
      content:
        "## Trip details\n\n- Destination\n- Dates\n- Contact information\n\n## Daily itinerary\n\n| Time | Place | Activity |\n| --- | --- | --- |\n| Day 1 |  |  |\n| Day 2 |  |  |\n\n## Before leaving\n\n- [ ] Confirm travel and accommodation\n",
      preview: { tone: "teal", lines: ["Trip details", "Destination and dates", "Daily itinerary"] },
    },
    {
      kind: "page",
      title: "Spending plan",
      content:
        "## Budget goal\n\nEnter the budget period and spending target.\n\n| Category | Planned | Actual |\n| --- | --- | --- |\n| Daily expenses |  |  |\n| One-time expenses |  |  |\n\n## Expenses to confirm\n\n- Record large or unexpected expenses\n",
      preview: { tone: "green", lines: ["Budget goal", "Category · Planned · Actual", "Expenses to confirm"] },
    },
    {
      kind: "slides",
      title: "Quarterly plan",
      slides: [
        { title: "Quarterly plan", body: "Capture this quarter's priorities, measures and milestones." },
        {
          title: "Goals and measures",
          body: "Describe the expected result.\nAdd a target and how to verify it.",
        },
        { title: "Delivery plan", body: "Confirm the scope and timing.\nRecord any changes and review what was delivered." },
      ],
      preview: { tone: "blue", lines: ["Goals and measures", "Milestones and delivery"] },
    },
    {
      kind: "slides",
      title: "Weekly progress brief",
      slides: [
        { title: "Weekly progress brief", body: "Record deliveries, changes and support you need this week." },
        { title: "This week's deliveries", body: "Completed work\nWork in progress" },
        { title: "Risks and next week", body: "Risks to address\nNext week's priorities" },
      ],
      preview: { tone: "amber", lines: ["This week's deliveries", "Risks and next week"] },
    },
    {
      kind: "slides",
      title: "Selected work",
      slides: [
        { title: "Selected work", body: "Show representative projects and the problems they solved." },
        { title: "Featured project", body: "Add images of the work.\nDescribe the goal, process and result." },
        { title: "What I learned", body: "Summarize the most valuable findings and what's next." },
      ],
      preview: { tone: "violet", lines: ["Featured project", "Goals, process and results"] },
    },
    {
      kind: "slides",
      title: "Product introduction",
      slides: [
        { title: "Product introduction", body: "Describe who the product is for and what it helps them do." },
        { title: "Use case", body: "Describe a typical situation and show how it works." },
        { title: "Launch plan", body: "Outline launch milestones and how to collect feedback." },
      ],
      preview: { tone: "teal", lines: ["Product positioning", "Use case and launch plan"] },
    },
    {
      kind: "slides",
      title: "Visual guide",
      slides: [
        { title: "Visual guide", body: "Set a consistent visual direction for public materials." },
        { title: "Identity and color", body: "Add identity examples and specify the primary and secondary colors." },
        { title: "Type and examples", body: "Show how to use headings, body text and illustrations." },
      ],
      preview: { tone: "slate", lines: ["Identity and color", "Type and examples"] },
    },
  ],
}

export default function LibraryTemplates(props: {
  category: "all" | "page" | "slides"
  disabled?: boolean
  onDismiss?: () => void
  onCreate: (template: LibraryTemplate) => void
}) {
  const language = useLanguage()
  const heading = createUniqueId()
  const chinese = () => language.locale().startsWith("zh")
  const templates = () => {
    const items = catalog[chinese() ? "zh" : "en"]
    if (props.category !== "all") return items.filter((item) => item.kind === props.category)
    const firstDeck = items.findIndex((item) => item.kind === "slides")
    return [...items.slice(0, 3), items[firstDeck], ...items.slice(3, firstDeck), ...items.slice(firstDeck + 1)]
  }

  return (
    <section class="wb-template-strip" aria-labelledby={heading}>
      <div class="wb-template-heading">
        <h2 id={heading}>{chinese() ? "从模板开始" : "Start from a template"}</h2>
        <Show when={props.onDismiss}>
          <button
            type="button"
            aria-label={chinese() ? "隐藏模板" : "Hide templates"}
            onClick={() => props.onDismiss?.()}
          >
            <Icon name="close" size="small" />
          </button>
        </Show>
      </div>
      <p class="wb-template-intro">
        {chinese() ? "选用模板会创建一份可编辑的副本。" : "Choose a template to create an editable copy."}
      </p>
      <div class="wb-template-items">
        <For each={templates()}>
          {(template) => (
            <button
              class="wb-template-choice"
              type="button"
              aria-label={template.title}
              disabled={props.disabled}
              onClick={() => props.onCreate(template)}
            >
              <span
                class="wb-template-cover"
                data-kind={template.kind}
                data-tone={template.preview.tone}
                aria-hidden="true"
              >
                <Show
                  when={template.kind === "page"}
                  fallback={
                    <span class="wb-template-deck">
                      <span class="wb-template-deck-graphic" />
                      <strong>{template.title}</strong>
                      <span>{template.preview.lines.join(" / ")}</span>
                    </span>
                  }
                >
                  <span class="wb-template-paper">
                    <WorkbenchIcon name={template.preview.tone === "blue" ? "list" : "file"} size={16} />
                    <strong>{template.preview.lines[0]}</strong>
                    <For each={template.preview.lines.slice(1)}>{(line) => <span>{line}</span>}</For>
                  </span>
                </Show>
              </span>
              <span class="wb-template-name">{template.title}</span>
              <span class="wb-template-kind">
                {template.kind === "page" ? (chinese() ? "页面" : "Page") : chinese() ? "幻灯片" : "Slides"}
              </span>
            </button>
          )}
        </For>
      </div>
    </section>
  )
}
