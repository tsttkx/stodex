// Copied from the CCB workflow engine boundary. Claude's published source
// references this module even when the workflow feature is disabled.
export const WORKFLOW_TOOL_NAME = 'Workflow'
export const WORKFLOW_DIR_NAME = '.claude/workflows'
export const WORKFLOW_RUNS_DIR = '.claude/workflow-runs'
export const WORKFLOW_SCRIPT_EXTENSIONS = ['.ts', '.js', '.mjs'] as const
export const DEFAULT_MAX_CONCURRENCY = 3
export const MAX_CONCURRENCY_CAP = 16
export const MAX_TOTAL_AGENTS = 1000
export const MAX_ITEMS_PER_CALL = 4096
