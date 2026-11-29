import { resticDeps } from "~/server/core/restic";
import type { Repository } from "~/server/db/schema";
import { decryptRepositoryConfig } from "../repository-config-secrets";

export const prepareRepositoryExecution = async (repository: Pick<Repository, "config" | "organizationId">) => {
	const repositoryConfig = await decryptRepositoryConfig(repository.config);
	const { isExistingRepository, customPassword } = repositoryConfig;
	const password =
		isExistingRepository && customPassword
			? customPassword
			: await resticDeps.resolveSecret(await resticDeps.getOrganizationResticPassword(repository.organizationId));

	return { repositoryConfig, runtime: { password } };
};
