import * as React from 'react';
import type { LocalJSXCommandOnDone } from 'src/types/command.js';
import type { LocalJSXCommandContext } from '../../types/command.js';
import { ArtifactsMenu } from './ArtifactsMenu.js';
import { extractArtifacts } from './scanner.js';

export async function call(onDone: LocalJSXCommandOnDone, context: Pick<LocalJSXCommandContext, 'messages'>): Promise<React.ReactNode> {
  const messages = context.messages ?? [];
  const artifacts = extractArtifacts(messages);
  return <ArtifactsMenu artifacts={artifacts} onExit={onDone} />;
}
