/**
 * Drives the extension through pi's lifecycle with a fake API and asserts on
 * the bytes it writes to the terminal and the titles it sets.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BEL, ENABLE_FOCUS_REPORTING, FOCUS_IN, FOCUS_OUT } from "../attention.ts";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

const PROGRESS_INDETERMINATE = "\x1b]9;4;3\x07";
const PROGRESS_PAUSED = "\x1b]9;4;4\x07";
const PROGRESS_ERROR = "\x1b]9;4;2;100\x07";
const PROGRESS_DONE = "\x1b]9;4;1;100\x07";
const PROGRESS_CLEAR = "\x1b]9;4;0\x07";
/** Any braille frame of the working spinner. */
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

function useSettings(settings: unknown): void {
	const dir = mkdtempSync(join(tmpdir(), "pi-ghostty-tab-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	process.env.PI_CODING_AGENT_DIR = dir;
}

async function harness(settings: unknown = {}, opts: { summary?: string } = {}) {
	useSettings(settings);
	const { default: extension } = await import("../index.ts");
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const writes: string[] = [];
	const titles: string[] = [];
	const notices: string[] = [];
	const inputListeners: ((data: string) => unknown)[] = [];
	const sessionEntries: unknown[] = [];
	const stdin = Object.assign(new EventEmitter(), { isTTY: true });

	// In-process event bus, plus a stand-in for @aliou/pi-processes: it answers
	// request:list with whatever background processes the test says are alive.
	const bus = new EventEmitter();
	const processes: { id: string; status: string }[] = [];
	const events = {
		emit: (channel: string, data: unknown) => {
			bus.emit(channel, data);
		},
		on: (channel: string, handler: (data: unknown) => void) => {
			bus.on(channel, handler);
			return () => bus.off(channel, handler);
		},
	};
	events.on("processes:request:list", (payload) => {
		(payload as { reply: (list: unknown) => void }).reply(processes.map((p) => ({ ...p, name: p.id })));
	});
	const bgChanged = () => events.emit("processes:changed", { reason: "changed" });
	const bgStart = (id = "proc-1") => {
		processes.push({ id, status: "running" });
		bgChanged();
	};
	const bgEnd = (id = "proc-1") => {
		const entry = processes.find((p) => p.id === id);
		if (entry) entry.status = "exited";
		bgChanged();
	};
	const bgForget = (id = "proc-1") => {
		const index = processes.findIndex((p) => p.id === id);
		if (index >= 0) processes.splice(index, 1);
		bgChanged();
	};

	const pi = {
		on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerTool: () => {},
		registerCommand: (name: string, def: any) => commands.set(name, def),
		appendEntry: () => {},
		getSessionName: () => undefined,
		events,
	};
	const ctx = {
		hasUI: true,
		cwd: "/work/proj",
		model: undefined as unknown,
		signal: undefined as AbortSignal | undefined,
		ui: {
			setTitle: (t: string) => titles.push(t),
			notify: (m: string) => notices.push(m),
			onTerminalInput: (l: (data: string) => unknown) => {
				inputListeners.push(l);
				return () => inputListeners.splice(inputListeners.indexOf(l), 1);
			},
		},
		sessionManager: { getEntries: () => sessionEntries, getSessionFile: () => "/s.jsonl" },
		modelRegistry: undefined as unknown,
	};

	// The nested summary call, faked: records every request, answers instantly.
	const summaryRequests: { systemPrompt?: string; messages: { content: string }[] }[] = [];
	if (opts.summary !== undefined) {
		ctx.model = { id: "fake-model", provider: "fake", api: "fake", name: "fake", contextWindow: 1000, maxTokens: 100 };
		ctx.modelRegistry = {
			streamSimple: (_model: unknown, request: { systemPrompt?: string; messages: { content: string }[] }) => {
				summaryRequests.push(request);
				return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: opts.summary }] }) };
			},
		};
	}

	extension(pi as any, (seq: string) => writes.push(seq), stdin as any);

	const emit = async (name: string, event: object = {}) => {
		for (const h of handlers.get(name) ?? []) await h({ type: name, ...event }, ctx);
	};
	const run = async (outcome: "stop" | "error" | "aborted" = "stop") => {
		await emit("agent_start");
		await emit("agent_end", { messages: [{ role: "assistant", stopReason: outcome }] });
		await emit("agent_settled");
	};
	const lastTitle = () => titles.at(-1);
	/** Let the fire-and-forget summary promise settle. */
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	return {
		emit,
		run,
		writes,
		titles,
		lastTitle,
		stdin,
		inputListeners,
		commands,
		notices,
		ctx,
		summaryRequests,
		flush,
		sessionEntries,
		bus,
		processes,
		bgStart,
		bgEnd,
		bgForget,
	};
}

