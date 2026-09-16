/**
 * CoordinatorTaskPanel — Steerable list of background agents.
 *
 * Renders below the prompt input footer whenever local_agent tasks exist.
 * Visibility is supplied by the Stodex task projection: running tasks remain
 * present, while terminal tasks are retained until their eviction deadline.
 */

import figures from "figures"
import React from "react"
import { Box, Text, stringWidth, useTerminalSize, wrapText } from '@anthropic/ink';
import { formatDuration, formatNumber } from '../src-claude/utils/format';
import type { LocalAgentTask } from './tasks/types';

// Direct CCB figure values. Importing its environment-aware constants module
// crosses into non-UI service aliases that are unavailable in the Stodex TUI.
const BLACK_CIRCLE = process.platform === 'darwin' ? '⏺' : '●';

export function CoordinatorTaskPanel({
  tasks,
  selectedIndex,
  viewingAgentTaskID,
  onViewMain,
  onViewAgent,
  collapsedIDs,
  onExpandIdle,
}: {
  tasks: LocalAgentTask[]
  selectedIndex?: number
  viewingAgentTaskID?: string
  onViewMain: () => void
  onViewAgent: (id: string) => void
  collapsedIDs?: ReadonlySet<string>
  onExpandIdle?: () => void
}): React.ReactNode {
  // 1s tick: re-render for elapsed time. Terminal-task eviction belongs to
  // the Stodex task projection that supplied this visible list.
  const [, setTick] = React.useState(0)
  React.useEffect(() => {
    if (tasks.length === 0) return;
    const interval = setInterval(() => setTick((prev: number) => prev + 1), 1000);
    return () => clearInterval(interval);
  }, [tasks.length]);

  if (tasks.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      <MainLine
        isSelected={selectedIndex === 0}
        isViewed={viewingAgentTaskID === undefined}
        onClick={onViewMain}
      />
      {tasks.map((task, i) =>
        collapsedIDs?.has(task.id) ? (
          tasks.findIndex((candidate) => collapsedIDs.has(candidate.id)) === i ? (
            <Box key="collapsed-idle" onClick={onExpandIdle}>
              <Text dimColor={selectedIndex !== i + 1}>
                {selectedIndex === i + 1 ? figures.pointer + " " : "  "}
                {collapsedIDs.size} idle agents · Enter to expand
              </Text>
            </Box>
          ) : null
        ) : (
          <AgentLine
            key={task.id}
          task={task}
          name={task.name}
          isSelected={selectedIndex === i + 1}
          isViewed={viewingAgentTaskID === task.id}
          onClick={() => onViewAgent(task.id)}
          />
        ),
      )}
    </Box>
  )
}

function MainLine({
  isSelected,
  isViewed,
  onClick,
}: {
  isSelected?: boolean;
  isViewed?: boolean;
  onClick: () => void;
}): React.ReactNode {
  const [hover, setHover] = React.useState(false);
  const prefix = isSelected || hover ? figures.pointer + ' ' : '  ';
  const bullet = isViewed ? BLACK_CIRCLE : figures.circle;
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <Text dimColor={!isSelected && !isViewed && !hover} bold={isViewed}>
        {prefix}
        {bullet} main
      </Text>
    </Box>
  );
}

type AgentLineProps = {
  task: LocalAgentTask;
  name?: string;
  isSelected?: boolean;
  isViewed?: boolean;
  onClick?: () => void;
};

function AgentLine({ task, name, isSelected, isViewed, onClick }: AgentLineProps): React.ReactNode {
  const { columns } = useTerminalSize()
  const [hover, setHover] = React.useState(false)
  const isRunning = task.status !== 'completed' && task.status !== 'failed' && task.status !== 'killed';
  const startTime = finiteTime(task.startTime) ?? finiteTime(task.endTime) ?? Date.now();
  const pausedMs = 0
  const elapsedMs = Math.max(
    0,
    isRunning ? Date.now() - startTime - pausedMs : (finiteTime(task.endTime) ?? startTime) - startTime - pausedMs,
  );

  const elapsed = formatDuration(elapsedMs);
  const tokenCount = task.tokenCount

  // Derive direction arrow from activity state, same logic as Spinner
  const lastActivity = task.lastActivity
  const arrow = isRunning && lastActivity ? figures.arrowDown : figures.arrowUp;

  const tokenText = tokenCount !== undefined && tokenCount > 0 ? ` · ${arrow} ${formatNumber(tokenCount)} tokens` : '';

  const queuedCount = task.queuedCount
  const queuedText = queuedCount > 0 ? ` · ${queuedCount} queued` : '';

  // Stodex projects the effective Agent description at the data boundary.
  const displayDescription = task.description;

  const highlighted = isSelected || hover
  const prefix = highlighted ? figures.pointer + ' ' : '  ';
  const bullet = task.status === 'completed' || isViewed ? BLACK_CIRCLE : figures.circle;
  const dim = !highlighted && !isViewed

  // Keep the description on the left and reserve the right edge for usage.
  const namePart = name ? `${name}  ` : '';
  const hintPart = isSelected && !isViewed ? ` · x to ${isRunning ? 'stop' : 'clear'}` : '';
  const suffixPart = `${elapsed}${tokenText}${queuedText}${hintPart}`;
  const availableForDesc =
    columns - stringWidth(prefix) - stringWidth(`${bullet} `) - stringWidth(suffixPart) - 2;
  const truncated = wrapText(namePart + displayDescription, Math.max(0, availableForDesc), 'truncate-end');

  const line = (
    <Box width="100%" flexDirection="row" paddingRight={2}>
      <Box flexGrow={1} flexShrink={1}>
        <Text dimColor={dim} bold={isViewed} wrap="truncate-end">
          {prefix}
          <Text color={task.status === 'completed' ? 'success' : undefined}>{bullet}</Text> {truncated}
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text dimColor={dim} bold={isViewed}>
          {elapsed}
          {tokenText}
          {queuedCount > 0 && <Text color="warning">{queuedText}</Text>}
          {hintPart && <Text dimColor>{hintPart}</Text>}
        </Text>
      </Box>
    </Box>
  )

  if (!onClick) return line
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {line}
    </Box>
  );
}

function finiteTime(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}
