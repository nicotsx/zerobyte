import { definePlugin } from "nitro";
import { logger } from "@zerobyte/core/node";
import { applicationLayer } from "../../server/modules/lifecycle/bootstrap";
import { acquireApplication } from "../../server/runtime/application";
import { toMessage } from "../../server/utils/errors";

export default definePlugin(async (nitroApp) => {
	const ready = acquireApplication(applicationLayer).catch((err) => {
		logger.error(`Bootstrap failed: ${toMessage(err)}`);
		process.exit(1);
	});

	nitroApp.hooks.hook("close", async () => (await ready).release());

	const handleRequest = nitroApp.fetch;
	nitroApp.fetch = async (request) => {
		const app = await ready;
		return app.run(() => handleRequest(request));
	};

	await ready;
});
