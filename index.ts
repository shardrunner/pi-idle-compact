/**
 * `/idle-compact` arms a one-shot compaction, typically while an overnight run
 * is still working. Once Pi has been fully idle after the run settles, the
 * session is compacted so the morning starts with a slim context.
 *
 * - Wait: 57 min, 28 min for OpenAI providers, just under the prompt-cache
 *   TTL: come back earlier and the full context is still cheap to continue;
 *   later it is cold anyway. Pi's summary request never uses the cache.
 *   Chosen when the wait starts.
 * - Any new run resets the wait; subagents run inside the parent run.
 * - Sending a message during the wait (you came back) disarms it, as does
 *   running the command again.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MIN = 60 * 1000;
const DEFAULT_IDLE_MS = 57 * MIN;
const OPENAI_IDLE_MS = 28 * MIN;
const STATUS_KEY = "idle-compact";

const idleMs = (ctx: ExtensionContext) =>
	ctx.model?.provider.startsWith("openai") ? OPENAI_IDLE_MS : DEFAULT_IDLE_MS;

export default function idleCompact(pi: ExtensionAPI) {
	let armed = false;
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
		ctx.compact({
			onComplete: () => ctx.ui.notify("Idle compaction done", "info"),
			onError: (error) => ctx.ui.notify(`Idle compaction failed: ${error.message}`, "error"),
		});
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
			if (ctx.isIdle()) startTimer(ctx);
			else showWaiting(ctx);
			ctx.ui.notify(`Idle compaction armed: ${idleMs(ctx) / MIN} min after the run settles`, "info");
		},
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (armed) startTimer(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!armed) return;
		clearTimer();
		showWaiting(ctx);
	});

	// Typing during the wait means the user is back: keep the full context.
	pi.on("input", (event, ctx) => {
		if (!timer || event.source === "extension") return;
		disarm(ctx);
		ctx.ui.notify("Idle compaction disarmed: welcome back", "info");
	});

	// A manual /compact already did the job.
	pi.on("session_compact", (event, ctx) => {
		if (armed && event.reason === "manual") disarm(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => disarm(ctx));
}
