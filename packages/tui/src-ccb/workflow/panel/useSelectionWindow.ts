import { useState } from 'react';

/** Keep selection visible without moving the window until it crosses an edge. */
export function useSelectionWindow(selectedIndex: number, length: number, visibleCount: number) {
  const [start, setStart] = useState(0);
  const count = Math.max(1, Math.floor(visibleCount));
  const selected = Math.max(0, Math.min(selectedIndex, length - 1));
  const offset = Math.max(0, Math.min(start, length - count));
  const next = selected < offset ? selected : selected >= offset + count ? selected - count + 1 : offset;
  // Reconcile during render so selection and its window reach the terminal in one commit.
  if (next !== start) setStart(next);
  return { start: next, end: next + count };
}
