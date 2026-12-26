import { db } from "../../db/db";
import { deploymentIssues } from "../../execution/deployment-validation";
import type { DeploymentPolicy } from "../../execution/deployment-policy";
import { runMigrations } from "./migrations";

export const checkControllerDeployment = (policy: DeploymentPolicy["Service"]) => {
	const issues = db.transaction((tx) => deploymentIssues(policy, tx));
	if (issues.length) {
		throw new Error(
			["Cannot start in controller mode.", ...issues, "Restart in standard mode to resolve these issues."].join(
				"\n",
			),
		);
	}
};

export const prepareControllerDatabase = async (policy: DeploymentPolicy["Service"]) => {
	await runMigrations("controller");
	checkControllerDeployment(policy);
};
