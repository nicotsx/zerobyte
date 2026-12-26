import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { createApp } from "~/server/app";
import { repoMutex } from "~/server/core/repository-mutex";
import { db } from "~/server/db/db";
import { member, repositoriesTable, repositoryAgentAccessTable } from "~/server/db/schema";
import { createTestSession, createTestSessionWithRegularMember } from "~/test/helpers/auth";
import { createTestVolume } from "~/test/helpers/volume";
import { createTestBackupSchedule } from "~/test/helpers/backup";
import { createTestBackupScheduleMirror } from "~/test/helpers/backup-mirror";
import { createTestRepository } from "~/test/helpers/repository";
import { assertAgentAccess } from "../../repositories/repository-access";
import * as tokens from "../helpers/tokens";
import { agentsService } from "../agents.service";
import { withControllerDeployment } from "~/test/helpers/deployment";

const app = createApp();

const fixture = async () => {
	const { organizationId, headers, user } = await createTestSession();
	const repository = (allowedAgentIds = ["local"]) =>
		createTestRepository({
			organizationId,
			type: "rest",
			config: { backend: "rest", url: "https://repo.example.test" },
			allowedAgentIds,
		});
	const request = (path: string, method: string, body: unknown) =>
		app.request("/api/v1/" + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const grants = async (shortId: string) => {
		const result = await app.request("/api/v1/repositories/" + shortId, { headers });
		expect(result.status).toBe(200);
		return (await result.json()).allowedAgentIds;
	};
	const change = (agentId: string, grant: string[], revoke: string[]) =>
		request("agents/" + agentId + "/repositories", "PATCH", { grant, revoke });
	const enroll = (repositoryIds: string[]) => request("agents", "POST", { name: "Studio", repositoryIds });
	return { organizationId, headers, user, repository, grants, request, change, enroll };
};

test("enrollment and both editors share grants, including before the new machine connects", async () => {
	const { repository, grants, request, change, enroll } = await fixture();
	const a = await repository();
	const b = await repository();
	const response = await enroll([a.id]);
	expect(response.status).toBe(201);
	const { agent, token } = await response.json();
	expect(new Set(await grants(a.shortId))).toEqual(new Set([agent.id, "local"]));
	expect(() => assertAgentAccess(a, "local")).not.toThrow();
	expect(await grants(b.shortId)).toEqual(["local"]);
	await agentsService.exchangeEnrollmentToken(token);
	expect((await change(agent.id, [a.id], [])).status).toBe(409);
	expect((await change(agent.id, [], [b.id])).status).toBe(409);
	expect((await change(agent.id, [b.id], [a.id])).status).toBe(200);
	expect(await grants(a.shortId)).toEqual(["local"]);
	expect(new Set(await grants(b.shortId))).toEqual(new Set([agent.id, "local"]));

	const edit = (expectedAgentIds: string[]) =>
		request("repositories/" + b.shortId, "PATCH", { expectedAgentIds, allowedAgentIds: [agent.id] });
	expect((await edit(["local"])).status).toBe(409);
	expect((await edit((await grants(b.shortId)).toReversed())).status).toBe(200);
	expect(await grants(b.shortId)).toEqual([agent.id]);
	expect((await change(agent.id, [a.id], [b.id])).status).toBe(409);
	expect(await grants(a.shortId)).toEqual(["local"]);
	expect((await change("local", [b.id], [])).status).toBe(200);
	expect((await change(agent.id, [], [b.id])).status).toBe(200);
	expect(await grants(b.shortId)).toEqual(["local"]);
});

test("losing administrator access during token creation prevents enrollment and grants", async ({ onTestFinished }) => {
	const { organizationId, user, repository, enroll } = await fixture();
	const repo = await repository();
	const createToken = tokens.createAgentToken;
	const token = vi.spyOn(tokens, "createAgentToken").mockImplementationOnce(async (...args) => {
		const credentials = await createToken(...args);
		await db.update(member).set({ role: "member" }).where(eq(member.userId, user.id));
		return credentials;
	});
	onTestFinished(() => token.mockRestore());

	expect((await enroll([repo.id])).status).toBe(403);
	expect(await db.query.agentsTable.findMany({ where: { organizationId } })).toEqual([]);
	const grants = await db
		.select()
		.from(repositoryAgentAccessTable)
		.where(eq(repositoryAgentAccessTable.repositoryId, repo.id));
	expect(grants.map((row) => row.agentId)).toEqual(["local"]);
});

test("invalid selections roll back machine creation and all grants", async () => {
	const { organizationId, repository, enroll, grants } = await fixture();
	const a = await repository();
	const disk = await createTestRepository({ organizationId });
	const managed = await createTestRepository({ organizationId, type: "s3", provisioningId: "managed" });
	const other = await createTestRepository({
		organizationId: (await createTestSession()).organizationId,
		type: "rest",
	});
	for (const invalid of [disk.id, managed.id, a.id]) {
		expect((await enroll([a.id, invalid])).status).toBe(400);
	}
	expect((await enroll([a.id, other.id])).status).toBe(404);
	expect(await db.query.agentsTable.findMany({ where: { organizationId } })).toEqual([]);
	expect(await grants(a.shortId)).toEqual(["local"]);
});

test("scopes edits to administrators, machines and repositories in the active organization", async () => {
	const { organizationId, repository, change, grants } = await fixture();
	const a = await repository();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "NAS");
	const member = await createTestSessionWithRegularMember();
	const foreign = await agentsService.createRemoteAgent(member.organizationId, "Other");
	const b = await createTestRepository({ organizationId: member.organizationId, type: "rest" });
	expect((await change(foreign.agent.id, [a.id], [])).status).toBe(404);
	expect((await change(agent.id, [a.id, b.id], [])).status).toBe(404);
	const denied = await app.request("/api/v1/agents/" + foreign.agent.id + "/repositories", {
		method: "PATCH",
		headers: { ...member.headers, "content-type": "application/json" },
		body: JSON.stringify({ grant: [b.id], revoke: [] }),
	});
	expect(denied.status).toBe(403);
	await agentsService.revokeRemoteAgentToken(organizationId, agent.id);
	expect((await change(agent.id, [a.id], [])).status).toBe(400);
	expect(await grants(a.shortId)).toEqual(["local"]);
});

