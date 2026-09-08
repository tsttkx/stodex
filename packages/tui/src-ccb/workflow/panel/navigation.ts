import { createContext } from 'react';
import type { RefObject } from 'react';
import type { FocusColumn } from './useWorkflowKeyboard.js';

export type WorkflowNavigation = {
  activeRunId: string | null;
  focusColumn: FocusColumn;
  selectedPhaseIndex: number;
  selectedAgentIndex: number;
  requestedRunId?: string;
  requestedAgentSessionId?: string;
};

// The host retains navigation while a higher-priority question or permission replaces the panel.
export const WorkflowNavigationContext = createContext<RefObject<WorkflowNavigation | undefined> | undefined>(undefined);
