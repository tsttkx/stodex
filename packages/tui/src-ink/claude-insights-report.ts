import type { AggregatedInsightsData, InsightResults } from "./claude-insights"

const labelMap: Record<string, string> = {
  debug_investigate: "Debug/Investigate",
  implement_feature: "Implement Feature",
  fix_bug: "Fix Bug",
  write_script_tool: "Write Script/Tool",
  refactor_code: "Refactor Code",
  configure_system: "Configure System",
  create_pr_commit: "Create PR/Commit",
  analyze_data: "Analyze Data",
  understand_codebase: "Understand Codebase",
  write_tests: "Write Tests",
  write_docs: "Write Docs",
  deploy_infra: "Deploy/Infra",
  warmup_minimal: "Cache Warmup",
  fast_accurate_search: "Fast/Accurate Search",
  correct_code_edits: "Correct Code Edits",
  good_explanations: "Good Explanations",
  proactive_help: "Proactive Help",
  multi_file_changes: "Multi-file Changes",
  handled_complexity: "Multi-file Changes",
  good_debugging: "Good Debugging",
  misunderstood_request: "Misunderstood Request",
  wrong_approach: "Wrong Approach",
  buggy_code: "Buggy Code",
  user_rejected_action: "User Rejected Action",
  claude_got_blocked: "Stodex Got Blocked",
  user_stopped_early: "User Stopped Early",
  wrong_file_or_location: "Wrong File/Location",
  excessive_changes: "Excessive Changes",
  slow_or_verbose: "Slow/Verbose",
  tool_failed: "Tool Failed",
  user_unclear: "User Unclear",
  external_issue: "External Issue",
  frustrated: "Frustrated",
  dissatisfied: "Dissatisfied",
  likely_satisfied: "Likely Satisfied",
  satisfied: "Satisfied",
  happy: "Happy",
  unsure: "Unsure",
  neutral: "Neutral",
  delighted: "Delighted",
  single_task: "Single Task",
  multi_task: "Multi Task",
  iterative_refinement: "Iterative Refinement",
  exploration: "Exploration",
  quick_question: "Quick Question",
  fully_achieved: "Fully Achieved",
  mostly_achieved: "Mostly Achieved",
  partially_achieved: "Partially Achieved",
  not_achieved: "Not Achieved",
  unclear_from_transcript: "Unclear",
  unhelpful: "Unhelpful",
  slightly_helpful: "Slightly Helpful",
  moderately_helpful: "Moderately Helpful",
  very_helpful: "Very Helpful",
  essential: "Essential",
}

const satisfactionOrder = ["frustrated", "dissatisfied", "likely_satisfied", "satisfied", "happy", "unsure"]
const outcomeOrder = ["not_achieved", "partially_achieved", "mostly_achieved", "fully_achieved", "unclear_from_transcript"]