const BASE = { ghosttyTab: { slots: ["status", "spinner", "dir"], progress: "on", notifyAfterSeconds: 0 } };

describe("extension lifecycle", () => {
	let h: Awaited<ReturnType<typeof harness>>;
	beforeEach(async () => {
		h = await harness(BASE);
		await h.emit("session_start");
	});
	afterEach(async () => {
		await h.emit("session_shutdown");
	});

	it("enables focus reporting and swallows focus events before the editor", () => {
		assert.ok(h.writes.includes(ENABLE_FOCUS_REPORTING));
		assert.equal(h.inputListeners.length, 1);
		assert.deepEqual(h.inputListeners[0](FOCUS_IN), { consume: true });
		assert.equal(h.inputListeners[0]("a"), undefined);
	});

	it("does nothing attention-wise when a run finishes while focused", async () => {
		await h.run();
		assert.ok(!h.writes.includes(BEL));
		assert.ok(!h.writes.some((w) => w.includes("777;notify")));
		assert.ok(h.writes.includes(PROGRESS_DONE));
		assert.equal(h.lastTitle(), "proj");
	});

	it("rings, notifies and marks ✓ when a run finishes in the background, cleared on focus", async () => {
		await h.emit("agent_start");
		h.stdin.emit("data", FOCUS_OUT);
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.emit("agent_settled");
		assert.ok(h.writes.includes(BEL));
		assert.ok(h.writes.some((w) => w.startsWith("\x1b]777;notify;pi · proj;Done in")));
		assert.equal(h.lastTitle(), "✓ · proj");

		h.stdin.emit("data", FOCUS_IN);
		assert.equal(h.lastTitle(), "proj");
	});

	it("holds a red bar and ✗ until focus when a background run fails", async () => {
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("error");
		assert.equal(h.writes.filter((w) => w === PROGRESS_ERROR).length, 1);
		assert.ok(h.writes.some((w) => w.includes("Failed after")));
		assert.equal(h.lastTitle(), "✗ · proj");

		h.stdin.emit("data", FOCUS_IN);
		assert.equal(h.writes.at(-1), PROGRESS_CLEAR);
		assert.equal(h.lastTitle(), "proj");
	});

	it("flags nothing for an abort", async () => {
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("aborted");
		assert.ok(!h.writes.includes(BEL));
		assert.equal(h.writes.at(-1), PROGRESS_CLEAR);
		assert.equal(h.lastTitle(), "proj");
	});

	it("treats an Esc that surfaces as stopReason error as an abort", async () => {
		// Real 1.0.4 + kimi-coding trace: bash returns "Command aborted", then an
		// empty assistant message with stopReason "error" / "This operation was aborted".
		const controller = new AbortController();
		h.ctx.signal = controller.signal;
		h.stdin.emit("data", FOCUS_OUT);
		await h.emit("agent_start");
		controller.abort();
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "This operation was aborted" }],
		});
		await h.emit("agent_settled");
		assert.ok(!h.writes.includes(BEL));
		assert.ok(!h.writes.some((w) => w.includes("777;notify")));
		assert.ok(!h.writes.includes(PROGRESS_ERROR));
		assert.equal(h.writes.at(-1), PROGRESS_CLEAR);
		assert.equal(h.lastTitle(), "proj");
	});

	it("still reports a real error when the run was not aborted", async () => {
		h.ctx.signal = new AbortController().signal;
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("error");
		assert.ok(h.writes.includes(PROGRESS_ERROR));
		assert.equal(h.lastTitle(), "✗ · proj");
	});

	it("shows ⏸ and a paused bar while a prompt waits, ringing only when unfocused", async () => {
		await h.emit("agent_start");
		await h.emit("ui_prompt_start", { kind: "confirm", title: "Auto mode permission ask" });
		assert.equal(h.writes.at(-1), PROGRESS_PAUSED);
		assert.equal(h.lastTitle(), "⏸ · proj");
		assert.ok(!h.writes.includes(BEL), "focused: no bell");
		await h.emit("ui_prompt_end", { kind: "confirm" });
		assert.equal(h.writes.at(-1), PROGRESS_INDETERMINATE);

		h.stdin.emit("data", FOCUS_OUT);
		await h.emit("ui_prompt_start", { kind: "confirm", title: "Auto mode permission ask" });
		assert.ok(h.writes.includes(BEL));
		assert.ok(h.writes.some((w) => w.endsWith(";Waiting for you: Auto mode permission ask\x07")));
		await h.emit("ui_prompt_end", { kind: "confirm" });
		await h.emit("agent_end", { messages: [] });
		await h.emit("agent_settled");
	});

	it("does not touch the bar for prompts outside a run", async () => {
		const before = h.writes.length;
		await h.emit("ui_prompt_start", { kind: "select" });
		await h.emit("ui_prompt_end", { kind: "select" });
		assert.ok(h.writes.slice(before).every((w) => !w.startsWith("\x1b]9;4")));
	});

	it("times one run across retries", async () => {
		h.stdin.emit("data", FOCUS_OUT);
		await h.emit("agent_start");
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
		await h.emit("agent_start");
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.emit("agent_settled");
		assert.equal(h.lastTitle(), "✓ · proj", "the retry's success is the outcome");
		assert.equal(h.writes.filter((w) => w.includes("777;notify")).length, 1);
	});

	it("restores pi's default title when a status-only title clears", async () => {
		const g = await harness({ ghosttyTab: { slots: ["status", "summary"], progress: "off" } });
		await g.emit("session_start");
		assert.equal(g.titles.length, 0, "nothing to show yet: pi's title stays");
		g.stdin.emit("data", FOCUS_OUT);
		await g.run();
		assert.equal(g.lastTitle(), "✓");
		g.stdin.emit("data", FOCUS_IN);
		assert.equal(g.lastTitle(), "π - proj");
		await g.emit("session_shutdown");
	});

	it("reports attention state in /tab", async () => {
		await h.commands.get("tab")!.handler("", h.ctx);
		assert.match(h.notices.at(-1)!, /attention: \(none\) · focused: true · tracking: on/);
	});
});

