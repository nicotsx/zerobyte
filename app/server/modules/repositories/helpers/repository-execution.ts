import { repositorySecrets } from "~/server/core/repository-secrets";
import type { Repository } from "~/server/db/schema";
import { decryptRepositoryConfig } from "../repository-config-secrets";

export const prepareRepositoryExecution = async (repository: Pick<Repository, "config" | "organizationId">) => {
	const repositoryConfig = await decryptRepositoryConfig(repository.config);
	const { isExistingRepository, customPassword } = repositoryConfig;
	const password =
		isExistingRepository && customPassword
			? customPassword
			: await repositorySecrets.resolveSecret(
					await repositorySecrets.getOrganizationResticPassword(repository.organizationId),
				);

	return { repositoryConfig, runtime: { password } };
};
