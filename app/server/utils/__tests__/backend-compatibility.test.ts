import type { RepositoryConfig } from "@zerobyte/core/restic";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, test, vi } from "vitest";
import { getMirrorIncompatibility } from "../backend-compatibility";

vi.unmock("~/server/utils/crypto");

const server = (config: RepositoryConfig) => ({
	id: crypto.randomUUID(),
	organizationId: "org",
	config,
	agentId: "local",
	allowedAgentIds: ["local"],
});
type SftpConfig = Extract<RepositoryConfig, { backend: "sftp" }>;

const sftp = fromPartial<SftpConfig>({
	backend: "sftp",
	host: "source.example.com",
	user: "backup",
	path: "/source",
	privateKey: "private-key\n",
});

test.each<[string, Partial<SftpConfig>, Partial<SftpConfig>]>([
	["key line endings and final newline", { privateKey: "key\r\nbody" }, { privateKey: "key\nbody\n" }],
	["default SSH settings", {}, { port: 22, skipHostKeyCheck: false, allowLegacySshRsa: false, knownHosts: "" }],
	[
		"matching custom SSH settings",
		{ port: 2222, allowLegacySshRsa: true, knownHosts: "hosts" },
		{ port: 2222, allowLegacySshRsa: true, knownHosts: "hosts" },
	],
	[
		"unused known hosts",
		{ skipHostKeyCheck: true, knownHosts: "source hosts" },
		{ skipHostKeyCheck: true, knownHosts: "mirror hosts" },
	],
])("allows equivalent SFTP %s", async (_, source, mirror) => {
	expect(await getMirrorIncompatibility(server({ ...sftp, ...source }), server({ ...sftp, ...mirror }))).toBeNull();
});

test.each<[string, Partial<SftpConfig>]>([
	["private key", { privateKey: "different-key" }],
	["port", { port: 2222 }],
	["host verification", { skipHostKeyCheck: true }],
	["known hosts", { knownHosts: "custom hosts" }],
	["legacy RSA", { allowLegacySshRsa: true }],
])("rejects differing SFTP %s in either direction with an accurate explanation", async (_, changes) => {
	const mirror = { ...sftp, ...changes };

	for (const [sourceConfig, mirrorConfig] of [
		[sftp, mirror],
		[mirror, sftp],
	]) {
		const reason = await getMirrorIncompatibility(server(sourceConfig), server(mirrorConfig));
		expect(reason).toMatch(/private keys and SSH settings/);
	}
});

test("a shared remote agent must be able to open both mirror repositories with the same credentials", async () => {
	const source = { ...server(sftp), allowedAgentIds: ["one", "both"] };
	const mirror = { ...server({ ...sftp, path: "/mirror" }), allowedAgentIds: ["both", "two"] };
	expect(await getMirrorIncompatibility(source, mirror)).toBeNull();
	const other = { ...mirror, config: { ...sftp, privateKey: "different" } };
	expect(await getMirrorIncompatibility(source, other)).toMatch(/private keys/);
});

test("preserves unrelated backend compatibility and credential rejection", async () => {
	const s3: RepositoryConfig = {
		backend: "s3",
		endpoint: "https://s3.example.com",
		bucket: "backup",
		accessKeyId: "access",
		secretAccessKey: "secret",
	};

	expect(await getMirrorIncompatibility(server(s3), server({ ...s3, bucket: "mirror" }))).toBeNull();
	expect(await getMirrorIncompatibility(server(s3), server({ ...s3, secretAccessKey: "other" }))).toBe(
		"Both use S3 backends with different credentials",
	);
	expect(await getMirrorIncompatibility(server(sftp), server(s3))).toBeNull();
	expect(await getMirrorIncompatibility(server(sftp), server({ backend: "local", path: "/mirror" }))).toBeNull();
});

test("requires matching region overrides when a mirror copy opens two S3 endpoints", async () => {
	const source = {
		backend: "s3" as const,
		endpoint: "https://s3.example.com",
		bucket: "backup",
		accessKeyId: "access",
		secretAccessKey: "secret",
		region: "eu-central-1",
	};
	const mirror = { ...source, bucket: "mirror" };

	expect(await getMirrorIncompatibility(server(source), server(mirror))).toBeNull();
	expect(await getMirrorIncompatibility(server(source), server({ ...mirror, region: "us-east-1" }))).toMatch(
		/matching signing region overrides/,
	);
	expect(await getMirrorIncompatibility(server({ ...mirror, region: undefined }), server(source))).toMatch(
		/matching signing region overrides/,
	);
	expect(await getMirrorIncompatibility(server(source), server({ ...mirror, backend: "r2" }))).toMatch(
		/matching signing region overrides/,
	);
	expect(await getMirrorIncompatibility(server({ backend: "local", path: "/backup" }), server(mirror))).toBeNull();
});