export function generateInsightsHtmlReport(data: AggregatedInsightsData, insights: InsightResults) {
  const atAGlance = insights.at_a_glance
  const atAGlanceHtml = atAGlance
    ? `<div class="at-a-glance"><div class="glance-title">At a Glance</div><div class="glance-sections">
      ${atAGlance.whats_working ? `<div class="glance-section"><strong>What's working:</strong> ${escapeHtmlWithBold(atAGlance.whats_working)} <a href="#section-wins" class="see-more">Impressive Things You Did →</a></div>` : ""}
      ${atAGlance.whats_hindering ? `<div class="glance-section"><strong>What's hindering you:</strong> ${escapeHtmlWithBold(atAGlance.whats_hindering)} <a href="#section-friction" class="see-more">Where Things Go Wrong →</a></div>` : ""}
      ${atAGlance.quick_wins ? `<div class="glance-section"><strong>Quick wins to try:</strong> ${escapeHtmlWithBold(atAGlance.quick_wins)} <a href="#section-features" class="see-more">Features to Try →</a></div>` : ""}
      ${atAGlance.ambitious_workflows ? `<div class="glance-section"><strong>Ambitious workflows:</strong> ${escapeHtmlWithBold(atAGlance.ambitious_workflows)} <a href="#section-horizon" class="see-more">On the Horizon →</a></div>` : ""}
    </div></div>`
    : ""
  const projectAreas = insights.project_areas?.areas ?? []
  const projectAreasHtml = projectAreas.length > 0
    ? `<h2 id="section-work">What You Work On</h2><div class="project-areas">${projectAreas.map((area) => `
      <div class="project-area"><div class="area-header"><span class="area-name">${escapeHtml(area.name)}</span><span class="area-count">~${area.session_count} sessions</span></div><div class="area-desc">${escapeHtml(area.description)}</div></div>`).join("")}</div>`
    : ""
  const interactionStyle = insights.interaction_style
  const interactionHtml = interactionStyle?.narrative
    ? `<h2 id="section-usage">How You Use Stodex</h2><div class="narrative">${markdownToHtml(interactionStyle.narrative)}${interactionStyle.key_pattern ? `<div class="key-insight"><strong>Key pattern:</strong> ${escapeHtml(interactionStyle.key_pattern)}</div>` : ""}</div>`
    : ""
  const whatWorks = insights.what_works
  const whatWorksHtml = whatWorks?.impressive_workflows?.length
    ? `<h2 id="section-wins">Impressive Things You Did</h2>${whatWorks.intro ? `<p class="section-intro">${escapeHtml(whatWorks.intro)}</p>` : ""}<div class="big-wins">${whatWorks.impressive_workflows.map((workflow) => `
      <div class="big-win"><div class="big-win-title">${escapeHtml(workflow.title ?? "")}</div><div class="big-win-desc">${escapeHtml(workflow.description ?? "")}</div></div>`).join("")}</div>`
    : ""
  const friction = insights.friction_analysis
  const frictionHtml = friction?.categories?.length
    ? `<h2 id="section-friction">Where Things Go Wrong</h2>${friction.intro ? `<p class="section-intro">${escapeHtml(friction.intro)}</p>` : ""}<div class="friction-categories">${friction.categories.map((category) => `
      <div class="friction-category"><div class="friction-title">${escapeHtml(category.category ?? "")}</div><div class="friction-desc">${escapeHtml(category.description ?? "")}</div>${category.examples ? `<ul class="friction-examples">${category.examples.map((example) => `<li>${escapeHtml(example)}</li>`).join("")}</ul>` : ""}</div>`).join("")}</div>`
    : ""
  const suggestions = insights.suggestions
  const additionsHtml = suggestions?.claude_md_additions?.length
    ? `<h2 id="section-features">Existing Stodex Features to Try</h2><div class="claude-md-section"><h3>Suggested CLAUDE.md Additions</h3><p class="hint">Just copy this into Stodex to add it to your CLAUDE.md.</p><div class="claude-md-actions"><button class="copy-all-btn" onclick="copyAllCheckedClaudeMd()">Copy All Checked</button></div>${suggestions.claude_md_additions.map((addition, index) => `
      <div class="claude-md-item"><input type="checkbox" id="cmd-${index}" class="cmd-checkbox" checked data-text="${escapeAttribute(addition.prompt_scaffold ?? addition.where ?? "Add to CLAUDE.md")}&#10;&#10;${escapeAttribute(addition.addition)}"><label for="cmd-${index}"><code class="cmd-code">${escapeHtml(addition.addition)}</code><button class="copy-btn" onclick="copyCmdItem(${index})">Copy</button></label><div class="cmd-why">${escapeHtml(addition.why)}</div></div>`).join("")}</div>`
    : ""
  const featuresHtml = suggestions?.features_to_try?.length
    ? `<p class="hint">Just copy this into Stodex and it'll set it up for you.</p><div class="features-section">${suggestions.features_to_try.map((feature) => `
      <div class="feature-card"><div class="feature-title">${escapeHtml(feature.feature ?? "")}</div><div class="feature-oneliner">${escapeHtml(feature.one_liner ?? "")}</div><div class="feature-why"><strong>Why for you:</strong> ${escapeHtml(feature.why_for_you ?? "")}</div>${feature.example_code ? `<div class="feature-examples"><div class="feature-example"><div class="example-code-row"><code class="example-code">${escapeHtml(feature.example_code)}</code><button class="copy-btn" onclick="copyText(this)">Copy</button></div></div></div>` : ""}</div>`).join("")}</div>`
    : ""
  const patternsHtml = suggestions?.usage_patterns?.length
    ? `<h2 id="section-patterns">New Ways to Use Stodex</h2><p class="hint">Just copy this into Stodex and it'll walk you through it.</p><div class="patterns-section">${suggestions.usage_patterns.map((pattern) => `
      <div class="pattern-card"><div class="pattern-title">${escapeHtml(pattern.title ?? "")}</div><div class="pattern-summary">${escapeHtml(pattern.suggestion ?? "")}</div>${pattern.detail ? `<div class="pattern-detail">${escapeHtml(pattern.detail)}</div>` : ""}${pattern.copyable_prompt ? `<div class="copyable-prompt-section"><div class="prompt-label">Paste into Stodex:</div><div class="copyable-prompt-row"><code class="copyable-prompt">${escapeHtml(pattern.copyable_prompt)}</code><button class="copy-btn" onclick="copyText(this)">Copy</button></div></div>` : ""}</div>`).join("")}</div>`
    : ""
  const suggestionsHtml = suggestions ? additionsHtml + featuresHtml + patternsHtml : ""
  const horizon = insights.on_the_horizon
  const horizonHtml = horizon?.opportunities?.length
    ? `<h2 id="section-horizon">On the Horizon</h2>${horizon.intro ? `<p class="section-intro">${escapeHtml(horizon.intro)}</p>` : ""}<div class="horizon-section">${horizon.opportunities.map((opportunity) => `
      <div class="horizon-card"><div class="horizon-title">${escapeHtml(opportunity.title ?? "")}</div><div class="horizon-possible">${escapeHtml(opportunity.whats_possible ?? "")}</div>${opportunity.how_to_try ? `<div class="horizon-tip"><strong>Getting started:</strong> ${escapeHtml(opportunity.how_to_try)}</div>` : ""}${opportunity.copyable_prompt ? `<div class="pattern-prompt"><div class="prompt-label">Paste into Stodex:</div><code>${escapeHtml(opportunity.copyable_prompt)}</code><button class="copy-btn" onclick="copyText(this)">Copy</button></div>` : ""}</div>`).join("")}</div>`
    : ""
  const funEnding = insights.fun_ending
  const funEndingHtml = funEnding?.headline
    ? `<div class="fun-ending"><div class="fun-headline">&quot;${escapeHtml(funEnding.headline)}&quot;</div>${funEnding.detail ? `<div class="fun-detail">${escapeHtml(funEnding.detail)}</div>` : ""}</div>`
    : ""
  const hourCounts = JSON.stringify(data.message_hours)

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Stodex Insights</title>
  <style>${css}</style>
</head>
<body>
  <div class="container">
    <h1>Stodex Insights</h1>
    <p class="subtitle">${data.total_messages.toLocaleString()} messages across ${data.total_sessions} sessions${data.total_sessions_scanned && data.total_sessions_scanned > data.total_sessions ? ` (${data.total_sessions_scanned.toLocaleString()} total)` : ""} | ${escapeHtml(data.date_range.start)} to ${escapeHtml(data.date_range.end)}</p>
    ${atAGlanceHtml}
    <nav class="nav-toc"><a href="#section-work">What You Work On</a><a href="#section-usage">How You Use Stodex</a><a href="#section-wins">Impressive Things</a><a href="#section-friction">Where Things Go Wrong</a><a href="#section-features">Features to Try</a><a href="#section-patterns">New Usage Patterns</a><a href="#section-horizon">On the Horizon</a></nav>
    <div class="stats-row"><div class="stat"><div class="stat-value">${data.total_messages.toLocaleString()}</div><div class="stat-label">Messages</div></div><div class="stat"><div class="stat-value">+${data.total_lines_added.toLocaleString()}/-${data.total_lines_removed.toLocaleString()}</div><div class="stat-label">Lines</div></div><div class="stat"><div class="stat-value">${data.total_files_modified}</div><div class="stat-label">Files</div></div><div class="stat"><div class="stat-value">${data.days_active}</div><div class="stat-label">Days</div></div><div class="stat"><div class="stat-value">${data.messages_per_day}</div><div class="stat-label">Msgs/Day</div></div></div>
    ${projectAreasHtml}
    <div class="charts-row"><div class="chart-card"><div class="chart-title">What You Wanted</div>${generateBarChart(data.goal_categories, "#2563eb")}</div><div class="chart-card"><div class="chart-title">Top Tools Used</div>${generateBarChart(data.tool_counts, "#0891b2")}</div></div>
    <div class="charts-row"><div class="chart-card"><div class="chart-title">Languages</div>${generateBarChart(data.languages, "#10b981")}</div><div class="chart-card"><div class="chart-title">Session Types</div>${generateBarChart(data.session_types, "#8b5cf6")}</div></div>
    ${interactionHtml}
    <div class="chart-card standalone"><div class="chart-title">User Response Time Distribution</div>${generateResponseTimeHistogram(data.user_response_times)}<div class="chart-note">Median: ${data.median_response_time.toFixed(1)}s &bull; Average: ${data.avg_response_time.toFixed(1)}s</div></div>
    <div class="chart-card standalone"><div class="chart-title">Parallel Sessions</div>${data.multi_clauding.overlap_events === 0 ? `<p class="empty">No parallel session usage detected. You typically work with one Stodex session at a time.</p>` : `<div class="parallel-stats"><div class="stat"><div class="stat-value purple">${data.multi_clauding.overlap_events}</div><div class="stat-label">Overlap Events</div></div><div class="stat"><div class="stat-value purple">${data.multi_clauding.sessions_involved}</div><div class="stat-label">Sessions Involved</div></div><div class="stat"><div class="stat-value purple">${data.total_messages > 0 ? Math.round(100 * data.multi_clauding.user_messages_during / data.total_messages) : 0}%</div><div class="stat-label">Of Messages</div></div></div><p class="parallel-copy">You run multiple Stodex sessions simultaneously. Parallel usage is detected when sessions overlap in time.</p>`}</div>
    <div class="charts-row"><div class="chart-card"><div class="chart-title time-title">User Messages by Time of Day <select id="timezone-select"><option value="-8">PT (UTC-8)</option><option value="-5">ET (UTC-5)</option><option value="0">London (UTC)</option><option value="1">CET (UTC+1)</option><option value="9">Tokyo (UTC+9)</option><option value="custom">Custom offset...</option></select><input type="number" id="custom-offset" step="any" placeholder="UTC offset"></div>${generateTimeOfDayChart(data.message_hours.map((hour) => Math.floor((hour - 8 + 24) % 24)))}</div><div class="chart-card"><div class="chart-title">Tool Errors Encountered</div>${Object.keys(data.tool_error_categories).length > 0 ? generateBarChart(data.tool_error_categories, "#dc2626") : `<p class="empty">No tool errors</p>`}</div></div>
    ${whatWorksHtml}
    <div class="charts-row"><div class="chart-card"><div class="chart-title">What Helped Most (Stodex Capabilities)</div>${generateBarChart(data.success, "#16a34a")}</div><div class="chart-card"><div class="chart-title">Outcomes</div>${generateBarChart(data.outcomes, "#8b5cf6", 6, outcomeOrder)}</div></div>
    ${frictionHtml}
    <div class="charts-row"><div class="chart-card"><div class="chart-title">Primary Friction Types</div>${generateBarChart(data.friction, "#dc2626")}</div><div class="chart-card"><div class="chart-title">Inferred Satisfaction (model-estimated)</div>${generateBarChart(data.satisfaction, "#eab308", 6, satisfactionOrder)}</div></div>
    ${suggestionsHtml}${horizonHtml}${funEndingHtml}
  </div>
  <script>${javascript(hourCounts)}</script>
</body>
</html>`
}

function generateBarChart(data: Record<string, number>, color: string, maxItems = 6, fixedOrder?: string[]) {
  const entries = fixedOrder
    ? fixedOrder.filter((key) => (data[key] ?? 0) > 0).map((key) => [key, data[key] ?? 0] as const)
    : Object.entries(data).toSorted((left, right) => right[1] - left[1]).slice(0, maxItems)
  if (entries.length === 0) return `<p class="empty">No data</p>`
  const max = Math.max(...entries.map((entry) => entry[1]))
  return entries.map(([label, count]) => `<div class="bar-row"><div class="bar-label">${escapeHtml((Object.hasOwn(labelMap, label) ? labelMap[label] : undefined) ?? label.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase()))}</div><div class="bar-track"><div class="bar-fill" style="width:${count / max * 100}%;background:${color}"></div></div><div class="bar-value">${count}</div></div>`).join("\n")
}

function generateResponseTimeHistogram(times: number[]) {
  if (times.length === 0) return `<p class="empty">No response time data</p>`
  const buckets: Record<string, number> = { "2-10s": 0, "10-30s": 0, "30s-1m": 0, "1-2m": 0, "2-5m": 0, "5-15m": 0, ">15m": 0 }
  times.forEach((time) => {
    const label = time < 10 ? "2-10s" : time < 30 ? "10-30s" : time < 60 ? "30s-1m" : time < 120 ? "1-2m" : time < 300 ? "2-5m" : time < 900 ? "5-15m" : ">15m"
    buckets[label] = (buckets[label] ?? 0) + 1
  })
  const max = Math.max(...Object.values(buckets))
  if (max === 0) return `<p class="empty">No response time data</p>`
  return Object.entries(buckets).map(([label, count]) => `<div class="bar-row"><div class="bar-label">${label}</div><div class="bar-track"><div class="bar-fill" style="width:${count / max * 100}%;background:#6366f1"></div></div><div class="bar-value">${count}</div></div>`).join("\n")
}

function generateTimeOfDayChart(hours: number[]) {
  if (hours.length === 0) return `<p class="empty">No time data</p>`
  const periods = [{ label: "Morning (6-12)", range: [6, 7, 8, 9, 10, 11] }, { label: "Afternoon (12-18)", range: [12, 13, 14, 15, 16, 17] }, { label: "Evening (18-24)", range: [18, 19, 20, 21, 22, 23] }, { label: "Night (0-6)", range: [0, 1, 2, 3, 4, 5] }]
  const counts = Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [hour, hours.filter((item) => item === hour).length])) as Record<number, number>
  const values = periods.map((period) => ({ label: period.label, count: period.range.reduce((sum, hour) => sum + (counts[hour] ?? 0), 0) }))
  const max = Math.max(...values.map((value) => value.count), 1)
  return `<div id="hour-histogram">${values.map((value) => `<div class="bar-row"><div class="bar-label">${value.label}</div><div class="bar-track"><div class="bar-fill" style="width:${value.count / max * 100}%;background:#8b5cf6"></div></div><div class="bar-value">${value.count}</div></div>`).join("\n")}</div>`
}

function markdownToHtml(markdown: string) {
  return markdown.split("\n\n").map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/^- /gm, "• ").replaceAll("\n", "<br>")}</p>`).join("\n")
}

