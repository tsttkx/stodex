import type { Effort } from "./catalog/effort"

export const OUTPUT_FALLBACK_BUFFER = 4000;


export const ANTHROPIC_THINKING: Record<Effort, number> = {
	minimal: 1024,
	low: 4096,
	medium: 8192,
	high: 16384,
	xhigh: 32768,
	max: 32768,
};
