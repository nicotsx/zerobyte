import { getBackupRepositoryCompatibility } from "@zerobyte/contracts/backup-context";

type Machine = "a" | "b";
let source: Machine = "a";
let disk: Machine | "none" = "none";
let original: Machine = "a";
let destination: Machine = "a";
let pending = false;

const compatible = (agentId: Machine, owner: Machine) =>
	getBackupRepositoryCompatibility({ agentId }, { agentId: owner, type: "local" }).compatible;

export const saveSchedule = (owner: Machine) => {
	if (!compatible(source, owner)) return;
	disk = owner;
};

export const deleteSchedule = () => {
	disk = "none";
};

export const startPreflight = (target: Machine) => {
	if (pending) return;
	original = source;
	destination = target;
	pending = true;
};

export const finishPreflight = () => {
	if (!pending) return;
	pending = false;
	if (original !== source) return;
	if (destination !== original && disk !== "none" && !compatible(destination, disk)) return;
	source = destination;
};

export const concurrentMove = (target: Machine) => {
	if (disk !== "none" && !compatible(target, disk)) return;
	source = target;
};

export const scheduleUsesItsOwnDisk = () => disk === "none" || disk === source;