describe("attention config", () => {
	it("respects notifyAfterSeconds for finished runs", async () => {
		const h = await harness({ ghosttyTab: { ...BASE.ghosttyTab, notifyAfterSeconds: 60 } });
		await h.emit("session_start");
		h.stdin.emit("data", FOCUS_OUT);
		await h.run();
		assert.ok(!h.writes.includes(BEL), "short run: no bell");
		assert.equal(h.lastTitle(), "✓ · proj", "but still marked");
		await h.emit("session_shutdown");
	});

	it("bell: false and notify: false silence the signals but keep the marks", async () => {
		const h = await harness({ ghosttyTab: { ...BASE.ghosttyTab, bell: false, notify: false } });
		await h.emit("session_start");
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("error");
		assert.ok(!h.writes.includes(BEL));
		assert.ok(!h.writes.some((w) => w.includes("777;notify")));
		assert.equal(h.lastTitle(), "✗ · proj");
		await h.emit("session_shutdown");
	});

	it("leaves the bar alone when pi core owns it", async () => {
		const h = await harness({ terminal: { showTerminalProgress: true }, ghosttyTab: { slots: ["status", "dir"] } });
		await h.emit("session_start");
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("error");
		assert.ok(!h.writes.some((w) => w.startsWith("\x1b]9;4")));
		assert.ok(h.writes.includes(BEL), "signals do not depend on the bar");
		await h.emit("session_shutdown");
	});

	it("detaches the stdin tap on shutdown", async () => {
		const h = await harness(BASE);
		await h.emit("session_start");
		assert.equal(h.stdin.listenerCount("data"), 1);
		await h.emit("session_shutdown");
		assert.equal(h.stdin.listenerCount("data"), 0);
		assert.equal(h.inputListeners.length, 0);
	});
});

