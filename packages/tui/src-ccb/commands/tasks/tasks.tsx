import * as React from 'react';
import type { LocalJSXCommandContext } from '../../types/command.js';
import { BackgroundTasksDialog } from '../../components/tasks/BackgroundTasksDialog.js';
import type { LocalJSXCommandOnDone } from '../../types/command.js';

export async function call(onDone: LocalJSXCommandOnDone, _context: LocalJSXCommandContext): Promise<React.ReactNode> {
  return <BackgroundTasksDialog onDone={onDone} />;
}
