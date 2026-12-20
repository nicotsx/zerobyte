import type { ConfigTransferModelV3 } from "../v3/model";
import type { ConfigTransferModelV4 } from "./model";

export const migrateConfigTransferV3ToV4 = (payload: ConfigTransferModelV3): ConfigTransferModelV4 => ({
	...payload,
	repositories: payload.repositories.map(({ machineRef, ...repository }) => {
		if (repository.config.backend !== "local" && machineRef !== null) {
			throw new Error("Only local repositories can belong to a machine in v3");
		}
		const shared = repository.config.backend !== "local" && repository.config.backend !== "rclone";
		return {
			...repository,
			allowedMachineRefs: shared ? [null, ...payload.machines.map((machine) => machine.ref)] : [machineRef],
		};
	}),
});
