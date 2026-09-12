import type { LocalJSXCommandCall } from '../../types/command.js';
import { useMemo, useState, useSyncExternalStore } from 'react';
import type { LocalJSXCommandOnDone } from '../../../src-claude/types/command-result.js';
import { SentryErrorBoundary } from '../../components/SentryErrorBoundary.js';
import { WorkflowsPanel } from './WorkflowsPanel.js';
import { getWorkflowService } from '../service.js';

/**
 * local-jsx call for /workflows: builds the panel element and returns it for Ink to render.
 *
 * Wrapped in SentryErrorBoundary: when useSyncExternalStore / listNamed / child components
 * throw, the exception must not break through to the REPL top level and crash the whole session; the boundary falls back to a local error card.
 * onDone/context are injected by the command runtime; args is unused (the panel has no parameterized behavior).
 */
export const call: LocalJSXCommandCall = async (onDone, context, _args) => (
  <SentryErrorBoundary name="WorkflowsPanel">
    <NativeWorkflowsPanel onDone={onDone} />
  </SentryErrorBoundary>
);

function NativeWorkflowsPanel({ onDone }: { onDone: LocalJSXCommandOnDone }) {
  const [service] = useState(getWorkflowService);
  const runs = useSyncExternalStore(service.subscribe, service.listRuns, service.listRuns);
  const adapter = useMemo(() => ({
    runs,
    load: () => service.loadPersistedRuns(),
    kill: (runId: string) => service.kill(runId),
    killAgent: (runId: string, agentId: number) => service.killAgent(runId, agentId),
  }), [runs, service]);
  return <WorkflowsPanel onDone={onDone} adapter={adapter} />;
}
