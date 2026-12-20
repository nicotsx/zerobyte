import { canAcquireRepositoryLock, promotionBatch } from "../app/server/core/repository-lock-policy.ts";

type Mode = "shared" | "exclusive";
type Phase = "idle" | "waiting" | "using" | "cleaning" | "done";
type Id = "one" | "two";

let phase: Record<Id, Phase> = { one: "idle", two: "idle" };
let mode: Record<Id, Mode> = { one: "shared", two: "shared" };
let row: Record<Id, "none" | "waiter" | "lock"> = { one: "none", two: "none" };
let head: Id = "one";
let pairA = false;
let pairB = false;
let otherWriter = false;
let bypassed = false;

const entries = (kind: "lock" | "waiter") => {
	const tail: Id = head === "one" ? "two" : "one";
	return [head, tail].filter((id) => row[id] === kind).map((id) => ({ id, type: mode[id] }));
};
const active = () => (pairA ? [{ type: "exclusive" as const }] : entries("lock"));

export const request = (id: Id, type: Mode) => {
	if (phase[id] !== "idle") return;
	const immediate = canAcquireRepositoryLock(type, active(), entries("waiter"));
	bypassed = immediate && entries("waiter").some((entry) => entry.type === "exclusive");
	mode[id] = type;
	row[id] = immediate ? "lock" : "none";
	phase[id] = immediate ? "using" : "waiting";
};

export const enqueue = (id: Id) => {
	if (phase[id] !== "waiting" || row[id] !== "none") return;
	if (row.one !== "waiter" && row.two !== "waiter") head = id;
	row[id] = "waiter";
};

export const missRenewal = (id: Id) => {
	if (phase[id] === "waiting") row[id] = "none";
};

export const poll = (id: Id) => {
	if (phase[id] !== "waiting") return;
	if (row[id] === "waiter") {
		const batch = promotionBatch(id, active(), entries("waiter"));
		bypassed = mode[head] === "exclusive" && row[head] === "waiter" && batch.some((entry) => entry.id !== head);
		for (const entry of batch) row[entry.id] = "lock";
	}
	if (row[id] === "lock") phase[id] = "using";
};

export const cancelOrFinish = (id: Id) => {
	if (phase[id] !== "waiting" && phase[id] !== "using") return;
	phase[id] = "cleaning";
	if (row[id] === "waiter") row[id] = "none";
};

export const finalize = (id: Id) => {
	if (phase[id] !== "cleaning" && phase[id] !== "done") return;
	row[id] = "none";
	phase[id] = "done";
};

export const acquirePair = () => {
	if (!canAcquireRepositoryLock("exclusive", active(), entries("waiter")) || otherWriter) return;
	pairA = true;
	pairB = true;
};
export const releasePair = () => {
	pairA = false;
	pairB = false;
};
export const toggleOtherWriter = () => {
	if (!pairB) otherWriter = !otherWriter;
};

const valid = (id: Id) => {
	if (phase[id] === "using") return row[id] === "lock";
	if (phase[id] === "done") return row[id] === "none";
	return true;
};
export const ownership = () => valid("one") && valid("two");
export const exclusion = () =>
	!(row.one === "lock" && row.two === "lock" && (mode.one === "exclusive" || mode.two === "exclusive")) &&
	!(pairA && (row.one === "lock" || row.two === "lock")) &&
	!(pairB && otherWriter);
export const noPartialAcquisition = () => pairA === pairB;
export const writerPriority = () => !bypassed;