function escapeHtmlWithBold(value: string) {
  return escapeHtml(value).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;")
}

function escapeAttribute(value: string) {
  return escapeHtml(value).replaceAll("\r", "&#13;").replaceAll("\n", "&#10;")
}

const css = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; color: #334155; line-height: 1.65; padding: 48px 24px; }
    .container { max-width: 800px; margin: 0 auto; }
    h1 { font-size: 32px; font-weight: 700; color: #0f172a; margin-bottom: 8px; }
    h2 { font-size: 20px; font-weight: 600; color: #0f172a; margin-top: 48px; margin-bottom: 16px; }
    .subtitle { color: #64748b; font-size: 15px; margin-bottom: 32px; }
    .nav-toc { display: flex; flex-wrap: wrap; gap: 8px; margin: 24px 0 32px 0; padding: 16px; background: white; border-radius: 8px; border: 1px solid #e2e8f0; }
    .nav-toc a { font-size: 12px; color: #64748b; text-decoration: none; padding: 6px 12px; border-radius: 6px; background: #f1f5f9; transition: all 0.15s; }
    .nav-toc a:hover { background: #e2e8f0; color: #334155; }
    .stats-row { display: flex; gap: 24px; margin-bottom: 40px; padding: 20px 0; border-top: 1px solid #e2e8f0; border-bottom: 1px solid #e2e8f0; flex-wrap: wrap; }
    .stat { text-align: center; }
    .stat-value { font-size: 24px; font-weight: 700; color: #0f172a; }
    .stat-label { font-size: 11px; color: #64748b; text-transform: uppercase; }
    .at-a-glance { background: linear-gradient(135deg, #fef3c7 0%, #fde68a 100%); border: 1px solid #f59e0b; border-radius: 12px; padding: 20px 24px; margin-bottom: 32px; }
    .glance-title { font-size: 16px; font-weight: 700; color: #92400e; margin-bottom: 16px; }
    .glance-sections { display: flex; flex-direction: column; gap: 12px; }
    .glance-section { font-size: 14px; color: #78350f; line-height: 1.6; }
    .glance-section strong { color: #92400e; }
    .see-more { color: #b45309; text-decoration: none; font-size: 13px; white-space: nowrap; }
    .see-more:hover { text-decoration: underline; }
    .project-areas { display: flex; flex-direction: column; gap: 12px; margin-bottom: 32px; }
    .project-area { background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; }
    .area-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
    .area-name { font-weight: 600; font-size: 15px; color: #0f172a; }
    .area-count { font-size: 12px; color: #64748b; background: #f1f5f9; padding: 2px 8px; border-radius: 4px; }
    .area-desc { font-size: 14px; color: #475569; line-height: 1.5; }
    .narrative { background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin-bottom: 24px; }
    .narrative p { margin-bottom: 12px; font-size: 14px; color: #475569; line-height: 1.7; }
    .key-insight { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 12px 16px; margin-top: 12px; font-size: 14px; color: #166534; }
    .section-intro { font-size: 14px; color: #64748b; margin-bottom: 16px; }
    .hint { font-size: 13px; color: #64748b; margin-bottom: 12px; }
    .big-wins { display: flex; flex-direction: column; gap: 12px; margin-bottom: 24px; }
    .big-win { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 16px; }
    .big-win-title { font-weight: 600; font-size: 15px; color: #166534; margin-bottom: 8px; }
    .big-win-desc { font-size: 14px; color: #15803d; line-height: 1.5; }
    .friction-categories { display: flex; flex-direction: column; gap: 16px; margin-bottom: 24px; }
    .friction-category { background: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; padding: 16px; }
    .friction-title { font-weight: 600; font-size: 15px; color: #991b1b; margin-bottom: 6px; }
    .friction-desc { font-size: 13px; color: #7f1d1d; margin-bottom: 10px; }
    .friction-examples { margin: 0 0 0 20px; font-size: 13px; color: #334155; }
    .friction-examples li { margin-bottom: 4px; }
    .claude-md-section { background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 16px; margin-bottom: 20px; }
    .claude-md-section h3 { font-size: 14px; font-weight: 600; color: #1e40af; margin: 0 0 12px 0; }
    .claude-md-actions { margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid #dbeafe; }
    .copy-all-btn { background: #2563eb; color: white; border: none; border-radius: 4px; padding: 6px 12px; font-size: 12px; cursor: pointer; font-weight: 500; transition: all 0.2s; }
    .copy-all-btn:hover { background: #1d4ed8; }
    .copy-all-btn.copied { background: #16a34a; }
    .claude-md-item { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; padding: 10px 0; border-bottom: 1px solid #dbeafe; }
    .claude-md-item:last-child { border-bottom: none; }
    .claude-md-item label { display: flex; align-items: flex-start; gap: 8px; flex: 1; }
    .cmd-checkbox { margin-top: 2px; }
    .cmd-code { background: white; padding: 8px 12px; border-radius: 4px; font-size: 12px; color: #1e40af; border: 1px solid #bfdbfe; font-family: monospace; display: block; white-space: pre-wrap; word-break: break-word; flex: 1; }
    .cmd-why { font-size: 12px; color: #64748b; width: 100%; padding-left: 24px; margin-top: 4px; }
    .features-section, .patterns-section { display: flex; flex-direction: column; gap: 12px; margin: 16px 0; }
    .feature-card { background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 16px; }
    .pattern-card { background: #f0f9ff; border: 1px solid #7dd3fc; border-radius: 8px; padding: 16px; }
    .feature-title, .pattern-title { font-weight: 600; font-size: 15px; color: #0f172a; margin-bottom: 6px; }
    .feature-oneliner { font-size: 14px; color: #475569; margin-bottom: 8px; }
    .pattern-summary { font-size: 14px; color: #475569; margin-bottom: 8px; }
    .feature-why, .pattern-detail { font-size: 13px; color: #334155; line-height: 1.5; }
    .feature-examples { margin-top: 12px; }
    .feature-example { padding: 8px 0; border-top: 1px solid #d1fae5; }
    .feature-example:first-child { border-top: none; }
    .example-desc { font-size: 13px; color: #334155; margin-bottom: 6px; }
    .example-code-row { display: flex; align-items: flex-start; gap: 8px; }
    .example-code { flex: 1; background: #f1f5f9; padding: 8px 12px; border-radius: 4px; font-family: monospace; font-size: 12px; color: #334155; overflow-x: auto; white-space: pre-wrap; }
    .copyable-prompt-section { margin-top: 12px; padding-top: 12px; border-top: 1px solid #e2e8f0; }
    .copyable-prompt-row { display: flex; align-items: flex-start; gap: 8px; }
    .copyable-prompt { flex: 1; background: #f8fafc; padding: 10px 12px; border-radius: 4px; font-family: monospace; font-size: 12px; color: #334155; border: 1px solid #e2e8f0; white-space: pre-wrap; line-height: 1.5; }
    .feature-code { background: #f8fafc; padding: 12px; border-radius: 6px; margin-top: 12px; border: 1px solid #e2e8f0; display: flex; align-items: flex-start; gap: 8px; }
    .feature-code code { flex: 1; font-family: monospace; font-size: 12px; color: #334155; white-space: pre-wrap; }
    .pattern-prompt { background: #f8fafc; padding: 12px; border-radius: 6px; margin-top: 12px; border: 1px solid #e2e8f0; }
    .pattern-prompt code { font-family: monospace; font-size: 12px; color: #334155; display: block; white-space: pre-wrap; margin-bottom: 8px; }
    .prompt-label { font-size: 11px; font-weight: 600; text-transform: uppercase; color: #64748b; margin-bottom: 6px; }
    .copy-btn { background: #e2e8f0; border: none; border-radius: 4px; padding: 4px 8px; font-size: 11px; cursor: pointer; color: #475569; flex-shrink: 0; }
    .copy-btn:hover { background: #cbd5e1; }
    .charts-row { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin: 24px 0; }
    .chart-card { background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; }
    .chart-title { font-size: 12px; font-weight: 600; color: #64748b; text-transform: uppercase; margin-bottom: 12px; }
    .bar-row { display: flex; align-items: center; margin-bottom: 6px; }
    .bar-label { width: 100px; font-size: 11px; color: #475569; flex-shrink: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .bar-track { flex: 1; height: 6px; background: #f1f5f9; border-radius: 3px; margin: 0 8px; }
    .bar-fill { height: 100%; border-radius: 3px; }
    .bar-value { width: 28px; font-size: 11px; font-weight: 500; color: #64748b; text-align: right; }
    .empty { color: #94a3b8; font-size: 13px; }
    .horizon-section { display: flex; flex-direction: column; gap: 16px; }
    .horizon-card { background: linear-gradient(135deg, #faf5ff 0%, #f5f3ff 100%); border: 1px solid #c4b5fd; border-radius: 8px; padding: 16px; }
    .horizon-title { font-weight: 600; font-size: 15px; color: #5b21b6; margin-bottom: 8px; }
    .horizon-possible { font-size: 14px; color: #334155; margin-bottom: 10px; line-height: 1.5; }
    .horizon-tip { font-size: 13px; color: #6b21a8; background: rgba(255,255,255,0.6); padding: 8px 12px; border-radius: 4px; }
    .feedback-header { margin-top: 48px; color: #64748b; font-size: 16px; }
    .feedback-intro { font-size: 13px; color: #94a3b8; margin-bottom: 16px; }
    .feedback-section { margin-top: 16px; }
    .feedback-section h3 { font-size: 14px; font-weight: 600; color: #475569; margin-bottom: 12px; }
    .feedback-card { background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 12px; }
    .feedback-card.team-card { background: #eff6ff; border-color: #bfdbfe; }
    .feedback-card.model-card { background: #faf5ff; border-color: #e9d5ff; }
    .feedback-title { font-weight: 600; font-size: 14px; color: #0f172a; margin-bottom: 6px; }
    .feedback-detail { font-size: 13px; color: #475569; line-height: 1.5; }
    .feedback-evidence { font-size: 12px; color: #64748b; margin-top: 8px; }
    .fun-ending { background: linear-gradient(135deg, #fef3c7 0%, #fde68a 100%); border: 1px solid #fbbf24; border-radius: 12px; padding: 24px; margin-top: 40px; text-align: center; }
    .fun-headline { font-size: 18px; font-weight: 600; color: #78350f; margin-bottom: 8px; }
    .fun-detail { font-size: 14px; color: #92400e; }
    .collapsible-section { margin-top: 16px; }
    .collapsible-header { display: flex; align-items: center; gap: 8px; cursor: pointer; padding: 12px 0; border-bottom: 1px solid #e2e8f0; }
    .collapsible-header h3 { margin: 0; font-size: 14px; font-weight: 600; color: #475569; }
    .collapsible-arrow { font-size: 12px; color: #94a3b8; transition: transform 0.2s; }
    .collapsible-content { display: none; padding-top: 16px; }
    .collapsible-content.open { display: block; }
    .collapsible-header.open .collapsible-arrow { transform: rotate(90deg); }
    .standalone { margin: 24px 0; }
    .chart-note { font-size: 12px; color: #64748b; margin-top: 8px; }
    .parallel-stats { display: flex; gap: 24px; margin: 12px 0; }
    .parallel-copy { font-size: 13px; color: #475569; margin-top: 12px; }
    .purple { color: #7c3aed; }
    .time-title { display: flex; align-items: center; gap: 12px; }
    .time-title select, .time-title input { font-size: 12px; padding: 4px 8px; border-radius: 4px; border: 1px solid #e2e8f0; }
    .time-title input { display: none; width: 80px; }
    @media (max-width: 640px) { .charts-row { grid-template-columns: 1fr; } .stats-row { justify-content: center; } }
`

function javascript(hourCounts: string) {
  return `
    function toggleCollapsible(header) {
      header.classList.toggle('open');
      const content = header.nextElementSibling;
      content.classList.toggle('open');
    }
    function copyText(btn) {
      const code = btn.previousElementSibling;
      navigator.clipboard.writeText(code.textContent).then(() => {
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
      });
    }
    function copyCmdItem(idx) {
      const checkbox = document.getElementById('cmd-' + idx);
      if (checkbox) {
        const text = checkbox.dataset.text;
        navigator.clipboard.writeText(text).then(() => {
          const btn = checkbox.nextElementSibling.querySelector('.copy-btn');
          if (btn) { btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = 'Copy'; }, 2000); }
        });
      }
    }
    function copyAllCheckedClaudeMd() {
      const checkboxes = document.querySelectorAll('.cmd-checkbox:checked');
      const texts = [];
      checkboxes.forEach(cb => {
        if (cb.dataset.text) { texts.push(cb.dataset.text); }
      });
      const combined = texts.join('\\n');
      const btn = document.querySelector('.copy-all-btn');
      if (btn) {
        navigator.clipboard.writeText(combined).then(() => {
          btn.textContent = 'Copied ' + texts.length + ' items!';
          btn.classList.add('copied');
          setTimeout(() => { btn.textContent = 'Copy All Checked'; btn.classList.remove('copied'); }, 2000);
        });
      }
    }
    // Timezone chart data is locally aggregated and never loaded from user HTML.
    const utcHours = ${hourCounts};
    function updateHourHistogram(utcOffset) {
      if (!Number.isFinite(utcOffset)) return;
      const periods = [
        { label: "Morning (6-12)", range: [6,7,8,9,10,11] },
        { label: "Afternoon (12-18)", range: [12,13,14,15,16,17] },
        { label: "Evening (18-24)", range: [18,19,20,21,22,23] },
        { label: "Night (0-6)", range: [0,1,2,3,4,5] }
      ];
      const adjustedCounts = {};
      for (const hour of utcHours) {
        const newHour = Math.floor(((hour + utcOffset) % 24 + 24) % 24);
        adjustedCounts[newHour] = (adjustedCounts[newHour] || 0) + 1;
      }
      const periodCounts = periods.map(p => ({
        label: p.label,
        count: p.range.reduce((sum, h) => sum + (adjustedCounts[h] || 0), 0)
      }));
      const maxCount = Math.max(...periodCounts.map(p => p.count)) || 1;
      const container = document.getElementById('hour-histogram');
      if (!container) return;
      container.textContent = '';
      periodCounts.forEach(p => {
        const row = document.createElement('div');
        row.className = 'bar-row';
        const label = document.createElement('div');
        label.className = 'bar-label';
        label.textContent = p.label;
        const track = document.createElement('div');
        track.className = 'bar-track';
        const fill = document.createElement('div');
        fill.className = 'bar-fill';
        fill.style.width = (p.count / maxCount) * 100 + '%';
        fill.style.background = '#8b5cf6';
        track.appendChild(fill);
        const value = document.createElement('div');
        value.className = 'bar-value';
        value.textContent = p.count;
        row.appendChild(label);
        row.appendChild(track);
        row.appendChild(value);
        container.appendChild(row);
      });
    }
    document.getElementById('timezone-select').addEventListener('change', function() {
      const customInput = document.getElementById('custom-offset');
      if (this.value === 'custom') {
        customInput.style.display = 'inline-block';
        customInput.focus();
      } else {
        customInput.style.display = 'none';
        updateHourHistogram(Number(this.value));
      }
    });
    document.getElementById('custom-offset').addEventListener('change', function() {
      if (!this.value.trim()) return;
      updateHourHistogram(Number(this.value));
    });`
}
