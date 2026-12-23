import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SLOTS, parseConfig, progressEnabled, resolveAgentDir, resolveEmptyTitle } from "../config.ts";

describe("parseConfig", () => {
	it("returns defaults when settings are missing or unreadable", () => {
		for (const raw of [undefined, null, 42, "nope", []]) {
			const { config } = parseConfig(raw);
			assert.deepEqual(config.slots, DEFAULT_SLOTS);
			assert.equal(config.separator, " · ");
			assert.equal(config.emptyTitle, "pi");
			assert.equal(config.progress, "auto");
			assert.equal(config.autoSummary, true);
			assert.equal(config.summaryMaxLength, 40);
			assert.equal(config.enabled, true);
		}
	});

	it("returns defaults when ghosttyTab key is absent", () => {
		const { config, warnings } = parseConfig({ theme: "catppuccin-mocha" });
		assert.deepEqual(config.slots, DEFAULT_SLOTS);
		assert.equal(warnings.length, 0);
	});

	it("warns and defaults when ghosttyTab is not an object", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: "yes" });
		assert.deepEqual(config.slots, DEFAULT_SLOTS);
		assert.equal(warnings.length, 1);
	});

	it("accepts a minimal slots-only config", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: { slots: ["spinner", "summary"] } });
		assert.deepEqual(config.slots, ["spinner", "summary"]);
		assert.equal(warnings.length, 0);
	});

	it("filters unknown slots with a warning per entry", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: { slots: ["spinner", "cwd", "summary", 42] } });
		assert.deepEqual(config.slots, ["spinner", "summary"]);
		assert.equal(warnings.length, 2);
	});

	it("falls back to default slots when none are valid", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: { slots: ["bogus"] } });
		assert.deepEqual(config.slots, DEFAULT_SLOTS);
		assert.ok(warnings.some((w) => w.includes("no valid slots")));
	});

	it("accepts an empty separator and rejects non-strings", () => {
		assert.equal(parseConfig({ ghosttyTab: { separator: "" } }).config.separator, "");
		const { config, warnings } = parseConfig({ ghosttyTab: { separator: 7 } });
		assert.equal(config.separator, " · ");
		assert.equal(warnings.length, 1);
	});

	it("validates progress mode", () => {
		assert.equal(parseConfig({ ghosttyTab: { progress: "on" } }).config.progress, "on");
		assert.equal(parseConfig({ ghosttyTab: { progress: "off" } }).config.progress, "off");
		const { config, warnings } = parseConfig({ ghosttyTab: { progress: true } });
		assert.equal(config.progress, "auto");
		assert.equal(warnings.length, 1);
	});

	it("clamps summaryMaxLength to 10..120", () => {
		assert.equal(parseConfig({ ghosttyTab: { summaryMaxLength: 20 } }).config.summaryMaxLength, 20);
		assert.equal(parseConfig({ ghosttyTab: { summaryMaxLength: 5 } }).config.summaryMaxLength, 40);
		assert.equal(parseConfig({ ghosttyTab: { summaryMaxLength: 500 } }).config.summaryMaxLength, 40);
		assert.equal(parseConfig({ ghosttyTab: { summaryMaxLength: Number.NaN } }).config.summaryMaxLength, 40);
	});

	it("reads pi core's terminal.showTerminalProgress", () => {
		assert.equal(parseConfig({ terminal: { showTerminalProgress: true } }).coreShowTerminalProgress, true);
		assert.equal(parseConfig({ terminal: { showTerminalProgress: false } }).coreShowTerminalProgress, false);
		assert.equal(parseConfig({}).coreShowTerminalProgress, false);
	});
});

describe("progressEnabled", () => {
	it("on always wins, off always loses", () => {
		assert.equal(progressEnabled(parseConfig({ ghosttyTab: { progress: "on" }, terminal: { showTerminalProgress: true } })), true);
		assert.equal(progressEnabled(parseConfig({ ghosttyTab: { progress: "off" } })), false);
	});

	it("auto yields to pi core's showTerminalProgress", () => {
		assert.equal(progressEnabled(parseConfig({ terminal: { showTerminalProgress: true } })), false);
		assert.equal(progressEnabled(parseConfig({ terminal: { showTerminalProgress: false } })), true);
		assert.equal(progressEnabled(parseConfig({})), true);
	});
});

describe("attention config", () => {
	it("defaults: bell + notify on, 20s threshold, status slot first", () => {
		const { config } = parseConfig(undefined);
		assert.equal(config.bell, true);
		assert.equal(config.notify, true);
		assert.equal(config.notifyAfterSeconds, 20);
		assert.equal(config.slots[0], "status");
	});

	it("accepts valid values", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: { bell: false, notify: false, notifyAfterSeconds: 0, slots: ["status", "summary"] } });
		assert.equal(config.bell, false);
		assert.equal(config.notify, false);
		assert.equal(config.notifyAfterSeconds, 0);
		assert.deepEqual(config.slots, ["status", "summary"]);
		assert.equal(warnings.length, 0);
	});

	it("warns and defaults on invalid values", () => {
		const { config, warnings } = parseConfig({ ghosttyTab: { bell: "yes", notify: 1, notifyAfterSeconds: -1 } });
		assert.equal(config.bell, true);
		assert.equal(config.notify, true);
		assert.equal(config.notifyAfterSeconds, 20);
		assert.equal(warnings.length, 3);
	});
});

describe("emptyTitle config", () => {
	it("accepts pi, blank, and custom non-empty strings", () => {
		assert.equal(parseConfig({ ghosttyTab: { emptyTitle: "pi" } }).config.emptyTitle, "pi");
		assert.equal(parseConfig({ ghosttyTab: { emptyTitle: "blank" } }).config.emptyTitle, "blank");
		assert.equal(parseConfig({ ghosttyTab: { emptyTitle: "·" } }).config.emptyTitle, "·");
		assert.equal(parseConfig({ ghosttyTab: { emptyTitle: " " } }).config.emptyTitle, " ");
		assert.equal(parseConfig({ ghosttyTab: { emptyTitle: "a\x07b\x1bc" } }).config.emptyTitle, "abc");
	});

	it("warns and falls back to pi on empty, control-only, or non-string values", () => {
		for (const bad of ["", "\x07\x1b", 42, true, null]) {
			const { config, warnings } = parseConfig({ ghosttyTab: { emptyTitle: bad } });
			assert.equal(config.emptyTitle, "pi");
			assert.equal(warnings.length, 1);
		}
	});

	it("resolves pi to undefined, blank to a single space, and custom strings as-is", () => {
		assert.equal(resolveEmptyTitle("pi"), undefined);
		assert.equal(resolveEmptyTitle("blank"), " ");
		assert.equal(resolveEmptyTitle("·"), "·");
	});
});

describe("resolveAgentDir", () => {
	it("prefers PI_CODING_AGENT_DIR when set", () => {
		assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "/custom/agent" }, "/ignored"), "/custom/agent");
	});

	it("falls back to os.homedir() even when HOME is unset (Windows)", () => {
		assert.equal(resolveAgentDir({}, "C:\\Users\\alice"), join("C:\\Users\\alice", ".pi", "agent"));
	});
});
