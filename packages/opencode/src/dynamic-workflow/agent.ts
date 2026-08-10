const COORDINATOR_AGENTS = new Set(["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"])

export function resolveDynamicWorkflowAgent(agentType?: string) {
  if (!agentType || COORDINATOR_AGENTS.has(agentType)) return "general"
  return agentType
}
