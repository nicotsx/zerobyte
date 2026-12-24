import { nativeRestoreTarget, sandboxRestoreTarget } from "../../restic/restore-target";
import { builtinRepositories, remoteRepositories } from "../../repository-access";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import waitForExpect from "wait-for-expect";
import { fromPartial } from "@total-typescript/shoehorn";
import { createAgentMessage, parseAgentMessage, type RestoreRunPayload } from "@zerobyte/contracts/agent-protocol";
import * as resticServer from "@zerobyte/core/restic/server";
import { handleRestoreCancelCommand } from "../restore-cancel";
import { handleControllerCommand } from "../index";
import { handleRestoreRunCommand } from "../restore";
import type { ControllerCommandContext, RunningJob } from "../../context";
import type { RestoreSandbox } from "../../restic/restore-sandbox";
import { resticDeps } from "../../restic/deps";
import { createTrustedRootRegistry, resolveRestoreDestination, type TrustedRootRegistry } from "../../trusted-roots";

afterEach(() => {
	vi.restoreAllMocks();
});

const createRunPayload = (overrides: Partial<RestoreRunPayload> = {}) =>
	fromPartial<RestoreRunPayload>({
		restoreId: "restore-1",
		organizationId: "org-1",
		repositoryId: "repo-1",
		snapshotId: "snapshot-1",
		target: `${process.cwd()}/restore-target`,
		repositoryConfig: { backend: "rest", url: "https://repository.example.test/backup" },
		runtime: { password: "password" },
		options: { organizationId: "org-1", basePath: "/" },
		...overrides,
	});

const createContext = (
	builtinLocal = true,
	trustedRoots: TrustedRootRegistry = new Map(),
	restoreSandbox?: RestoreSandbox,
	protectedPaths: string[] = [],
) => {
	const outboundMessages: string[] = [];
	const runningJobs = new Map<string, RunningJob>();

	const context: ControllerCommandContext = {
		repositories: builtinLocal ? builtinRepositories : remoteRepositories,
		resolveRestoreTarget: builtinLocal
			? nativeRestoreTarget
			: restoreSandbox && sandboxRestoreTarget(trustedRoots, restoreSandbox, protectedPaths),
		protectedPaths: restoreSandbox && protectedPaths,
		startJob: (jobId, job, run) =>
			Effect.gen(function* () {
				runningJobs.set(jobId, job);
				yield* Effect.forkChild(
					run.pipe(
						Effect.ensuring(
							Effect.sync(() => {
								runningJobs.delete(jobId);
							}),
						),
					),
				);
			}),
		trustedRoots,
		resticDeps,
		getRunningJob: (jobId) => Effect.succeed(runningJobs.get(jobId)),
		send: (message) =>
			Effect.sync(() => {
				outboundMessages.push(createAgentMessage(message.type, message.payload));
			}),
	};

	return { context, runningJobs, messages: () => outboundMessages.map((message) => parseAgentMessage(message)) };
};

test("forks restore execution and emits lifecycle events", async () => {
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({
			restore: () =>
				Effect.succeed({
					message_type: "summary" as const,
					files_restored: 2,
					files_skipped: 1,
					bytes_skipped: 0,
				}),
		}),
	);
	const payload = createRunPayload();
	const { context, runningJobs, messages } = createContext();

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleRestoreRunCommand(context, payload);
			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.has(payload.restoreId)).toBe(false);
				}),
			);
		}),
	);

	expect(messages().flatMap((message) => (message?.success ? [message.data.type] : []))).toEqual([
		"restore.started",
		"restore.completed",
	]);
});

test("cancels a running restore with the shared running job registry", async () => {
	vi.spyOn(resticServer, "createRestic").mockReturnValue(
		fromPartial({
			restore: (_config: unknown, _snapshotId: string, _target: string, options: { signal?: AbortSignal }) =>
				Effect.tryPromise(
					() =>
						new Promise<never>((_resolve, reject) => {
							options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
								once: true,
							});
						}),
				),
		}),
	);
	const payload = createRunPayload();
	const { context, runningJobs, messages } = createContext();

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleRestoreRunCommand(context, payload);
			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.get(payload.restoreId)?.kind).toBe("restore");
				}),
			);

			yield* handleRestoreCancelCommand(context, { restoreId: payload.restoreId });

			yield* Effect.promise(() =>
				waitForExpect(() => {
					expect(runningJobs.has(payload.restoreId)).toBe(false);
					expect(
						messages().some((message) => message?.success && message.data.type === "restore.cancelled"),
					).toBe(true);
				}),
			);
		}),
	);
});

test("refuses restore without isolation even with a writable root", async () => {
	const restic = vi.spyOn(resticServer, "createRestic");
	const payload = createRunPayload({ targetRootId: "data", target: "recovered" });
	const roots = createTrustedRootRegistry({
		roots: [{ id: "data", label: "Data", path: process.cwd(), allowBackup: true, allowRestore: true }],
	});
	const { context, messages } = createContext(false, roots);

	await Effect.runPromise(
		Effect.gen(function* () {
			yield* handleControllerCommand(context, { type: "restore.run", payload });
			yield* Effect.promise(() => vi.waitFor(() => expect(messages()).toHaveLength(1)));
		}),
	);

	expect(restic).not.toHaveBeenCalled();
	expect(messages()).toEqual([
		expect.objectContaining({
			success: true,
			data: {
				type: "restore.failed",
				payload: {
					restoreId: payload.restoreId,
					organizationId: payload.organizationId,
					repositoryId: payload.repositoryId,
					snapshotId: payload.snapshotId,
					error: "Restore is not allowed on this agent",
					errorDetails: "Restore is not allowed on this agent",
				},
			},
		}),
	]);
});