describe("background work", () => {
	let h: Awaited<ReturnType<typeof harness>>;
	beforeEach(async () => {
		h = await harness(BASE);
		await h.emit("session_start");
	});
	afterEach(async () => {
		await h.emit("session_shutdown");
	});

	it("keeps working instead of ✓ while a background job outlives the run", async () => {
		h.stdin.emit("data", FOCUS_OUT);
		await h.emit("agent_start");
		h.bgStart();
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.emit("agent_settled");

		assert.ok(h.writes.includes(BEL), "the turn did end: the bell still fires");
		assert.match(h.lastTitle()!, SPINNER);
		assert.ok(!h.lastTitle()!.includes("✓"), "a ✓ next to the spinner would contradict it");

		h.bgEnd();
		assert.equal(h.lastTitle(), "✓ · proj", "the unseen ✓ appears once the job is gone");
	});

	it("shows working for a job that starts while the agent sits idle", async () => {
		assert.equal(h.lastTitle(), "proj");
		h.bgStart();
		assert.match(h.lastTitle()!, SPINNER);
		h.bgForget();
		assert.equal(h.lastTitle(), "proj");
	});

	it("re-reads the list on a clear instead of assuming nothing runs", async () => {
		h.bgStart();
		h.bus.emit("processes:changed", { reason: "cleared" });
		assert.match(h.lastTitle()!, SPINNER, "a live job survives clearing the finished ones");
	});

	it("ignores finished jobs in the producer's list", async () => {
		h.processes.push({ id: "old", status: "exited" });
		h.bgStart();
		h.bgEnd();
		assert.equal(h.lastTitle(), "proj");
	});

	it("reports the live count in /tab", async () => {		h.bgStart();
		await h.commands.get("tab")!.handler("", h.ctx);
		assert.match(h.notices.at(-1)!, /background: 1 live \(pi-processes\)/);
	});

	it("renders the live count in a procs slot", async () => {
		const g = await harness({ ghosttyTab: { slots: ["procs", "dir"], progress: "off" } });
		await g.emit("session_start");
		assert.equal(g.lastTitle(), "proj", "nothing to count yet");
		g.bgStart();
		assert.equal(g.lastTitle(), "1 · proj");
		g.processes.push({ id: "proc-2", status: "running" });
		g.bus.emit("processes:changed", { reason: "started" });
		assert.equal(g.lastTitle(), "2 · proj");
		g.bgEnd();
		g.bgForget();
		assert.equal(g.lastTitle(), "1 · proj");
		await g.emit("session_shutdown");
	});

	it("stops following the producer on shutdown", async () => {
		await h.emit("session_shutdown");
		assert.equal(h.bus.listenerCount("processes:changed"), 0);
	});
});

