import { config } from "../../core/config";
import { executionCapabilities } from "../../execution/capabilities";
import { createDeploymentPolicy } from "../../execution/deployment-policy";
import { getProcessSingleton } from "../../utils/process-singleton";
import { createControllerApplication } from "./controller";
import { createStandardApplication } from "./standard";

const createApplication = () => {
	const policy = createDeploymentPolicy(executionCapabilities(config));
	const mode = config.deploymentMode;
	const host = mode === "controller" ? createControllerApplication(policy) : createStandardApplication(policy);
	return { mode, host };
};

export const acquireApplication = async () => {
	const application = getProcessSingleton("__zerobyteApplication", createApplication);
	if (application.mode !== config.deploymentMode) throw new Error("Restart Zerobyte to change deployment mode.");
	return application.host.acquire();
};
