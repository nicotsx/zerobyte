import { isBackupDue } from "../app/server/modules/backups/backup-timing.ts";

let selected = false;
let validated = false;
let running = false;
let enabled = true;
let advanced = false;
let repeated = false;

const eligible = () =>
	isBackupDue(
		{
			enabled,
			lastBackupStatus: running ? "in_progress" : null,
			nextBackupAt: advanced ? 2 : 0,
		},
		1,
	);

export const poll = () => {
	if (eligible()) selected = true;
};

export const validate = () => {
	if (!selected || running || !enabled) return;
	selected = false;
	validated = true;
};

export const disable = () => {
	enabled = false;
};

export const start = (manual: boolean) => {
	if (running) return;
	if (!manual && (!validated || !eligible())) return;
	repeated = !manual && (advanced || !enabled);
	if (!manual) validated = false;
	running = true;
	advanced = true;
};

export const finish = () => {
	if (!running) return;
	running = false;
};

export const onlyDueSchedulesStart = () => !repeated;
