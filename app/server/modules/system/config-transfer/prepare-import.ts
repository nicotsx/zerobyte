import { isSharedRepositoryBackend } from "@zerobyte/contracts/backup-context";
import { Result } from "effect";
import { getDeploymentPolicy } from "~/server/execution/deployment-policy";
import type { SourcePlacement } from "~/server/execution/placement";
import { BadRequestError } from "http-errors-enhanced";
import { normalizeTrustedSourceRelativePath } from "@zerobyte/contracts/volumes";
import { rcloneRemoteNameSchema } from "@zerobyte/core/restic";
import { validateCustomResticParams } from "@zerobyte/core/restic/server";
import { config as serverConfig } from "~/server/core/config";
import { LOCAL_AGENT_ID } from "~/server/modules/agents/constants";
import { validateScheduleTiming } from "~/server/modules/backups/backup.helpers";
import { isValidBackupScheduleName } from "~/server/modules/backups/backup-schedule-name";
import { mapNotificationConfigSecrets } from "~/server/modules/notifications/notification-config-secrets";
import { assertNotificationTargetAllowed } from "~/server/modules/notifications/utils/notification-target-policy";
import { mapRepositoryConfigSecrets } from "~/server/modules/repositories/repository-config-secrets";
import { mapVolumeConfigSecrets } from "~/server/modules/volumes/volume-config-secrets";
import { getMirrorCredentialConflict } from "~/server/utils/backend-compatibility";
import { cryptoUtils } from "~/server/utils/crypto";
import { normalizeRequiredName } from "~/server/utils/names";
import type { SystemInfoDto } from "../system.dto";
import { systemService } from "../system.service";
import { InvalidConfigTransferError } from "./errors";
import type { ConfigTransferModel } from "./model";
import { STORED_SECRET } from "~/lib/stored-secret";

export type PreparedImport = Omit<ConfigTransferModel, "resticPassword"> & {
	sealedResticPassword: string;
};

const sealImportedSecret = async (value: string) => {
	if (value === STORED_SECRET) throw new InvalidConfigTransferError();

	return await cryptoUtils.sealSecret(value);
};

const validateSchedules = (schedules: ConfigTransferModel["backupSchedules"]) => {
	const scheduleNames = new Set<string>();
	const scheduleShortIds = new Set<string>();

	for (const schedule of schedules) {
		if (
			!isValidBackupScheduleName(schedule.name) ||
			scheduleNames.has(schedule.name) ||
			scheduleShortIds.has(schedule.shortId)
		) {
			throw new InvalidConfigTransferError();
		}
		scheduleNames.add(schedule.name);
		scheduleShortIds.add(schedule.shortId);

		const error = validateScheduleTiming(schedule);
		if (error) {
			throw new InvalidConfigTransferError();
		}

		if (schedule.customResticParams.length > 0) {
			const paramError = validateCustomResticParams(schedule.customResticParams);
			if (paramError) {
				throw new InvalidConfigTransferError();
			}
		}
	}
};

const validateBackendReferences = (payload: ConfigTransferModel) => {
	try {
		for (const repository of payload.repositories) {
			if (repository.config.backend === "rclone") rcloneRemoteNameSchema.parse(repository.config.remote);
			if (repository.config.backend === "local") {
				const onAnotherMachine = repository.allowedMachineRefs[0] !== null;
				if (onAnotherMachine !== (repository.config.trustedRootId !== undefined)) throw new Error();
				if (onAnotherMachine) normalizeTrustedSourceRelativePath(repository.config.path);
			}
		}
		for (const volume of payload.volumes) {
			if (volume.sourceKind === "managed" && volume.config.backend === "rclone") {
				rcloneRemoteNameSchema.parse(volume.config.remote);
			}
		}
	} catch {
		throw new InvalidConfigTransferError();
	}
};

const normalizeNames = <Resource extends { name: string }>(resources: Resource[]) => {
	return resources.map((resource) => {
		const name = normalizeRequiredName(resource.name);
		if (name === null) {
			throw new InvalidConfigTransferError();
		}

		return { ...resource, name };
	});
};

