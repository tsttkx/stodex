import { expect, test } from 'bun:test';
import React from 'react';
import chalk from 'chalk';
import { PassThrough } from 'node:stream';
import { Box, instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from '@anthropic/ink';
import type { GlobalEvent } from '@opencode-ai/sdk/v2';
import type { Frame } from '../../ink/src/core/frame';
import { cellAt } from '../../ink/src/core/screen';
import type { StylePool } from '../../ink/src/core/screen';
import { WorkflowsPanel } from '../src-ccb/workflow/panel/WorkflowsPanel';
import type { RunProgress } from '../src-ccb/workflow/progress/store';
import { TuiApp } from '../src-ink/app';
import { AppStateProvider } from '../src-ink/state';
import { TuiConfig } from '../src-ink/config';
import type { TuiInput } from '../src-ink/types';
import { ClaudeAppStateProvider } from '../src-claude/stodex/runtime';
import { DEFAULT_BINDINGS } from '../src-ink/claude/defaultBindings';

const loadBindings = () => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] });
const subscribeToChanges = () => () => {};

test.each([[100, 24], [60, 18], [60, 12]])('long Workflow stop confirmation remains readable at %s×%s', async (columns, rows) => {
  const run = workflow('Only run');
  const killed: number[] = [];
  const killedRuns: string[] = [];
  const harness = mount(
    <Box height={rows} flexDirection="column" overflow="hidden">
      <WorkflowsPanel availableRows={rows} onDone={() => {}} adapter={{
        runs: [run], activeAgentSessionId: run.agents[39]!.sessionId,
        killAgent: (_runId, id) => { killed.push(id); return true; },
        kill: runId => { killedRuns.push(runId); },
      }} />
    </Box>, columns, rows,
  );
  try {
    await waitFor(harness, text => text.includes('Agent-40'));
    await Bun.sleep(100);
    await press(harness, 'x');
    expect(harness.frame()).toContain('Kill agent "Agent-40"?');
    expect(harness.frame()).toContain('Press y to confirm, or n/Esc to cancel.');
    expect(harness.frame()).not.toContain('Agent-39');
    await press(harness, '\x1b');
    expect(harness.frame()).toContain('Agent-40');
    expect(killed).toEqual([]);
    await press(harness, 'K');
    expect(harness.frame()).toContain('Kill workflow "Only run"?');
    await press(harness, 'n');
    expect(harness.frame()).toContain('Agent-40');
    expect(killedRuns).toEqual([]);
    await press(harness, 'x');
    await press(harness, '\r');
    expect(killed).toEqual([40]);
    await press(harness, 'K');
    await press(harness, 'y');
    expect(killedRuns).toEqual(['Only run']);
  } finally { harness.cleanup(); }
});

