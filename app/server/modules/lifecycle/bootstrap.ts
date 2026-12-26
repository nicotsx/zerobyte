import { config } from "../../core/config";
import { executionCapabilities } from "../../execution/capabilities";
import { createDeploymentPolicy } from "../../execution/deployment-policy";
import { getProcessSingleton } from "../../utils/process-singleton";
import { createStandardApplication } from "./standard";

const createApplication = () => createStandardApplication(createDeploymentPolicy(executionCapabilities(config)));

export const acquireApplication = async () => {
	if (config.deploymentMode !== "standard") throw new Error("Controller deployment is not available in this build.");
	return getProcessSingleton("__zerobyteApplication", createApplication).acquire();
};