const validateUniqueVolumeNames = (volumes: ConfigTransferModel["volumes"]) => {
	const volumeNames = new Set(volumes.map((volume) => volume.name));
	if (volumeNames.size !== volumes.length) {
		throw new InvalidConfigTransferError();
	}
};

const normalizeImportedNames = (payload: ConfigTransferModel): ConfigTransferModel => {
	const repositories = normalizeNames(payload.repositories);
	const volumes = normalizeNames(payload.volumes);
	const notificationDestinations = normalizeNames(payload.notificationDestinations);
	const machines = normalizeNames(payload.machines);
	validateUniqueVolumeNames(volumes);

	return { ...payload, machines, repositories, volumes, notificationDestinations };
};

const importedAgentId = (machineRef: string | null) => (machineRef === null ? LOCAL_AGENT_ID : `machine:${machineRef}`);

const planImport = async (payload: ConfigTransferModel, organizationId: string) => {
	const sources = new Map<string, SourcePlacement>();
	for (const volume of payload.volumes) {
		sources.set(volume.ref, {
			organizationId,
			agentId: importedAgentId(volume.machineRef),
			sourceKind: volume.sourceKind === "managed" ? "managed" : "filesystem",
		});
	}
	const repositories = new Map(
		payload.repositories.map((repository) => [
			repository.ref,
			{
				id: repository.ref,
				name: repository.name,
				config: repository.config,
				organizationId,
				agentId:
					repository.config.backend === "local"
						? importedAgentId(repository.allowedMachineRefs[0] ?? null)
						: LOCAL_AGENT_ID,
				allowedAgentIds: repository.allowedMachineRefs.map(importedAgentId),
				type: repository.config.backend,
			},
		]),
	);

	const { configuration, capabilities } = getDeploymentPolicy();
	const remoteOnly = capabilities.mode === "controller";
	if (remoteOnly) {
		const issues: string[] = [];
		for (const volume of payload.volumes) {
			if (volume.machineRef === null) issues.push(`Source "${volume.name}" needs a remote machine.`);
		}
		for (const repository of payload.repositories) {
			if (!repository.allowedMachineRefs.includes(null)) continue;
			const action = isSharedRepositoryBackend(repository.config.backend)
				? "Grant a remote machine access and remove the server grant."
				: "Move it to an agent disk or a supported network backend.";
			issues.push(`Repository "${repository.name}" requires the server. ${action}`);
		}
		if (issues.length)
			throw new BadRequestError(
				["Update these resources in standard mode and export again.", ...issues].join("\n"),
			);
	}
	const preflight = configuration.preflight(sources.values(), repositories.values());
	if (Result.isFailure(preflight)) throw new BadRequestError(preflight.failure.message);

	const conflicts = new Map<string, string[]>();
	for (const schedule of payload.backupSchedules) {
		const volume = sources.get(schedule.volumeRef);
		const repository = repositories.get(schedule.repositoryRef);
		if (!volume || !repository) throw new InvalidConfigTransferError();
		const plan = configuration.backup(organizationId, volume, repository);
		if (Result.isFailure(plan)) conflicts.set(schedule.ref, [plan.failure.message]);
	}

	const schedulesByRef = new Map(payload.backupSchedules.map((schedule) => [schedule.ref, schedule]));

	for (const mirror of payload.backupScheduleMirrors) {
		const schedule = schedulesByRef.get(mirror.scheduleRef);
		if (!schedule) {
			throw new InvalidConfigTransferError();
		}

		const primaryRepository = repositories.get(schedule.repositoryRef);
		const mirrorRepository = repositories.get(mirror.repositoryRef);

		if (!primaryRepository || !mirrorRepository) {
			throw new InvalidConfigTransferError();
		}

		const plan = configuration.mirror(primaryRepository, mirrorRepository, schedule.customResticParams);
		if (Result.isFailure(plan)) {
			if (plan.failure.reason === "unsupported" && remoteOnly)
				throw new BadRequestError(
					`Schedule "${schedule.name}" cannot mirror to "${mirrorRepository.name}". ${plan.failure.message}`,
				);
			if (plan.failure.reason !== "no-common-agent") throw new InvalidConfigTransferError();
			const reasons = conflicts.get(schedule.ref) ?? [];
			reasons.push(`Review access to mirror "${mirrorRepository.name}". ${plan.failure.message}`);
			conflicts.set(schedule.ref, reasons);
		}
		if (await getMirrorCredentialConflict(primaryRepository, mirrorRepository))
			throw new InvalidConfigTransferError();
	}
	if (remoteOnly && conflicts.size) {
		const reasons = Array.from(
			conflicts,
			([ref, problems]) => `Schedule "${schedulesByRef.get(ref)?.name}" is incompatible. ${problems.join(" ")}`,
		);
		throw new BadRequestError(reasons.join("\n"));
	}
	return conflicts;
};

