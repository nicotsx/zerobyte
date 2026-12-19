export const getCompletedBackupOutcome = (exitCode: number, warningDetails: string | null) =>
	exitCode === 0 && !warningDetails ? "success" : "warning";
