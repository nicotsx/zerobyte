import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fromPartial } from "@total-typescript/shoehorn";
import { createControllerMessage, parseAgentMessage, type AgentMessage } from "@zerobyte/contracts/agent-protocol";
import { expect, test, vi } from "vitest";
import { createControllerSession } from "../controller-session";
import { createTrustedRootRegistry } from "../trusted-roots";
import * as sandbox from "../restic/restore-sandbox";
import { createRunPayload } from "../commands/__tests__/backup-run.harness";

test.skipIf(!Bun.which("restic"))(
	"backs up, browses and restores an agent repository with real Restic",
	async () => {
		const base = await realpath(await mkdtemp(join(process.cwd(), "agent-repo-")));
		const data = join(base, "data");
		const storage = join(base, "storage");
		await Promise.all([mkdir(data), mkdir(storage)]);
		const trustedRoots = createTrustedRootRegistry({
			roots: [
				{ id: "data", label: "Data", path: data, allowBackup: true, allowRestore: true },
				{ id: "storage", label: "Storage", path: storage, allowBackup: false, allowRepository: true },
			],
		});
		// Exercise the container adapter on development machines without Linux namespaces.
		const adapter = vi.spyOn(sandbox, "getRestoreSandbox").mockReturnValue({ kind: "container" });
		const events: AgentMessage[] = [];
		const session = createControllerSession(
			fromPartial({
				send: (wire: string) => {
					const message = parseAgentMessage(wire);
					if (message?.success) events.push(message.data);
				},
			}),
			{ trustedRoots, resticCommand: "restic" },
		);
		const waitFor = async (...types: AgentMessage["type"][]) => {
			const event = await vi.waitFor(
				() => {
					const next = events.find((e) => types.includes(e.type));
					if (!next) throw new Error("Received " + events.map((e) => e.type).join(", "));
					return next;
				},
				{ timeout: 10000 },
			);
			expect(event.type, JSON.stringify(event.payload)).toBe(types[0]);
			events.length = 0;
			return event;
		};
		const common = {
			organizationId: "org-1",
			repositoryConfig: { backend: "local", trustedRootId: "storage", path: "repo" },
			runtime: { password: "test" },
		} as const;
		try {
			session.onOpen();
			const command = async (name: "restic.init" | "restic.snapshots") => {
				session.onMessage(
					createControllerMessage("restic.command", { ...common, commandId: name, command: { name } }),
				);
				const event = await waitFor("restic.commandResult");
				if (event.type !== "restic.commandResult" || event.payload.status !== "success")
					throw new Error(JSON.stringify(event.payload));
				return JSON.parse(event.payload.data);
			};
			expect(await command("restic.init")).toMatchObject({ success: true });
			await writeFile(join(data, "hello.txt"), "hello");
			session.onMessage(
				createControllerMessage(
					"backup.run",
					createRunPayload({ ...common, source: { rootId: "data", relativePath: "" } }),
				),
			);
			await waitFor("backup.completed", "backup.failed");
			const [snapshot] = await command("restic.snapshots");
			expect(snapshot.paths).toEqual([data]);
			session.onMessage(
				createControllerMessage("restore.run", {
					...common,
					restoreId: "restore",
					repositoryId: "repo",
					snapshotId: snapshot.id,
					targetRootId: "data",
					target: "recovered",
					options: { organizationId: "org-1", basePath: data },
				}),
			);
			await waitFor("restore.completed", "restore.failed");
			expect(await readFile(join(data, "recovered", "hello.txt"), "utf8")).toBe("hello");
		} finally {
			session.close();
			adapter.mockRestore();
			await rm(base, { recursive: true, force: true });
		}
	},
	45000,
);