const createWarnings = (
	payload: ConfigTransferModel,
	capabilities: SystemInfoDto["capabilities"],
	conflicts: Map<string, string[]>,
) => {
	const warnings: string[] = [];
	const volumeRequirements = new Map<string, string>();
	const repositoryRequirements = new Map<string, string>();
	const mirrorRequirements = new Map<string, Set<string>>();
	const volumeBackends = new Set(capabilities.volumeBackends);
	const repositoryBackends = new Set(capabilities.repositoryBackends);
	const machineNamesByRef = new Map(payload.machines.map((machine) => [machine.ref, machine.name]));

	for (const machine of payload.machines) {
		warnings.push(
			`Machine "${machine.name}" was imported offline without credentials. Rotate its enrollment token and reconnect it before using its sources and repositories.`,
		);
	}

	for (const volume of payload.volumes) {
		volumeRequirements.set(volume.ref, `volume "${volume.name}"`);

		if (volume.sourceKind === "agent-filesystem") {
			warnings.push(
				`Source "${volume.name}" requires review of trusted root "${volume.trustedRootId}" on its machine before using it.`,
			);
			continue;
		}

		if (volume.config.backend === "directory") {
			warnings.push(
				`Volume "${volume.name}" uses local directory path "${volume.config.path}". Verify and mount this path on this server before using it.`,
			);
		} else if (!volumeBackends.has(volume.config.backend)) {
			warnings.push(
				`Volume "${volume.name}" uses the "${volume.config.backend}" backend, which is unavailable on this server. Enable that backend and mount the volume before using it.`,
			);
		} else {
			warnings.push(`Volume "${volume.name}" was imported unmounted. Mount it on this server before using it.`);
		}
	}

	for (const repository of payload.repositories) {
		if (repository.config.backend === "local") {
			repositoryRequirements.set(repository.ref, `repository "${repository.name}"`);
			const location =
				repository.allowedMachineRefs[0] === null
					? `uses local path "${repository.config.path}". Verify that this repository exists on this server`
					: `uses path "${repository.config.path}" in location "${repository.config.trustedRootId}". Verify that this repository exists on machine "${machineNamesByRef.get(repository.allowedMachineRefs[0])}"`;
			warnings.push(`Repository "${repository.name}" ${location} before using it.`);
		} else if (!repository.allowedMachineRefs.includes(null)) {
			repositoryRequirements.set(repository.ref, `repository "${repository.name}"`);
			warnings.push(`Reconnect an authorized machine over HTTPS to use repository "${repository.name}".`);
		} else if (!repositoryBackends.has(repository.config.backend)) {
			repositoryRequirements.set(repository.ref, `repository "${repository.name}"`);
			warnings.push(
				`Repository "${repository.name}" uses the "${repository.config.backend}" backend, which is unavailable on this server. Enable that backend before using it.`,
			);
		}
	}

	for (const mirror of payload.backupScheduleMirrors) {
		const requirement = repositoryRequirements.get(mirror.repositoryRef);
		if (!requirement) {
			continue;
		}

		const requirements = mirrorRequirements.get(mirror.scheduleRef) ?? new Set<string>();
		requirements.add(requirement);
		mirrorRequirements.set(mirror.scheduleRef, requirements);
	}

	const schedulesRequiringReview = new Set<string>();

	for (const schedule of payload.backupSchedules) {
		const reasons = conflicts.get(schedule.ref);
		if (reasons) {
			schedulesRequiringReview.add(schedule.ref);
			warnings.push(
				`Schedule "${schedule.name}" cannot run until its source or repository changes. ${reasons.join(" ")}`,
			);
			continue;
		}
		const requirements = new Set<string>();
		const volumeRequirement = volumeRequirements.get(schedule.volumeRef);
		const repositoryRequirement = repositoryRequirements.get(schedule.repositoryRef);

		if (volumeRequirement) {
			requirements.add(volumeRequirement);
		}
		if (repositoryRequirement) {
			requirements.add(repositoryRequirement);
		}
		for (const mirrorRequirement of mirrorRequirements.get(schedule.ref) ?? []) {
			requirements.add(mirrorRequirement);
		}

		if (requirements.size > 0) {
			schedulesRequiringReview.add(schedule.ref);
			if (schedule.enabled) {
				const requirementList = new Intl.ListFormat("en", { type: "conjunction" }).format(requirements);
				warnings.push(
					`Disabled schedule "${schedule.name}" because it references ${requirementList}. Re-enable it after reviewing those imported resources on this server.`,
				);
			}
		}
	}

	return { schedulesRequiringReview, warnings };
};

