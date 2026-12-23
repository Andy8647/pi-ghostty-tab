import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStdoutWriter, ProgressState, progressSequence } from "../progress.ts";

describe("progressSequence", () => {
	it("emits OSC 9;4 with BEL terminator", () => {
		assert.equal(progressSequence(ProgressState.Indeterminate), "\x1b]9;4;3\x07");
		assert.equal(progressSequence(ProgressState.Set, 100), "\x1b]9;4;1;100\x07");
		assert.equal(progressSequence(ProgressState.Clear), "\x1b]9;4;0\x07");
	});
});

describe("createStdoutWriter", () => {
	it("writes to stdout when attached to a TTY", () => {
		const asyncWrites: string[] = [];
		const syncWrites: Array<[number, string]> = [];
		const write = createStdoutWriter(
			{ isTTY: true, fd: 1, write: (s) => asyncWrites.push(s) },
			(fd, s) => syncWrites.push([fd, s]),
		);

		write("\x1b]9;4;3\x07");
		write("\x1b[?1004l", { sync: true });

		assert.deepEqual(asyncWrites, ["\x1b]9;4;3\x07"]);
		assert.deepEqual(syncWrites, [[1, "\x1b[?1004l"]]);
	});

	it("silently no-ops when stdout is not a TTY", () => {
		const writes: string[] = [];
		const write = createStdoutWriter(
			{ isTTY: false, fd: 1, write: (s) => writes.push(s) },
			(_fd, s) => writes.push(s),
		);

		write("\x1b]9;4;3\x07");
		write("\x1b[?1004l", { sync: true });
		assert.deepEqual(writes, []);
	});

	it("falls back to stdout.write when sync is requested without a numeric fd", () => {
		const writes: string[] = [];
		const write = createStdoutWriter({ isTTY: true, write: (s) => writes.push(s) });

		write("\x1b[?1004l", { sync: true });
		assert.deepEqual(writes, ["\x1b[?1004l"]);
	});

	it("swallows write errors instead of crashing the extension", () => {
		const write = createStdoutWriter(
			{
				isTTY: true,
				fd: 1,
				write: () => {
					throw new Error("EPIPE");
				},
			},
			() => {
				throw new Error("EBADF");
			},
		);

		assert.doesNotThrow(() => write("\x07"));
		assert.doesNotThrow(() => write("\x1b[?1004l", { sync: true }));
	});
});