test.each(['/workflow', '/tasks'])('Workflow navigation survives question and permission dialogs from %s', async command => {
  const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER;
  const level = chalk.level;
  process.env.CLAUDE_CODE_NO_FLICKER = '1';
  chalk.level = 3;
  const events: { emit?: (event: GlobalEvent) => void } = {};
  const requests: string[] = [];
  const root = { id: 'workflow-navigation-root', slug: 'workflow-navigation-root', projectID: 'project', directory: 'D:\\techCode', title: 'Workflow navigation', version: '1', time: { created: 1, updated: 1 } };
  const input: TuiInput = {
    url: 'http://stodex.test', args: { sessionID: root.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async handler => { events.emit = handler; return () => {}; } },
    fetch: async request => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname;
      requests.push(pathname);
      if (pathname === '/config/providers') return Response.json({ providers: [], default: {} });
      if (pathname === '/session') return Response.json([root]);
      if (pathname === '/session/status') return Response.json({ [root.id]: { type: 'idle' } });
      if (pathname === '/experimental/coordinator/state') return Response.json({ tasks: [], jobs: [] });
      if (pathname === '/experimental/dynamic-workflow/state') return Response.json({ named: [], runs: [workflow('First run'), workflow('Second run')] });
      return Response.json([]);
    },
  };
  const harness = mount(<ClaudeAppStateProvider><AppStateProvider input={input}><TuiApp input={input} onExit={() => {}} /></AppStateProvider></ClaudeAppStateProvider>, 100, 24);
  const selectedAgent = () => {
    const screen = harness.ink.frontFrame.screen;
    return harness.frame().split('\n').flatMap((line, row) => [...line.matchAll(/Agent-\d{2}/g)].flatMap(match => {
      const cell = cellAt(screen, match.index, row)!;
      return harness.ink.stylePool.get(cell.styleId).some(style => style.code.includes('48;')) ? [match[0]] : [];
    }));
  };
  try {
    for (const character of command) await press(harness, character, 10);
    await press(harness, '\r');
    if (command === '/tasks') {
      await waitFor(harness, text => text.includes('Background tasks') && text.includes('First run'));
      await press(harness, '\r');
    }
    await waitFor(harness, text => text.includes('Phases') && text.includes('Agent-01'));
    await press(harness, '\t');
    await press(harness, '\x1b[B');
    await press(harness, '\x1b[B');
    await press(harness, '\x1b[C');
    for (let index = 0; index < 7; index++) await press(harness, '\x1b[B');
    expect(harness.frame()).toContain('Phase-2 · 10 agents');
    expect(selectedAgent()).toEqual(['Agent-18']);
    const before = harness.frame();
    for (const kind of ['question', 'permission']) {
      if (kind === 'question') events.emit?.({ directory: root.directory, payload: { type: 'question.asked', properties: {
        id: 'navigation-question', sessionID: root.id,
        questions: [{ header: 'Continue', question: 'Keep reviewing the workflow?', options: [{ label: 'Yes', description: 'Continue review' }, { label: 'No', description: 'Stop review' }], multiple: false }],
        tool: { messageID: 'navigation-message', callID: 'navigation-call' },
      } } });
      if (kind === 'permission') events.emit?.({ directory: root.directory, payload: { type: 'permission.asked', properties: {
        id: 'navigation-permission', sessionID: root.id, permission: 'bash', patterns: ['bun test'], metadata: {}, always: [],
      } } });
      await waitFor(harness, text => text.includes(kind === 'question' ? 'Keep reviewing the workflow?' : 'PowerShell command'));
      await press(harness, '\r');
      await waitFor(harness, text => text.includes('Phase-2 · 10 agents'));
      expect(selectedAgent()).toEqual(['Agent-18']);
      expect(harness.frame().split('\n').find(line => line.includes('agents ·'))).toContain('Second run');
      expect(harness.frame().includes('Workflow detail')).toBe(before.includes('Workflow detail'));
    }
    expect(requests).toContain('/question/navigation-question/reply');
    expect(requests).toContain('/permission/navigation-permission/reply');
    await press(harness, '\x1b[B');
    expect(selectedAgent()).toEqual(['Agent-19']);
    await press(harness, 'x');
    expect(harness.frame()).toContain('Kill agent "Agent-19"?');
    await press(harness, '\x1b');
    expect(selectedAgent()).toEqual(['Agent-19']);
  } finally {
    harness.cleanup(); chalk.level = level;
    if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER;
    else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen;
  }
}, 30000);

function workflow(name: string): RunProgress {
  return {
    runId: name, workflowName: name, status: 'running', phases: [], declaredPhases: ['Phase-1', 'Phase-2', 'Phase-3', 'Phase-4'], currentPhase: null,
    agents: Array.from({ length: 40 }, (_, index) => ({ id: index + 1, label: `Agent-${String(index + 1).padStart(2, '0')}`, phase: `Phase-${Math.floor(index / 10) + 1}`, status: 'running', sessionId: `${name}-child-${index + 1}` })),
    agentCount: 40, startedAt: Date.now(), updatedAt: Date.now(),
  };
}

function mount(view: React.ReactNode, columns: number, rows: number) {
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  stdout.on('data', () => {});
  const instance = renderSync(<ThemeProvider initialState="dark"><KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>{view}</KeybindingSetup></ThemeProvider>, { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false });
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame; stylePool: StylePool; setAltScreenActive: (active: boolean) => void };
  ink.setAltScreenActive(true);
  return {
    stdin, stdout, ink,
    frame: () => {
      const screen = ink.frontFrame.screen;
      return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? '').join('')).join('\n');
    },
    cleanup: () => { instance.unmount(); instance.cleanup(); },
  };
}

async function press(harness: ReturnType<typeof mount>, key: string, delay = 100) {
  harness.stdin.write(key); await Bun.sleep(delay);
}

async function waitFor(harness: ReturnType<typeof mount>, check: (text: string) => boolean) {
  for (let index = 0; index < 80; index++) {
    if (check(harness.frame())) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for frame:\n${harness.frame()}`);
}
