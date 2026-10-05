import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useTerminalViewport } from '../hooks/use-terminal-viewport.js';
import { Box, type DOMElement, measureElement } from '../index.js';

type Props = {
  children: React.ReactNode;
  lock?: 'always' | 'offscreen';
};

export function Ratchet({ children, lock = 'always' }: Props): React.ReactNode {
  const [viewportRef, { isVisible }] = useTerminalViewport();
  const { rows } = useTerminalSize();
  const innerRef = useRef<DOMElement | null>(null);
  const maxHeight = useRef(0);
  const [minHeight, setMinHeight] = useState(0);

  const outerRef = useCallback(
    (el: DOMElement | null) => {
      viewportRef(el);
    },
    [viewportRef],
  );

  const engaged = lock === 'always' || !isVisible;

  useLayoutEffect(() => {
    if (!innerRef.current) {
      return;
    }
    const { height } = measureElement(innerRef.current);
    const nextHeight = Math.min(Math.max(height, maxHeight.current), rows);
    if (nextHeight !== maxHeight.current) {
      maxHeight.current = nextHeight;
      setMinHeight(maxHeight.current);
    }
  });

  return (
    <Box minHeight={engaged ? minHeight : undefined} ref={outerRef}>
      <Box ref={innerRef} flexDirection="column">
        {children}
      </Box>
    </Box>
  );
}
