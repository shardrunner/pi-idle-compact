// Real Pi SDK session with an offline faux model: checks what the compaction does to the session.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import idleCompact from "./index.ts";

test("the summary turn is billed once in session stats", { timeout: 15_000 }, async (t) => {
	initTheme();
	const root = mkdtempSync(join(tmpdir(), "idle-compact-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		modelsStorePath: join(root, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "offline", tokensPerSecond: Infinity });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		extensionFactories: [idleCompact],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: root,
		agentDir: root,
		modelRuntime,
		model: faux.getModel(),
		tools: [],
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(root),
	});
	t.after(() => session.dispose());
	await session.bindExtensions({});

	// Catch the idle wait instead of waiting 57 minutes.
	let fireIdle: (() => void) | undefined;
	const realSetTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number, ...args: unknown[]) => {
		if (ms !== 57 * 60 * 1000) return realSetTimeout(callback, ms, ...args);
		fireIdle = callback;
		return realSetTimeout(() => {}, 0);
	}) as typeof setTimeout);

	await session.prompt("/idle-compact");
	faux.setResponses([fauxAssistantMessage("Task done."), fauxAssistantMessage("## Goal\nSummary")]);
	await session.prompt("Do the task");
	await session.waitForIdle();
	assert.ok(fireIdle, "idle wait started");
	fireIdle();
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	await session.waitForIdle();

	const entries = session.sessionManager.getEntries();
	const compaction = entries.find((entry) => entry.type === "compaction");
	assert.ok(compaction, "compacted");
	const replies = entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
	);
	assert.equal(replies.length, 2);
	const billed = replies.reduce((sum, reply) => sum + reply.usage.totalTokens, 0);
	assert.ok(billed > 0);
	assert.equal(session.getSessionStats().tokens.total, billed);
});
