import type { ConfigTransferModel } from "./model";

const assertUniqueRefs = (items: ReadonlyArray<{ ref: string }>, label: string) => {
	const refs = new Set<string>();

	for (const item of items) {
		if (refs.has(item.ref)) {
			throw new Error(`Duplicate ${label} reference: ${item.ref}`);
		}

		refs.add(item.ref);
	}

	return refs;
};

const assertReferenceExists = (refs: Set<string>, ref: string, label: string) => {
	if (!refs.has(ref)) {
		throw new Error(`Unknown ${label} reference: ${ref}`);
	}
};

const assertUniqueAssignments = (assignments: ReadonlyArray<readonly [string, string]>, label: string) => {
	const keys = new Set<string>();

	for (const [sourceRef, targetRef] of assignments) {
		const key = JSON.stringify([sourceRef, targetRef]);

		if (keys.has(key)) {
			throw new Error(`Duplicate ${label}: ${sourceRef} -> ${targetRef}`);
		}

		keys.add(key);
	}
};

export const validateConfigTransferGraph = (payload: ConfigTransferModel) => {
	const machineRefs = assertUniqueRefs(payload.machines, "machine");
	const repositoryRefs = assertUniqueRefs(payload.repositories, "repository");
	const volumeRefs = assertUniqueRefs(payload.volumes, "volume");
	const scheduleRefs = assertUniqueRefs(payload.backupSchedules, "backup schedule");
	const destinationRefs = assertUniqueRefs(payload.notificationDestinations, "notification destination");
	const primaryRepositoryRefsByScheduleRef = new Map(
		payload.backupSchedules.map((schedule) => [schedule.ref, schedule.repositoryRef]),
	);

	for (const repository of payload.repositories) {
		const refs = repository.allowedMachineRefs;
		if (new Set(refs).size !== refs.length) throw new Error("Duplicate repository machine reference");
		for (const ref of refs) {
			if (ref !== null) assertReferenceExists(machineRefs, ref, "machine");
		}
		if (repository.config.backend === "local" && refs.length !== 1) {
			throw new Error("Disk repositories require exactly one machine");
		}
		if (repository.config.backend === "rclone" && (refs.length !== 1 || refs[0] !== null)) {
			throw new Error("Rclone repositories require the built-in agent");
		}
	}

	for (const volume of payload.volumes) {
		if (volume.machineRef !== null) {
			assertReferenceExists(machineRefs, volume.machineRef, "machine");
		}
		if (volume.sourceKind === "managed" && volume.machineRef !== null) {
			throw new Error("Managed volumes must belong to the local machine");
		}
	}

	const repositoryOwners = new Map(
		payload.repositories.map((repo) => [
			repo.ref,
			repo.config.backend === "local" ? repo.allowedMachineRefs[0] : null,
		]),
	);
	const sourceOwners = new Map(payload.volumes.map((volume) => [volume.ref, volume.machineRef]));
	for (const schedule of payload.backupSchedules) {
		const owner = repositoryOwners.get(schedule.repositoryRef);
		if (owner && owner !== sourceOwners.get(schedule.volumeRef))
			throw new Error("The source and its agent repository must belong to the same machine");
		assertReferenceExists(volumeRefs, schedule.volumeRef, "volume");
		assertReferenceExists(repositoryRefs, schedule.repositoryRef, "repository");
	}

	for (const mirror of payload.backupScheduleMirrors) {
		assertReferenceExists(scheduleRefs, mirror.scheduleRef, "backup schedule");
		assertReferenceExists(repositoryRefs, mirror.repositoryRef, "repository");

		const primaryRepositoryRef = primaryRepositoryRefsByScheduleRef.get(mirror.scheduleRef);
		if (primaryRepositoryRef === mirror.repositoryRef) {
			throw new Error(`Backup schedule cannot mirror its primary repository: ${mirror.scheduleRef}`);
		}
	}

	for (const notification of payload.backupScheduleNotifications) {
		assertReferenceExists(scheduleRefs, notification.scheduleRef, "backup schedule");
		assertReferenceExists(destinationRefs, notification.destinationRef, "notification destination");
	}

	assertUniqueAssignments(
		payload.backupScheduleMirrors.map((mirror) => [mirror.scheduleRef, mirror.repositoryRef] as const),
		"backup schedule mirror",
	);
	assertUniqueAssignments(
		payload.backupScheduleNotifications.map(
			(notification) => [notification.scheduleRef, notification.destinationRef] as const,
		),
		"backup schedule notification",
	);

	return payload;
};
