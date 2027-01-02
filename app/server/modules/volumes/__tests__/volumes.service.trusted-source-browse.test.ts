import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { LOCAL_FILESYSTEM_ROOT_ID } from "@zerobyte/contracts/volumes";
import { LOCAL_AGENT_ID } from "../../agents/constants";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { fromPartial } from "@total-typescript/shoehorn";
import {
	createAgentMessage,
	parseAgentMessage,
	type AgentWireMessage,
	type FilesystemCommand,
} from "@zerobyte/contracts/agent-protocol";
import { db } from "~/server/db/db";
import { agentsTable } from "~/server/db/schema";
import { withContext } from "~/server/core/request-context";
import { createTestSession } from "~/test/helpers/auth";
import { handleFilesystemCommand } from "../../../../../apps/agent/src/commands/filesystem";
import type { ControllerCommandContext } from "../../../../../apps/agent/src/context";
import {
	createBuiltinRootRegistry,
	createTrustedRootRegistry,
	getTrustedRootDescriptors,
} from "../../../../../apps/agent/src/trusted-roots";
import { createTrustedFilesystemSource } from "./trusted-filesystem-source.fixture";

const agentManagerMock = vi.hoisted(() => ({
	isAgentReady: vi.fn(),
	runFilesystemCommand: vi.fn(),
}));

vi.mock("../../agents/agents-manager", () => ({
	agentManager: agentManagerMock,
}));

import { volumeService } from "../volume.service";
import { withControllerDeployment } from "~/test/helpers/deployment";
import { runFilesystemCommand } from "../volume-execution-source";

test("filesystem commands check the deployment that runs the effect", async () => {
	const browse = runFilesystemCommand(LOCAL_AGENT_ID, "org", {
		name: "filesystem.browse",
		source: { rootId: LOCAL_FILESYSTEM_ROOT_ID, relativePath: "" },
	});
	await withControllerDeployment(async () => {
		await expect(Effect.runPromise(browse)).rejects.toThrow("built-in agent is unavailable");
	});
	expect(agentManagerMock.runFilesystemCommand).not.toHaveBeenCalled();
});

afterEach(() => {
	vi.restoreAllMocks();
	agentManagerMock.runFilesystemCommand.mockReset();
});

beforeEach(() => {
	agentManagerMock.isAgentReady.mockReset();
	agentManagerMock.isAgentReady.mockReturnValue(true);
});