describe("session summary timing", () => {
	const SLOTS = { ghosttyTab: { slots: ["summary"], progress: "off" } };

	it("asks for the title when the first user message starts, before the run finishes", async () => {
		const h = await harness(SLOTS, { summary: "Fix the login bug" });
		try {
			await h.emit("session_start");
			await h.emit("agent_start");
			await h.flush();
			assert.equal(h.summaryRequests.length, 0, "agent_start alone has no prompt text to summarize");

			await h.emit("message_start", {
				message: { role: "user", content: [{ type: "text", text: "please fix the login bug" }] },
			});
			await h.flush();
			assert.equal(h.summaryRequests.length, 1);
			assert.match(h.summaryRequests[0]!.messages.at(-1)!.content, /please fix the login bug/);
			assert.equal(h.lastTitle(), "Fix the login bug", "title is already up mid-run");
		} finally {
			// The spinner interval started by agent_start would otherwise keep the
			// test process alive (and a failed assertion would look like a hang).
			await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
			await h.emit("agent_settled");
			await h.emit("session_shutdown");
		}
	});

	it("summarizes plain-string user content too", async () => {
		const h = await harness(SLOTS, { summary: "Login 修复" });
		await h.emit("message_start", { message: { role: "user", content: "修一下登录" } });
		await h.flush();
		assert.match(h.summaryRequests[0]!.messages.at(-1)!.content, /修一下登录/);
		assert.equal(h.lastTitle(), "Login 修复");
	});

	it("keeps earlier messages from the session alongside the pending one", async () => {
		const h = await harness(SLOTS, { summary: "Second topic" });
		h.sessionEntries.push({ type: "message", message: { role: "user", content: "first question" } });
		await h.emit("message_start", { message: { role: "user", content: "second question" } });
		await h.flush();
		const prompt = h.summaryRequests[0]!.messages.at(-1)!.content;
		assert.match(prompt, /first question/);
		assert.match(prompt, /second question/);
	});

	it("does not re-request once a summary exists", async () => {
		const h = await harness(SLOTS, { summary: "Fix the login bug" });
		await h.emit("message_start", { message: { role: "user", content: "fix login" } });
		await h.flush();
		await h.emit("message_start", { message: { role: "user", content: "another thing" } });
		await h.flush();
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.flush();
		assert.equal(h.summaryRequests.length, 1);
	});

	it("ignores assistant and tool messages", async () => {
		const h = await harness(SLOTS, { summary: "X" });
		await h.emit("message_start", { message: { role: "assistant", content: [{ type: "text", text: "hi" }] } });
		await h.flush();
		assert.equal(h.summaryRequests.length, 0);
	});

	it("still falls back to agent_end when no user message start was seen", async () => {
		const h = await harness(SLOTS, { summary: "Recovered title" });
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.flush();
		assert.equal(h.summaryRequests.length, 0, "no user text yet");
		h.sessionEntries.push({ type: "message", message: { role: "user", content: "fix login" } });
		await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
		await h.flush();
		assert.equal(h.summaryRequests.length, 1);
		assert.equal(h.lastTitle(), "Recovered title");
	});
});

