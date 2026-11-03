import { MAX_SUMMARY_TOKENS } from "./compaction"
type Message = string
type Dialect = undefined
type Model = { contextWindow: number | null }
type Tokenizer = {
  countTokens(text: string, mode?: "strict"): number
  checkTokenBudget(text: string, budget: number): { fits: boolean; tokens: number; exact: boolean }
}
const serializeConversationForSummary = (messages: Message[], _dialect?: Dialect) => messages.join("\n\n")


/**
 * Fallback window for a model whose catalog entry carries no usable context
 * window; matches the smallest window any compaction-capable model ships with.
 */
const DEFAULT_SUMMARY_INPUT_WINDOW = 200_000;


/**
 * Floor for one summarization window, so a tiny model still makes progress.
 * Scaled down (never below 1k) for models whose window cannot host the full
 * floor next to the carried summary and output reserves.
 */
const MIN_SUMMARY_INPUT_TOKENS = 16_384;


/** Smallest window worth planning for `model`; below this, overflow recovery gives up. */
export function minSummaryInputTokens(model: Model): number {
	const window = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_SUMMARY_INPUT_WINDOW;
	return Math.min(MIN_SUMMARY_INPUT_TOKENS, Math.max(1_024, Math.floor(window / 8)));
}


/**
 * Usable conversation input for ONE summarization call: the summarizer's window
 * minus the summary it must emit, the previous summary it carries forward, and
 * prompt scaffolding. Providers tokenize differently from the local cl100k
 * estimate, so the window is discounted before the fixed reserves come off.
 */
export function summaryInputBudgetTokens(model: Model, maxTokens: number): number {
	const window = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_SUMMARY_INPUT_WINDOW;
	// 0.8, not "window minus reserves": provider tokenizers disagree with the
	// local cl100k estimate by a few percent, and being wrong here is a hard
	// 400 on the one call that is supposed to rescue an oversized session.
	return Math.max(minSummaryInputTokens(model), Math.floor(window * 0.8) - maxTokens - MAX_SUMMARY_TOKENS);
}


/**
 * Clamp one serialized window to the budget. Only reachable when a SINGLE
 * message serializes above the budget (an oversized paste): the alternative is
 * a provider rejection that no retry can clear, which strands the session with
 * a full window forever.
 */
export function clampConversationToBudget(text: string, budgetTokens: number, tokens: number, tokenizer: Tokenizer): string {
	if (tokens <= budgetTokens) return text;
	let keep = Math.min(text.length - 1, Math.floor((text.length * budgetTokens * 0.95) / tokens));
	while (keep > 0) {
		const truncated = `${text.slice(0, keep)}\n\n[... ${text.length - keep} more characters truncated]`;
		const budget = tokenizer.checkTokenBudget(truncated, budgetTokens);
		if (budget.fits) return truncated;
		// Prefixes can be denser than the original text; include the truncation
		// notice in every fit check and always make progress.
		keep = Math.min(keep - 1, Math.floor((keep * budgetTokens * 0.95) / budget.tokens));
	}
	return "";
}


/** One planned summarization call: its messages and the budget they were packed for. */
interface SummaryWindow {
	messages: Message[];
	budgetTokens: number;
	/** Serialization reused from the fit check, so the common path serializes once. */
	text?: string;
}


/**
 * Partition a conversation into windows that each fit `budgetTokens`, splitting
 * on message boundaries. Only called when the whole conversation does not fit —
 * the common single-window path never pays this per-message sizing pass.
 */
export function planSummaryWindows(
	messages: Message[],
	tokenizer: Tokenizer,
	dialect: Dialect | undefined,
	budgetTokens: number,
): Message[][] {
	const windows: Message[][] = [];
	let current: Message[] = [];
	let currentTokens = 0;
	for (const message of messages) {
		const tokens = tokenizer.countTokens(serializeConversationForSummary([message], dialect));
		if (currentTokens > 0 && currentTokens + tokens > budgetTokens) {
			windows.push(current);
			current = [];
			currentTokens = 0;
		}
		current.push(message);
		currentTokens += tokens;
	}
	if (current.length > 0) windows.push(current);
	return windows;
}

