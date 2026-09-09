import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { useRegisterOverlay } from '../src-claude/context/overlayContext.js';
import type { TimestampedHistoryEntry } from '../src-claude/history';
import { useAppActions } from './state';
import { useTerminalSize } from '../src-claude/hooks/useTerminalSize.js';
import { stringWidth } from '../src-claude/ink/stringWidth.js';
import { wrapAnsi } from '../src-claude/ink/wrapAnsi.js';
import { Box, Text, useInput } from '@anthropic/ink';
import { logEvent } from '../src-claude/services/analytics/index.js';
import type { HistoryEntry } from '../src-claude/utils/config.js';
import { formatRelativeTimeAgo, truncateToWidth } from '../src-claude/utils/format.js';
import { FuzzyPicker } from '../src-claude/components/design-system/FuzzyPicker.js';
type Props = {
  initialQuery?: string;
  onSelect: (entry: HistoryEntry) => void;
  onCancel: () => void;
};
const PREVIEW_ROWS = 6;
const AGE_WIDTH = 8;
type Item = {
  entry: TimestampedHistoryEntry;
  display: string;
  lower: string;
  firstLine: string;
  age: string;
};
export function HistorySearchDialog({
  initialQuery,
  onSelect,
  onCancel
}: Props): React.ReactNode {
  useRegisterOverlay('history-search', true);
  const actions = useAppActions();
  const {
    columns, rows
  } = useTerminalSize();
  const [scope, setScope] = useState<'everywhere' | 'project'>('everywhere');
  useInput((input, key) => { if (key.ctrl && input === 's') setScope(current => current === 'everywhere' ? 'project' : 'everywhere'); });
  const [loadError, setLoadError] = useState<string>();
  const [items, setItems] = useState<Item[] | null>(null);
  const [query, setQuery] = useState(initialQuery ?? '');
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setItems(null);
      setLoadError(undefined);
      const reader = actions.getPromptHistory(scope);
      const loaded: Item[] = [];
      for await (const entry of reader) {
        if (cancelled) {
          void reader.return(undefined);
          return;
        }
        const display = entry.display;
        const nl = display.indexOf('\n');
        const age = formatRelativeTimeAgo(new Date(entry.timestamp));
        loaded.push({
          entry,
          display,
          lower: display.toLowerCase(),
          firstLine: nl === -1 ? display : display.slice(0, nl),
          age: age + ' '.repeat(Math.max(0, AGE_WIDTH - stringWidth(age)))
        });
      }
      if (!cancelled) setItems(loaded);
    })().catch(error => { if (!cancelled) { setItems([]); setLoadError(`Unable to load history: ${String(error)}`); } });
    return () => {
      cancelled = true;
    };
  }, [scope]);
  const filtered = useMemo(() => {
    if (!items) return [];
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const exact: Item[] = [];
    const fuzzy: Item[] = [];
    for (const item of items) {
      if (item.lower.includes(q)) {
        exact.push(item);
      } else if (isSubsequence(item.lower, q)) {
        fuzzy.push(item);
      }
    }
    return exact.concat(fuzzy);
  }, [items, query]);
  const previewOnRight = columns >= 100;
  const listWidth = previewOnRight ? Math.floor((columns - 6) * 0.5) : columns - 6;
  const rowWidth = Math.max(20, listWidth - AGE_WIDTH - 1);
  const previewWidth = previewOnRight ? Math.max(20, columns - listWidth - 12) : Math.max(20, columns - 10);
  return <Box width={columns} flexShrink={0}><FuzzyPicker visibleCount={previewOnRight ? 8 : Math.max(2, Math.min(8, rows - 11 - PREVIEW_ROWS - 2))} listWidth={previewOnRight ? listWidth : undefined} title={`Search prompts · ${scope === "everywhere" ? "everywhere" : "this project"}`} extraHints={<Text>ctrl+s to scope</Text>} placeholder="Filter history…" initialQuery={initialQuery} items={filtered} getKey={item_0 => `${item_0.entry.timestamp}:${item_0.display}`} onQueryChange={setQuery} onSelect={item_1 => {
    logEvent('tengu_history_picker_select', {
      result_count: filtered.length,
      query_length: query.length
    });
    void item_1.entry.resolve().then(onSelect);
  }} onCancel={onCancel} emptyMessage={q_0 => loadError ? loadError : items === null ? 'Loading…' : q_0 ? 'No matching prompts' : 'No history yet'} selectAction="use" direction="up" previewPosition={previewOnRight ? 'right' : 'bottom'} renderItem={(item_2, isFocused) => <Text>
          <Text dimColor>{item_2.age}</Text>
          <Text color={isFocused ? 'suggestion' : undefined}>
            {' '}
            {truncateToWidth(item_2.firstLine, rowWidth)}
          </Text>
        </Text>} renderPreview={item_3 => {
    const wrapped = wrapAnsi(item_3.display, previewWidth, {
      hard: true
    }).split('\n').filter(l => l.trim() !== '');
    const overflow = wrapped.length > PREVIEW_ROWS;
    const shown = wrapped.slice(0, overflow ? PREVIEW_ROWS - 1 : PREVIEW_ROWS);
    const more = wrapped.length - shown.length;
    return <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} height={PREVIEW_ROWS + 2}>
            {shown.map((row, i) => <Text key={i} dimColor>
                {row}
              </Text>)}
            {more > 0 && <Text dimColor>{`… +${more} more lines`}</Text>}
          </Box>;
  }} /></Box>;
}
function isSubsequence(text: string, query: string): boolean {
  let j = 0;
  for (let i = 0; i < text.length && j < query.length; i++) {
    if (text[i] === query[j]) j++;
  }
  return j === query.length;
}
