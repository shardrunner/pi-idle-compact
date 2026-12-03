import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import idleCompact from "./index.ts";

type Handler = (event: any, ctx: any) => any;

function setup() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const sent: { message: any; options: any }[] = [];
	const notes: { msg: string; level: string }[] = [];
	const state = { idle: true };
	const ctx = {
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		model: { provider: "anthropic" },
		ui: {
			setStatus() {},
			notify: (msg: string, level: string) => notes.push({ msg, level }),
			theme: { fg: (_color: string, text: string) => text },
		},
	};
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, def: any) => commands.set(name, def),
		sendMessage: (message: any, options: any) => sent.push({ message, options }),
	};
	idleCompact(pi as any);
	const emit = (event: string, payload: any = {}) => handlers.get(event)?.map((h) => h({ type: event, ...payload }, ctx));
	const command = (name: string) => commands.get(name)!.handler("", ctx);
	return { ctx, emit, command, sent, notes, state };
}

const text = (t: string) => [{ type: "text", text: t }];
const assistant = (content: any[], stopReason = "stop") => ({
	role: "assistant",
	content,
	stopReason,
	usage: { input: 10, output: 500, cacheRead: 90_000, cacheWrite: 0 },
});

/** Arms while running, settles, waits out the idle timer: the summary turn has been requested. */
async function untilSummaryRequested() {
	const t = setup();
	t.state.idle = false;
	await t.command("idle-compact");
	t.state.idle = true;
	t.emit("agent_settled", { aborted: false });
	mock.timers.tick(57 * 60 * 1000);
	return t;
}

const settle = (t: ReturnType<typeof setup>, contextMessages: any[], outcome = "completed") =>
	t.emit("agent_before_settle", { entries: [], continue: false, outcome, context: { contextMessages } })![0];

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
afterEach(() => mock.timers.reset());

test("summary turn becomes a retain-none compaction with the last reply verbatim", async () => {
	const t = await untilSummaryRequested();
	assert.equal(t.sent.length, 1);
	const request = t.sent[0]!;
	assert.equal(request.options.triggerTurn, true);
	assert.equal(request.message.display, false);

	// Tools are blocked during the summary turn.
	assert.deepEqual(t.emit("tool_call", { toolName: "bash" })![0], {
		block: true,
		reason: "Tools are disabled while writing the compaction summary.",
		terminate: true,
	});

	const result = settle(t, [
		{ role: "user", content: text("do the overnight task") },
		assistant(text("Overnight result: all 12 tests pass.")),
		{ role: "custom", customType: request.message.customType, content: request.message.content },
		assistant([{ type: "thinking", thinking: "..." }, ...text("## Goal\nSummary body")]),
	]);
	const [entry] = result.entries;
	assert.equal(entry.type, "compaction");
	assert.equal(entry.firstKeptEntryId, null);
	assert.match(entry.summary, /^## Goal\nSummary body/);
	assert.match(entry.summary, /Overnight result: all 12 tests pass\.$/);
	assert.equal(entry.usage, undefined); // The summary reply carries it.

	// Tools work again afterwards.
	assert.equal(t.emit("tool_call", { toolName: "bash" })![0], undefined);
});

test("a summary turn that called a tool fails loudly and does not compact", async () => {
	const t = await untilSummaryRequested();
	const request = t.sent[0]!.message;
	const result = settle(t, [
		{ role: "custom", customType: request.customType, content: request.content },
		assistant([{ type: "toolCall", id: "1", name: "bash", arguments: {} }], "toolUse"),
		{ role: "toolResult", toolCallId: "1", content: text("blocked") },
	]);
	assert.equal(result, undefined);
	assert.equal(t.notes.at(-1)?.level, "error");
});

test("arming while idle, then typing the task, stays armed", async () => {
	const t = setup();
	await t.command("idle-compact");
	t.emit("input", { source: "interactive", text: "do the overnight task" });
	t.emit("agent_start");
	t.emit("agent_settled", { aborted: false });
	mock.timers.tick(57 * 60 * 1000);
	assert.equal(t.sent.length, 1);
});

test("typing during the wait after a run disarms it", async () => {
	const t = setup();
	await t.command("idle-compact");
	t.emit("agent_settled", { aborted: false });
	t.emit("input", { source: "interactive", text: "morning" });
	mock.timers.tick(60 * 60 * 1000);
	assert.equal(t.sent.length, 0);
});