export async function generateSummary(input: {
  messages: string[]; model: Model; reserveTokens: number; previousSummary?: string; tokenizer: Tokenizer
  summarize: (text: string, previous: string | undefined, maxTokens: number) => Promise<string>
  isContextOverflow: (error: unknown) => boolean
}) {
  const currentMessages = input.messages
  const model = input.model
  const reserveTokens = input.reserveTokens
  const previousSummary = input.previousSummary
  return generate()
  async function generate() {
	const maxTokens = Math.min(Math.floor(0.8 * reserveTokens), MAX_SUMMARY_TOKENS);

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom app messages when caller provides a transformer).
	const llmMessages = currentMessages;
	const dialect = undefined;
	const tokenizer = input.tokenizer;
	const wholeConversation = serializeConversationForSummary(llmMessages, dialect);
	const budgetTokens = summaryInputBudgetTokens(model, maxTokens);
	// A span that outgrew the summarizer's window is summarized as a fold: each
	// window updates the summary carried out of the previous one, which is the
	// same contract the update prompt already implements for iterative
	// compaction. The alternative is a hard provider rejection on a prompt no
	// retry can shrink — the state a cross-provider compaction boundary
	// (see `prepareCompaction`) puts a long session into. One window is the
	// common case and costs exactly the one call it always did.
	const pending: SummaryWindow[] = tokenizer.checkTokenBudget(wholeConversation, budgetTokens).fits
		? [{ messages: llmMessages, budgetTokens, text: wholeConversation }]
		: planSummaryWindows(llmMessages, tokenizer, dialect, budgetTokens).map(messages => ({ messages, budgetTokens }));

	let carriedSummary = previousSummary;
	while (pending.length > 0) {
		const window = pending[0];
		const text = window.text ?? serializeConversationForSummary(window.messages, dialect);
		// A budget probe, not a raw count: a window whose bytes already fit needs
		// neither an exact count nor a split, and the oversized path supplies
		// the exact count used to size the next segment.
		const budget = tokenizer.checkTokenBudget(text, window.budgetTokens);
		// Byte estimates can undercount tokens. Repartition at message boundaries
		// before splitting a single message so later messages still reach the summarizer.
		if (!budget.fits && window.messages.length > 1) {
			const middle = Math.ceil(window.messages.length / 2);
			pending.splice(0, 1,
				{ messages: window.messages.slice(0, middle), budgetTokens: window.budgetTokens },
				{ messages: window.messages.slice(middle), budgetTokens: window.budgetTokens },
			);
			continue;
		}
		if (!budget.fits) {
			// A single page, log or user message can exceed the entire input
			// budget. Summarize every segment in order; truncating a prefix here
			// silently loses late errors, findings and explicit user constraints.
			let split = Math.min(
				text.length - 1,
				Math.max(1, Math.floor(text.length * window.budgetTokens * 0.9 / budget.tokens)),
			);
			if (text.charCodeAt(split - 1) >= 0xd800 && text.charCodeAt(split - 1) <= 0xdbff) split--;
			if (split <= 0) throw new Error("Compaction input cannot fit a single character in the summary window");
			pending.splice(0, 1,
				{ messages: [text.slice(0, split)], budgetTokens: window.budgetTokens },
				{ messages: [text.slice(split)], budgetTokens: window.budgetTokens },
			);
			continue;
		}
		try {
			carriedSummary = await input.summarize(text, carriedSummary, maxTokens);
		} catch (error) {
			// The catalog window can overstate what the provider actually accepts:
			// `claude-sonnet-4-5` advertises 1M but is beta-gated to 200k on OAuth
			// credentials (see `anthropic.ts` — the 1M beta is never advertised).
			// Halve and re-plan rather than failing the whole compaction on a
			// window size only the provider can tell us is wrong.
			// Halve what was actually SENT, not the budget it was planned against:
			// the rejection proves the plan was fiction, so converging on the real
			// cap must not spend a call per level of an imaginary ladder. The cheap
			// fit path never counted this window, so pay for the exact size here —
			// one tokenization is nothing against the provider round trip already lost.
			const sentTokens = budget.exact ? budget.tokens : tokenizer.countTokens(text, "strict");
			const halved = Math.floor(Math.min(window.budgetTokens, sentTokens) / 2);
			if (
				!input.isContextOverflow(error) ||
				halved < minSummaryInputTokens(model)
			) {
				throw error;
			}
			pending.splice(
				0,
				1,
				...planSummaryWindows(window.messages, tokenizer, dialect, halved).map(messages => ({
					messages,
					budgetTokens: halved,
				})),
			);
			continue;
		}
		pending.shift();
	}
	return carriedSummary ?? "";
}
}
