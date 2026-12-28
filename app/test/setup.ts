import "./setup-shared";
import { aroundEach, beforeAll } from "vitest";

const { createTestDb } = await import("~/test/helpers/db");
await createTestDb();

let withStandardDeployment: typeof import("./helpers/deployment").withStandardDeployment;

// Load once after the suite registers mocks, without reloading config after vi.resetModules().
beforeAll(async () => {
	withStandardDeployment = (await import("./helpers/deployment")).withStandardDeployment;
});

aroundEach((run) => withStandardDeployment(run));
