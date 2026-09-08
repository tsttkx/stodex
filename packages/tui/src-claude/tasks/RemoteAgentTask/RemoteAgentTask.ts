// Remote/CCR agents are not available in Stodex. Keep the copied task API
// compatible by reusing the CCB task surface, whose implementation already
// handles disabled remote sessions and UI state without changing Claude's
// presentation components.
export * from '../../../src-ccb/tasks/RemoteAgentTask/RemoteAgentTask.js'