test("concurrent machine edits preserve each other and repository deletion cascades", async () => {
	const { repository, enroll, change, grants } = await fixture();
	const a = await repository();
	const enrollMachine = async () => {
		const response = await enroll([]);
		expect(response.status).toBe(201);
		return (await response.json()).agent.id as string;
	};
	const agents = await Promise.all([enrollMachine(), enrollMachine()]);
	const results = await Promise.all(agents.map((id) => change(id, [a.id], [])));
	expect(results.map((result) => result.status)).toEqual([200, 200]);
	expect((await grants(a.shortId)).sort()).toEqual(["local", ...agents].sort());
	await db.delete(repositoriesTable).where(eq(repositoriesTable.id, a.id));
	expect(
		await db.select().from(repositoryAgentAccessTable).where(eq(repositoryAgentAccessTable.repositoryId, a.id)),
	).toEqual([]);
});

test.each(["machine", "repository"])("rechecks the administrator after a queued %s edit", async (editor) => {
	const { organizationId, user, repository, request, change, grants } = await fixture();
	const repo = await repository();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "Studio");

	const release = await repoMutex.acquireShared(repo.id, "backup");
	const acquire = vi.spyOn(repoMutex, editor === "machine" ? "acquireMany" : "acquireExclusive");
	const response =
		editor === "machine"
			? change(agent.id, [repo.id], [])
			: request("repositories/" + repo.shortId, "PATCH", { allowedAgentIds: ["local", agent.id] });
	try {
		await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
		await db.update(member).set({ role: "member" }).where(eq(member.userId, user.id));
	} finally {
		acquire.mockRestore();
		release();
	}

	expect((await response).status).toBe(403);
	expect(await grants(repo.shortId)).toEqual(["local"]);
});