describe("trusted filesystem source browsing", () => {
	test.each(["connecting", "degraded", "offline"] as const)(
		"propagates dispatch failures for %s machines",
		async (status) => {
			const { organizationId, user } = await createTestSession();
			const { agentId } = await createTrustedFilesystemSource(organizationId, "online");
			await db.update(agentsTable).set({ status }).where(eq(agentsTable.id, agentId));
			agentManagerMock.runFilesystemCommand.mockReturnValue(
				Effect.fail(new Error(`Source machine is ${status}`)),
			);
			await withContext({ organizationId, userId: user.id }, async () => {
				await expect(volumeService.browseFilesystem(agentId, "photos", "")).rejects.toThrow(`is ${status}`);
			});
		},
	);

	test("rejects revoked, missing, and non-backup-capable source descriptors", async () => {
		const { organizationId, user } = await createTestSession();
		const { agentId } = await createTrustedFilesystemSource(organizationId);

		await withContext({ organizationId, userId: user.id }, async () => {
			await db.update(agentsTable).set({ revokedAt: Date.now() }).where(eq(agentsTable.id, agentId));
			await expect(volumeService.browseFilesystem(agentId, "photos", "")).rejects.toThrow("is revoked");

			await db
				.update(agentsTable)
				.set({ revokedAt: null, capabilities: { trustedRoots: [] } })
				.where(eq(agentsTable.id, agentId));
			await expect(volumeService.browseFilesystem(agentId, "photos", "")).rejects.toThrow("not advertised");

			await db
				.update(agentsTable)
				.set({
					capabilities: {
						trustedRoots: [{ id: "photos", label: "Photos", canBackup: false }],
					},
				})
				.where(eq(agentsTable.id, agentId));
			await expect(volumeService.browseFilesystem(agentId, "photos", "")).rejects.toThrow(
				"does not allow backups",
			);

			await expect(volumeService.browseFilesystem("missing-agent", "photos", "")).rejects.toThrow(
				"Source machine not found",
			);
		});
	});

	test("passes raw relative browse paths to the trusted root", async () => {
		const { organizationId, user } = await createTestSession();
		const agentId = `agent-${randomUUID()}`;
		await db.insert(agentsTable).values({
			id: agentId,
			organizationId,
			name: "NAS agent",
			kind: "remote",
			status: "online",
			capabilities: {
				trustedRoots: [{ id: "photos", label: "Photos", canBackup: true }],
			},
		});
		agentManagerMock.runFilesystemCommand.mockReturnValue(
			Effect.succeed({
				name: "filesystem.browse",
				result: { directories: [], path: "family" },
			}),
		);

		await withContext({ organizationId, userId: user.id }, async () => {
			await volumeService.browseFilesystem(agentId, "photos", "trusted-root:photos");
			await volumeService.browseFilesystem(agentId, "photos", "family//summer/./");
			await expect(volumeService.browseFilesystem(agentId, "photos", "family/../private")).rejects.toThrow(
				"cannot traverse outside its root",
			);
		});

		expect(agentManagerMock.runFilesystemCommand).toHaveBeenNthCalledWith(1, agentId, organizationId, {
			name: "filesystem.browse",
			source: { rootId: "photos", relativePath: "trusted-root:photos" },
		});
		expect(agentManagerMock.runFilesystemCommand).toHaveBeenNthCalledWith(2, agentId, organizationId, {
			name: "filesystem.browse",
			source: { rootId: "photos", relativePath: "family/summer" },
		});
	});

	test.each([false, true])(
		"round-trips logical browse paths across two levels, builtinLocal=%s",
		async (builtinLocal) => {
			const { organizationId, user } = await createTestSession();
			const agentId = builtinLocal ? LOCAL_AGENT_ID : `agent-${randomUUID()}`;
			const rootId = builtinLocal ? LOCAL_FILESYSTEM_ROOT_ID : "filesystem";
			const roots = [{ id: "filesystem", label: "Filesystem", path: "/", allowBackup: true }];
			const registry = (builtinLocal ? createBuiltinRootRegistry : createTrustedRootRegistry)({ roots });
			await db
				.insert(agentsTable)
				.values({
					id: agentId,
					organizationId: builtinLocal ? null : organizationId,
					name: "Filesystem agent",
					kind: builtinLocal ? "local" : "remote",
					status: "online",
					capabilities: { trustedRoots: getTrustedRootDescriptors(registry) },
				})
				.onConflictDoUpdate({
					target: agentsTable.id,
					set: { status: "online", capabilities: { trustedRoots: getTrustedRootDescriptors(registry) } },
				});
			agentManagerMock.runFilesystemCommand.mockImplementation(
				(_agentId: string, _organizationId: string, command: FilesystemCommand) =>
					Effect.tryPromise(async () => {
						const outboundMessages: AgentWireMessage[] = [];

						const send: ControllerCommandContext["send"] = (message) =>
							Effect.sync(() => {
								outboundMessages.push(createAgentMessage(message.type, message.payload));
							});

						const context = fromPartial<ControllerCommandContext>({
							trustedRoots: registry,
							send,
						});
						const commandId = randomUUID();
						const payload = { commandId, command };
						await Effect.runPromise(handleFilesystemCommand(context, payload));
						const outboundMessage = outboundMessages[0];
						const parsedMessage = parseAgentMessage(outboundMessage);
						if (!parsedMessage?.success || parsedMessage.data.type !== "filesystem.commandResult") {
							throw new Error("Agent returned an invalid browse response");
						}
						if (parsedMessage.data.payload.status !== "success") {
							throw new Error(parsedMessage.data.payload.error);
						}
						return parsedMessage.data.payload.command;
					}),
			);
			const canonicalWorkingDirectory = fs.realpathSync.native(process.cwd());
			const pathSegments = canonicalWorkingDirectory.split(path.sep).filter(Boolean);
			const firstSegment = pathSegments[0];
			const secondSegment = pathSegments[1];
			if (!firstSegment || !secondSegment) {
				throw new Error("Expected the working directory to have at least two path segments");
			}

			await withContext({ organizationId, userId: user.id }, async () => {
				const rootResult = await volumeService.browseFilesystem(agentId, rootId, "");
				expect(rootResult.path).toBe("");
				const firstDirectory = rootResult.directories.find((directory) => directory.name === firstSegment);
				expect(firstDirectory?.path).toBe(firstSegment);
				if (!firstDirectory) {
					throw new Error(`Expected root browse result to contain ${firstSegment}`);
				}

				const directoryResult = await volumeService.browseFilesystem(agentId, rootId, firstSegment);
				expect(directoryResult.path).toBe(firstDirectory.path);
				const secondDirectory = directoryResult.directories.find(
					(directory) => directory.name === secondSegment,
				);
				expect(secondDirectory?.path).toBe(`${firstSegment}/${secondSegment}`);
				if (!secondDirectory) {
					throw new Error(`Expected nested browse result to contain ${secondSegment}`);
				}

				const childResult = await volumeService.browseFilesystem(
					agentId,
					rootId,
					`${firstSegment}/${secondSegment}`,
				);
				expect(childResult.path).toBe(secondDirectory.path);
			});
		},
	);
});
