/**
 * `/idle-compact` arms a one-shot compaction, typically while an overnight run
 * is still working. Once Pi has been fully idle after the run settles, the
 * session is compacted so the morning starts with a slim context.
 *
 * - Wait: 57 min, 28 min for OpenAI providers, just under the prompt-cache
 *   TTL. Chosen when the wait starts.
 * - The summary is written by an ordinary turn that appends a hidden summary
 *   request to the conversation, so the provider serves the whole prefix from
 *   the warm cache (the Claude Code / Codex approach). Pi's own compaction
 *   sends a standalone uncached request instead.
 * - The result is a retain-none compaction: the summary plus the agent's last
 *   reply before it, verbatim.
 * - Any new run resets the wait; subagents run inside the parent run.
 * - Sending a message during the wait (you came back) disarms it, as does
 *   running the command again.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MIN = 60 * 1000;
const DEFAULT_IDLE_MS = 57 * MIN;
const OPENAI_IDLE_MS = 28 * MIN;
const STATUS_KEY = "idle-compact";
const REQUEST_TYPE = "idle-compact-request";

// Pi's SUMMARIZATION_PROMPT (core/compaction/compaction.ts, MIT), plus a no-tools line.
const SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.

Do not call tools. Reply with the summary only.`;

const idleMs = (ctx: ExtensionContext) =>
	ctx.model?.provider.startsWith("openai") ? OPENAI_IDLE_MS : DEFAULT_IDLE_MS;

const textOf = (message: { content: unknown }) =>
	Array.isArray(message.content)
		? message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n")
				.trim()
		: "";

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;

export default function idleCompact(pi: ExtensionAPI) {
	let armed = false;
	let ranSinceArm = false; // typing before any run is the task itself, not "coming back"
	let summarizing = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const clearTimer = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};

	const disarm = (ctx: ExtensionContext) => {
		armed = false;
		clearTimer();
		ctx.ui.setStatus(STATUS_KEY, undefined);
	};

	const showWaiting = (ctx: ExtensionContext) =>
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", "compact when idle"));

	const fire = (ctx: ExtensionContext) => {
		timer = undefined;
		// Busy again or work queued: the next agent_settled restarts the wait.
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return showWaiting(ctx);
		disarm(ctx);
		summarizing = true;
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", "writing summary"));
		pi.sendMessage({ customType: REQUEST_TYPE, content: SUMMARY_PROMPT, display: false }, { triggerTurn: true });
	};

	const startTimer = (ctx: ExtensionContext) => {
		clearTimer();
		const ms = idleMs(ctx);
		timer = setTimeout(() => fire(ctx), ms);
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", `compact @ ${new Date(Date.now() + ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`));
	};

	pi.registerCommand("idle-compact", {
		description: `Compact once Pi has been idle ${DEFAULT_IDLE_MS / MIN} min (OpenAI: ${OPENAI_IDLE_MS / MIN} min) after the current run (toggle)`,
		handler: async (_args, ctx) => {
			if (armed) {
				disarm(ctx);
				ctx.ui.notify("Idle compaction disarmed", "info");
				return;
			}
			armed = true;
			ranSinceArm = false;
			if (ctx.isIdle()) startTimer(ctx);
			else showWaiting(ctx);
			ctx.ui.notify(`Idle compaction armed: ${idleMs(ctx) / MIN} min after the run settles`, "info");
		},
	});

	pi.on("tool_call", () => {
		if (summarizing) return { block: true, reason: "Tools are disabled while writing the compaction summary.", terminate: true };
	});

	// The summary turn ends here: turn its reply into the compaction.
	pi.on("agent_before_settle", (event, ctx) => {
		if (!summarizing) return;
		summarizing = false;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		const messages = event.context.contextMessages;
		const requestIndex = messages.findLastIndex((m) => m.role === "custom" && m.customType === REQUEST_TYPE);
		const reply = messages[requestIndex + 1];
		const fail = (why: string) => void ctx.ui.notify(`Idle compaction failed: ${why}`, "error");

		if (event.outcome !== "completed") return fail(`summary turn ${event.outcome}`);
		if (requestIndex < 0 || requestIndex + 2 !== messages.length || reply?.role !== "assistant")
			return fail("summary turn did not end with a single reply");
		if (reply.stopReason !== "stop" || reply.content.some((block) => block.type === "toolCall"))
			return fail(`summary reply stopped with ${reply.stopReason}`);
		const summary = textOf(reply);
		if (!summary) return fail("summary reply was empty");

		const lastReply = messages.slice(0, requestIndex).findLast((m) => m.role === "assistant");
		const lastText = lastReply ? textOf(lastReply) : "";
		const { input, cacheRead, cacheWrite } = reply.usage;
		ctx.ui.notify(`Idle compaction done: ${k(cacheRead)} of ${k(input + cacheRead + cacheWrite)} prompt tokens from cache`, "info");
		return {
			entries: [
				...event.entries,
				{
					type: "compaction",
					summary: lastText ? `${summary}\n\n## Last Assistant Message (verbatim)\n\n${lastText}` : summary,
					firstKeptEntryId: null,
					// No usage: the summary reply is already in the session and billed there.
				},
			],
		};
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!armed) return;
		ranSinceArm = true;
		startTimer(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!armed) return;
		clearTimer();
		showWaiting(ctx);
	});

	// Typing during the wait means the user is back: keep the full context.
	pi.on("input", (event, ctx) => {
		if (!timer || !ranSinceArm || event.source === "extension") return;
		disarm(ctx);
		ctx.ui.notify("Idle compaction disarmed: welcome back", "info");
	});

	// A manual /compact already did the job.
	pi.on("session_compact", (event, ctx) => {
		if (armed && event.reason === "manual") disarm(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		summarizing = false;
		disarm(ctx);
	});
}