test("controller edits preserve dormant server access and protect the last remote grant", async () => {
	const { organizationId, headers, repository, grants, request, change } = await fixture();
	const first = await agentsService.createRemoteAgent(organizationId, "NAS");
	const second = await agentsService.createRemoteAgent(organizationId, "Studio");
	const a = first.agent.id;
	const b = second.agent.id;
	await agentsService.exchangeEnrollmentToken(first.token);
	await agentsService.exchangeEnrollmentToken(second.token);
	const repo = await repository(["local", a]);
	const edit = (expectedAgentIds: string[], allowedAgentIds: string[]) =>
		request("repositories/" + repo.shortId, "PATCH", { expectedAgentIds, allowedAgentIds });

	await withControllerDeployment(async () => {
		const machines = await app.request("/api/v1/agents", { headers });
		expect(machines.status).toBe(200);
		expect((await machines.json()).map((machine: { id: string }) => machine.id).sort()).toEqual([a, b].sort());
		expect(await grants(repo.shortId)).toEqual([a]);
		expect((await change("local", [], [repo.id])).status).toBe(404);
		expect((await change(a, [], [repo.id])).status).toBe(409);
		expect((await edit([a], ["local"])).status).toBe(409);
		expect(() => agentsService.deleteRemoteAgent(organizationId, a)).toThrow("Grant another machine");

		expect((await edit([a], [b])).status).toBe(200);
		expect((await edit([a], [a, b])).status).toBe(409);
		expect(await grants(repo.shortId)).toEqual([b]);
		expect((await change(a, [repo.id], [])).status).toBe(200);
		agentsService.deleteRemoteAgent(organizationId, b);
		expect(await grants(repo.shortId)).toEqual([a]);
	});

	expect(new Set(await grants(repo.shortId))).toEqual(new Set(["local", a]));
});

test("controller mode cannot grant a remote-only repository to the server", async () => {
	const { organizationId, repository, grants, request, change } = await fixture();
	const { agent } = await agentsService.createRemoteAgent(organizationId, "NAS");
	const repo = await repository([agent.id]);
	await withControllerDeployment(async () => {
		expect((await change("local", [repo.id], [])).status).toBe(404);
		const response = await request("repositories/" + repo.shortId, "PATCH", {
			allowedAgentIds: ["local", agent.id],
		});
		expect(response.status).toBe(400);
	});
	expect(await grants(repo.shortId)).toEqual([agent.id]);
});

test("grant changes cannot strand a controller schedule or its mirror", async () => {
	const { organizationId, repository, change, request, grants } = await fixture();
	const { agent: a } = await agentsService.createRemoteAgent(organizationId, "Source");
	const { agent: b } = await agentsService.createRemoteAgent(organizationId, "Copy");
	const { agent: c } = await agentsService.createRemoteAgent(organizationId, "Other");
	const source = await createTestVolume({
		organizationId,
		agentId: a.id,
		sourceKind: "filesystem",
		type: null,
		config: null,
		trustedRootId: "home",
		relativePath: "",
	});
	const primary = await repository([a.id, b.id]);
	const mirror = await repository([b.id, c.id]);
	const schedule = await createTestBackupSchedule({ organizationId, repositoryId: primary.id, volumeId: source.id });
	await createTestBackupScheduleMirror(schedule.id, mirror.id);
	await withControllerDeployment(async () => {
		expect((await change(a.id, [], [primary.id])).status).toBe(409);
		const response = await request("repositories/" + mirror.shortId, "PATCH", { allowedAgentIds: [c.id] });
		expect(response.status).toBe(409);
		expect(() => agentsService.deleteRemoteAgent(organizationId, b.id)).toThrow("same remote machine");
		expect(new Set(await grants(primary.shortId))).toEqual(new Set([a.id, b.id]));
		expect(new Set(await grants(mirror.shortId))).toEqual(new Set([b.id, c.id]));
	});
});