test("checks original paths without creating them and grants the parent of a replaceable file", async () => {
	const dir = await realpath(await mkdtemp(path.join(process.cwd(), "restore-check-")));
	try {
		const root = path.join(dir, "root");
		const file = path.join(root, "photos", "file");
		const missing = path.join(root, "missing", "child");
		const alias = path.join(root, "alias");
		await mkdir(root);
		await mkdir(path.dirname(file));
		await writeFile(file, "existing");
		await symlink(path.dirname(file), alias);
		const roots = createTrustedRootRegistry({
			roots: [{ id: "root", label: "Root", path: root, allowBackup: false, allowRestore: true }],
		});
		const protectedPaths = [path.join(root, "agent", "config")];
		const { context, messages } = createContext(
			false,
			roots,
			{ kind: "bubblewrap", command: "/fixture/bwrap" },
			protectedPaths,
		);
		const buildDeps = vi.spyOn(context, "resticDeps");
		const check = async (paths: string[]) => {
			await Effect.runPromise(
				handleControllerCommand(context, {
					type: "filesystem.command",
					payload: { commandId: "check", command: { name: "filesystem.checkRestore", paths } },
				}),
			);
			return messages().at(-1)?.data?.payload;
		};
		expect(await check([file, missing])).toMatchObject({ status: "success", command: { result: true } });
		await expect(realpath(path.dirname(missing))).rejects.toMatchObject({ code: "ENOENT" });
		const parent = path.dirname(file);
		expect(await resolveRestoreDestination(roots, protectedPaths, [file, parent])).toEqual({
			target: "/",
			grants: [{ existing: parent, subfolders: [] }],
		});
		expect(await check([root])).toMatchObject({ status: "success", command: { result: false } });
		expect(await check([file, dir])).toMatchObject({ status: "success", command: { result: false } });
		expect(await check([path.join(alias, "file")])).toMatchObject({
			status: "success",
			command: { result: false },
		});
		expect(JSON.stringify(messages())).not.toContain(root);
		expect(buildDeps).not.toHaveBeenCalled();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test.each(["container", "bubblewrap"] as const)(
	"validates original paths and resolves a new restore folder with %s isolation",
	async (sandbox) => {
		const directory = await mkdtemp(path.join(process.cwd(), "restore-fixture-"));
		try {
			const base = await realpath(directory);
			const photos = path.join(base, "photos");
			const documents = path.join(base, "documents");
			await Promise.all([mkdir(photos), mkdir(documents)]);
			const roots = createTrustedRootRegistry({
				roots: [
					{ id: "photos", label: "Photos", path: photos, allowBackup: true, allowRestore: true },
					{ id: "documents", label: "Documents", path: documents, allowBackup: false, allowRestore: true },
				],
			});
			const restore = vi.fn(() =>
				Effect.succeed({ message_type: "summary" as const, files_restored: 2, files_skipped: 0 }),
			);
			vi.spyOn(resticServer, "createRestic").mockReturnValue(fromPartial({ restore }));

			const send = async (overrides: Partial<RestoreRunPayload>) => {
				const { context, messages } = createContext(false, roots, { kind: sandbox, command: "/fixture/bwrap" });
				const payload = createRunPayload({
					repositoryConfig: { backend: "rest", url: "https://repository.example.test/backup" },
					...overrides,
				});
				await Effect.runPromise(
					Effect.gen(function* () {
						yield* handleControllerCommand(context, { type: "restore.run", payload });
						yield* Effect.promise(() =>
							vi.waitFor(() =>
								expect(messages().at(-1)?.data?.type).toMatch(/^restore\.(completed|failed)$/),
							),
						);
					}),
				);
				return messages().at(-1)?.data;
			};

			for (const { include, exclude, parent } of [
				{ include: [photos, documents], parent: base },
				{ include: [path.join(photos, "image.jpg")], parent: photos },
				{ include: [photos], exclude: [path.join(photos, "private*")], parent: undefined },
				{ include: [photos + "/"], parent: undefined },
			]) {
				const options = { organizationId: "org-1", include, exclude };
				expect(await send({ target: "/", options })).toMatchObject({ type: "restore.completed" });
				expect(restore).toHaveBeenLastCalledWith(
					expect.anything(),
					"snapshot-1",
					"/",
					expect.objectContaining({
						...options,
						originalRoot: sandbox === "bubblewrap" ? parent : undefined,
					}),
				);
			}
			expect(await send({ target: "new/folder", targetRootId: "photos" })).toMatchObject({
				type: "restore.completed",
			});
			expect(restore).toHaveBeenLastCalledWith(
				expect.anything(),
				"snapshot-1",
				path.join(photos, "new", "folder"),
				expect.anything(),
			);

			restore.mockClear();
			const alias = path.join(base, "photos-alias");
			await symlink(photos, alias);
			expect(
				await send({ target: "/", options: { organizationId: "org-1", include: [photos, alias] } }),
			).toMatchObject({
				type: "restore.failed",
				payload: { error: "Restore path is outside the locations that allow restores on this machine" },
			});

			await symlink(documents, path.join(photos, "alias"));
			expect(
				await send({
					target: "/",
					options: { organizationId: "org-1", include: [path.join(photos, "alias", "child")] },
				}),
			).toMatchObject({
				type: "restore.failed",
				payload: { error: expect.stringContaining("symlink") },
			});

			await writeFile(path.join(photos, "existing-file"), "fixture");
			expect(await send({ target: "existing-file/child", targetRootId: "photos" })).toMatchObject({
				type: "restore.failed",
				payload: {
					error: "Restore path cannot be resolved safely",
					errorDetails: "Restore path cannot be resolved safely",
				},
			});
			expect(restore).not.toHaveBeenCalled();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);
