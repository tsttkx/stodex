/**
 * CoordinatorTaskPanel — Steerable list of background agents.
 *
 * Renders below the prompt input footer whenever local_agent tasks exist.
 * Visibility is supplied by the Stodex task projection: running tasks remain
 * present, while terminal tasks are retained until their eviction deadline.
 */

import figures from 'figures';
import * as React from 'react';
import { Box, Text, stringWidth, useTerminalSize, wrapText } from '@anthropic/ink';
import { formatDuration, formatNumber } from '../src-claude/utils/format';
import type { LocalAgentTask } from './tasks/types';

// Direct CCB figure values. Importing its environment-aware constants module
// crosses into non-UI service aliases that are unavailable in the Stodex TUI.
const BLACK_CIRCLE = process.platform === 'darwin' ? '⏺' : '●';
const PLAY_ICON = '▶';
const PAUSE_ICON = '⏸';

export function CoordinatorTaskPanel({
  tasks,
  selectedIndex,
  viewingAgentTaskID,
  onViewMain,
  onViewAgent,
}: {
  tasks: LocalAgentTask[];
  selectedIndex?: number;
  viewingAgentTaskID?: string;
  onViewMain: () => void;
  onViewAgent: (id: string) => void;
}): React.ReactNode {
  // 1s tick: re-render for elapsed time. Terminal-task eviction belongs to
  // the Stodex task projection that supplied this visible list.
  const [, setTick] = React.useState(0);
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
      {tasks.map((task, i) => (
        <AgentLine
          key={task.id}
          task={task}
          name={task.name}
          isSelected={selectedIndex === i + 1}
          isViewed={viewingAgentTaskID === task.id}
          onClick={() => onViewAgent(task.id)}
        />
      ))}
    </Box>
  );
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
  const { columns } = useTerminalSize();
  const [hover, setHover] = React.useState(false);
  const isRunning = task.status !== 'completed' && task.status !== 'failed' && task.status !== 'killed';
  const startTime = finiteTime(task.startTime) ?? finiteTime(task.endTime) ?? Date.now();
  const pausedMs = 0;
  const elapsedMs = Math.max(
    0,
    isRunning ? Date.now() - startTime - pausedMs : (finiteTime(task.endTime) ?? startTime) - startTime - pausedMs,
  );

  const elapsed = formatDuration(elapsedMs);
  const tokenCount = task.tokenCount;

  // Derive direction arrow from activity state, same logic as Spinner
  const lastActivity = task.lastActivity;
  const arrow = lastActivity ? figures.arrowDown : figures.arrowUp;

  const tokenText = tokenCount !== undefined && tokenCount > 0 ? ` · ${arrow} ${formatNumber(tokenCount)} tokens` : '';

  const queuedCount = task.queuedCount;
  const queuedText = queuedCount > 0 ? ` · ${queuedCount} queued` : '';

  // Stodex projects the effective Agent description at the data boundary.
  const displayDescription = task.description;

  const highlighted = isSelected || hover;
  const prefix = highlighted ? figures.pointer + ' ' : '  ';
  const bullet = isViewed ? BLACK_CIRCLE : figures.circle;
  const dim = !highlighted && !isViewed;

  const sep = isRunning ? PLAY_ICON : PAUSE_ICON;
  // Name is the steering handle — kept out of truncation and undimmed so it
  // stays readable even when the row is inactive. Short by convention (the
  // Agent tool prompt asks for "one or two words, lowercase").
  const namePart = name ? `${name}: ` : '';
  const hintPart = isSelected && !isViewed ? ` · x to ${isRunning ? 'stop' : 'clear'}` : '';
  const suffixPart = ` ${sep} ${elapsed}${tokenText}${queuedText}${hintPart}`;
  const availableForDesc =
    columns - stringWidth(prefix) - stringWidth(`${bullet} `) - stringWidth(namePart) - stringWidth(suffixPart);
  const truncated = wrapText(displayDescription, Math.max(0, availableForDesc), 'truncate-end');

  const line = (
    <Text dimColor={dim} bold={isViewed}>
      {prefix}
      {bullet}{' '}
      {name && (
        <>
          <Text dimColor={false} bold>
            {name}
          </Text>
          {': '}
        </>
      )}
      {truncated} {sep} {elapsed}
      {tokenText}
      {queuedCount > 0 && <Text color="warning">{queuedText}</Text>}
      {hintPart && <Text dimColor>{hintPart}</Text>}
    </Text>
  );

  if (!onClick) return line;
  return (
    <Box onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {line}
    </Box>
  );
}

function finiteTime(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}