describe("emptyTitle", () => {
	const TAP_KEY = Symbol.for("pi-ghostty-tab:title-tap");
	const tapOwned = () => (globalThis as Record<symbol, { owned?: string } | undefined>)[TAP_KEY]?.owned;

	it("keeps pi's default title on empty slots when emptyTitle is \"pi\" (default)", async () => {
		const h = await harness({ ghosttyTab: { slots: ["status", "summary"], progress: "off" } });
		await h.emit("session_start");
		assert.deepEqual(h.titles, [], "leaves core's title untouched before any slot fills");

		await h.commands.get("tab")!.handler("set Working task", h.ctx);
		assert.equal(h.lastTitle(), "Working task");
		assert.equal(tapOwned(), "Working task");

		await h.commands.get("tab")!.handler("clear", h.ctx);
		assert.equal(h.lastTitle(), "π - proj", "restores pi's default when cleared");
		assert.equal(tapOwned(), undefined, "releases tap ownership");
		await h.emit("session_shutdown");
	});

	it("writes a space and keeps the title tap armed when emptyTitle is \"blank\"", async () => {
		const h = await harness({ ghosttyTab: { slots: ["status", "summary"], emptyTitle: "blank", progress: "off" } });
		await h.emit("session_start");
		assert.equal(h.lastTitle(), " ");
		assert.equal(tapOwned(), " ", "tap defends the blank placeholder against core rewrites");

		await h.commands.get("tab")!.handler("set Working task", h.ctx);
		assert.equal(h.lastTitle(), "Working task");
		assert.equal(tapOwned(), "Working task");

		await h.commands.get("tab")!.handler("clear", h.ctx);
		assert.equal(h.lastTitle(), " ", "never falls back to π - proj");
		assert.equal(tapOwned(), " ");

		// A settled unfocused run sets ✓, then focus-in clears it back to the blank placeholder.
		h.stdin.emit("data", FOCUS_OUT);
		await h.run("stop");
		assert.equal(h.lastTitle(), "✓");
		h.stdin.emit("data", FOCUS_IN);
		assert.equal(h.lastTitle(), " ");
		assert.equal(tapOwned(), " ");

		await h.commands.get("tab")!.handler("", h.ctx);
		assert.match(h.notices.at(-1)!, /emptyTitle: blank/);

		await h.emit("session_shutdown");
		assert.equal(tapOwned(), undefined, "releases tap on shutdown");
	});

	it("uses a custom placeholder string when configured", async () => {
		const h = await harness({ ghosttyTab: { slots: ["status", "summary"], emptyTitle: "·", progress: "off" } });
		await h.emit("session_start");
		assert.equal(h.lastTitle(), "·");
		assert.equal(tapOwned(), "·");

		await h.emit("session_shutdown");
		assert.equal(tapOwned(), undefined);
	});
});

describe("title after attaching to a zellij session", () => {
	const ZWSP = "\u200b";
	const wait = () => new Promise((resolve) => setTimeout(resolve, 150));
	const savedZellij = process.env.ZELLIJ;

	beforeEach(() => {
		process.env.ZELLIJ = "0";
	});
	afterEach(() => {
		if (savedZellij === undefined) delete process.env.ZELLIJ;
		else process.env.ZELLIJ = savedZellij;
	});

	it("re-sends an unchanged title on focus-in, even if focus was never lost", async () => {
		const h = await harness({ ghosttyTab: { slots: ["icon", "dir"], progress: "off" } });
		await h.emit("session_start");
		h.titles.length = 0;
		h.stdin.emit("data", FOCUS_IN);
		assert.deepEqual(h.titles, [`π · proj${ZWSP}`]);
		await wait();
		assert.deepEqual(h.titles, [`π · proj${ZWSP}`, "π · proj"]);
		await h.emit("session_shutdown");
	});

	it("re-sends pi's own title when every slot is empty", async () => {
		const h = await harness({ ghosttyTab: { slots: ["status", "summary"], progress: "off" } });
		await h.emit("session_start");
		h.stdin.emit("data", FOCUS_IN);
		await wait();
		assert.deepEqual(h.titles, [`π - proj${ZWSP}`, "π - proj"]);
		await h.emit("session_shutdown");
	});

	it("does not write after shutdown", async () => {
		const h = await harness({ ghosttyTab: { slots: ["dir"], progress: "off" } });
		await h.emit("session_start");
		h.stdin.emit("data", FOCUS_IN);
		await h.emit("session_shutdown");
		const count = h.titles.length;
		await wait();
		assert.equal(h.titles.length, count);
	});

	it("leaves the title alone on focus-out and outside zellij", async () => {
		const h = await harness({ ghosttyTab: { slots: ["dir"], progress: "off" } });
		await h.emit("session_start");
		h.titles.length = 0;
		h.stdin.emit("data", FOCUS_OUT);
		delete process.env.ZELLIJ;
		h.stdin.emit("data", FOCUS_IN);
		await wait();
		assert.deepEqual(h.titles, []);
		await h.emit("session_shutdown");
	});
});
