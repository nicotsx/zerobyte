import { expect, test, vi } from "vitest";
import type { ResticDeps } from "../../types";
import { buildEnv } from "../build-env";
import { addCommonArgs } from "../add-common-args";
import { cleanupTemporaryKeys } from "../cleanup-temporary-keys";

const repository = { backend: "local" as const, path: "/unused" };
const dependencies: ResticDeps = {
	resolveSecret: async (value) => value,
	getOrganizationResticPassword: async () => "test-password",
	resticCacheDir: "/unused",
	resticPassFile: "/unused",
	defaultExcludes: [],
	rcloneConfigFile: "/unused",
};

test("a deployment policy rejects a repository before credentials or execution files are prepared", async () => {
	const password = vi.fn(dependencies.getOrganizationResticPassword);
	await expect(
		buildEnv(repository, "tenant", {
			...dependencies,
			getOrganizationResticPassword: password,
			validateRepositoryConfig: () => {
				throw new Error("Repository forbidden");
			},
		}),
	).rejects.toThrow("Repository forbidden");
	expect(password).not.toHaveBeenCalled();
});

test.each([false, true])(
	"controller cache policy disableCache=%s is enforced in execution arguments",
	async (disableCache) => {
		const env = await buildEnv(repository, "tenant", { ...dependencies, disableCache });
		try {
			const args: string[] = [];
			addCommonArgs(args, env, repository);
			expect(args.includes("--no-cache")).toBe(disableCache);
		} finally {
			await cleanupTemporaryKeys(env, dependencies);
		}
	},
);