export const prepareImport = async (
	payload: ConfigTransferModel,
	organizationId: string,
): Promise<{ prepared: PreparedImport; warnings: string[] }> => {
	const normalizedPayload = normalizeImportedNames(payload);
	validateBackendReferences(normalizedPayload);
	validateSchedules(normalizedPayload.backupSchedules);
	const conflicts = await planImport(normalizedPayload, organizationId);
	const systemInfo = await systemService.getSystemInfo();
	const { schedulesRequiringReview, warnings } = createWarnings(
		normalizedPayload,
		systemInfo.capabilities,
		conflicts,
	);

	for (const destination of normalizedPayload.notificationDestinations) {
		try {
			assertNotificationTargetAllowed(destination.config, serverConfig.webhookAllowedOrigins);
		} catch (error) {
			if (!(error instanceof BadRequestError)) throw error;

			destination.enabled = false;
			warnings.push(
				`Imported notification destination "${destination.name}" as disabled. Review its URL and WEBHOOK_ALLOWED_ORIGINS before enabling it.`,
			);
		}
	}

	let repositories: PreparedImport["repositories"];
	let volumes: PreparedImport["volumes"];
	let notificationDestinations: PreparedImport["notificationDestinations"];
	let sealedResticPassword: string;
	try {
		[repositories, volumes, notificationDestinations, sealedResticPassword] = await Promise.all([
			Promise.all(
				normalizedPayload.repositories.map(async (repository) => ({
					...repository,
					config: await mapRepositoryConfigSecrets(repository.config, sealImportedSecret),
				})),
			),
			Promise.all(
				normalizedPayload.volumes.map(async (volume) => {
					if (volume.sourceKind === "agent-filesystem") return volume;

					return { ...volume, config: await mapVolumeConfigSecrets(volume.config, sealImportedSecret) };
				}),
			),
			Promise.all(
				normalizedPayload.notificationDestinations.map(async (destination) => ({
					...destination,
					config: await mapNotificationConfigSecrets(destination.config, sealImportedSecret),
				})),
			),
			sealImportedSecret(normalizedPayload.resticPassword),
		]);
	} catch {
		throw new InvalidConfigTransferError();
	}

	const backupSchedules = normalizedPayload.backupSchedules.map((schedule) => {
		const enabled = schedule.enabled && !schedulesRequiringReview.has(schedule.ref);

		return { ...schedule, enabled };
	});
	const { resticPassword: _resticPassword, ...config } = normalizedPayload;

	return {
		prepared: {
			...config,
			repositories,
			volumes,
			backupSchedules,
			notificationDestinations,
			sealedResticPassword,
		},
		warnings,
	};
};
