/**
 * Terminal progress bar: OSC 9;4 (ConEmu's progress subcommand, supported by
 * Ghostty and Windows Terminal). On Unix, bytes go to /dev/tty directly to
 * bypass pi's TUI. On Windows, /dev/tty does not exist, so bytes go to
 * process.stdout when it is a TTY (using writeSync only during process exit).
 *
 * Sequence form: ESC ] 9 ; 4 ; <state> [ ; <value> ] BEL
 *   0 = clear, 1 = set value (0-100), 2 = error, 3 = indeterminate, 4 = paused
 */

import { writeFileSync, writeSync } from "node:fs";

export const ProgressState = {
	Clear: 0,
	Set: 1,
	Error: 2,
	Indeterminate: 3,
	Paused: 4,
} as const;

export interface WriteOptions {
	/** Use synchronous fd write (used in process.once("exit") so Windows TTY flushes before exit). */
	sync?: boolean;
}

export type WriteFn = (seq: string, options?: WriteOptions) => void;

export interface StdoutLike {
	isTTY?: boolean;
	fd?: number;
	write(data: string): unknown;
}

export function progressSequence(state: number, value?: number): string {
	const args = value !== undefined ? `${state};${value}` : `${state}`;
	return `\x1b]9;4;${args}\x07`;
}

/**
 * Writes escape sequences to stdout when attached to a TTY, silently no-oping
 * in headless/RPC/subagent runs. Normal writes use stdout.write (UTF-16 via
 * WriteConsoleW on Windows, so non-ASCII OSC 777 titles do not garble under
 * legacy code pages); exit-time ASCII writes use writeSync so they flush.
 */
export function createStdoutWriter(
	stdout: StdoutLike = process.stdout,
	syncWrite: (fd: number, data: string) => unknown = writeSync,
): WriteFn {
	return (seq, options) => {
		if (!stdout.isTTY) return;
		try {
			if (options?.sync && typeof stdout.fd === "number") {
				syncWrite(stdout.fd, seq);
			} else {
				stdout.write(seq);
			}
		} catch {
			// Terminal gone or unavailable
		}
	};
}

/** Writes to /dev/tty on Unix, or stdout TTY on Windows; silently no-ops when unavailable. */
export function createTtyWriter(): WriteFn {
	if (process.platform === "win32") {
		return createStdoutWriter();
	}
	return (seq) => {
		try {
			writeFileSync("/dev/tty", seq);
		} catch {
			// /dev/tty unavailable
		}
	};
}
