// Hand-written conformance checks against the generated bindings. They pin the wire shapes the
// UI relies on (03 §14, 05 §1); if a regenerated binding changes a shape, this file stops compiling.
import type { CueEvent, Code, VerbResult, RunState, Finding, CueCommands, Diagnostic } from "./cue-contracts";
import { COMMAND_NAMES, CODE_HINTS, SNAPSHOT_GAP } from "./cue-contracts";

// CueEvent is a seq-numbered, kind-tagged union.
export function lastSeen(events: CueEvent[]): number {
	let last = 0;
	for (const e of events) {
		if (e.seq <= last) continue; // drop duplicates
		last = e.seq;
		switch (e.kind) {
			case "msg.delta":
				e.text.length;
				break;
			case "run.state":
				e.state.state satisfies RunState["state"];
				break;
			case "tool.result":
				e.ok satisfies boolean;
				break;
			case "snapshot":
				e.state.at_seq satisfies number;
				break;
			default:
				break;
		}
	}
	return last;
}

// The verb envelope.
export function verbOk(r: VerbResult<unknown>): boolean {
	return r.ok && r.error === undefined;
}

// Codes are string literals with hints.
const linear: Code = "E_SLOP_LINEAR";
export const linearHint: string = CODE_HINTS[linear];

export function isWeak(f: Finding): boolean {
	return f.severity === "weak";
}

export function located(d: Diagnostic): string {
	return `${d.code}${d.at ? `(${d.at})` : ""}: ${d.message}`;
}

// Every command name is a key of CueCommands.
export const firstCommand: keyof CueCommands = COMMAND_NAMES[0];
export const gap: number = SNAPSHOT_GAP;
