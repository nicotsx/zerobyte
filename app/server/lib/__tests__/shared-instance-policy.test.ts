import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Effect } from "effect";
import { config } from "~/server/core/config";
import { restic } from "~/server/core/restic";
import type { RepositoryConfig } from "@zerobyte/core/restic";
import { cryptoUtils } from "~/server/utils/crypto";
import { getInstanceFeatures, getStorageBackends } from "~/server/lib/permission-service";
import {
	assertSharedAgentAllowed,
	assertSharedBackupOptionsAllowed,
	assertSharedRepositoryAllowed,
	validateSharedRepositoryExecution,
} from "../shared-instance-policy";

const originalPolicy = config.sharedInstance;
const repository: RepositoryConfig = {
	backend: "s3",
	endpoint: "https://storage.example.com",
	bucket: "tenant-backups",
	accessKeyId: "tenant-key",
	secretAccessKey: "tenant-secret",
};

beforeEach(() => {
	config.sharedInstance = { enabled: true, storageOrigins: ["https://storage.example.com"] };
});

afterEach(() => {
	config.sharedInstance = originalPolicy;
	vi.restoreAllMocks();
});

test("shared mode allows explicit S3/R2 credentials on operator-approved storage origins", async () => {
	for (const backend of ["s3", "r2"] as const) {
		await expect(validateSharedRepositoryExecution({ ...repository, backend })).resolves.toBeUndefined();
	}
});

test.each([
	"http://storage.example.com",
	"https://storage.example.com.evil.test",
	"https://127.0.0.1",
	"https://169.254.169.254",
	"https://storage.example.com/path",
	"https://storage.example.com?target=other",
	"https://user@storage.example.com",
	"https://storage.example.com#fragment",
	"storage.example.com",
	"https://storage.example.com/../",
	" https://storage.example.com",
])("rejects unapproved or ambiguous storage endpoint %s", (endpoint) => {
	expect(() => assertSharedRepositoryAllowed({ ...repository, endpoint })).toThrow();
});

test.each([
	{ backend: "local", path: "/etc" },
	{ backend: "rclone", remote: "operator", path: "" },
	{ backend: "rest", url: "https://storage.example.com" },
	{ backend: "azure", accountName: "operator", accountKey: "key", container: "backups" },
	{ backend: "gcs", projectId: "project", bucket: "backups", credentialsJson: "{}" },
	{
		backend: "sftp",
		host: "localhost",
		user: "root",
		privateKey: "key",
		port: 22,
		path: "/",
		skipHostKeyCheck: false,
		allowLegacySshRsa: false,
	},
] satisfies RepositoryConfig[])("rejects the $backend backend", (value) => {
	expect(() => assertSharedRepositoryAllowed(value)).toThrow(/only support S3 and R2/);
});

test.each([
	{ insecureTls: true },
	{ cacert: "certificate" },
	{ accessKeyId: " " },
	{ secretAccessKey: "" },
	{ bucket: "other/path" },
	{ bucket: "bucket?x=1" },
])("rejects unsafe repository options %j", (options) => {
	expect(() => assertSharedRepositoryAllowed({ ...repository, ...options })).toThrow();
});

test("cannot fall back to ambient cloud credentials after stored secrets are resolved", async () => {
	vi.spyOn(cryptoUtils, "resolveSecret").mockResolvedValue("");
	await expect(validateSharedRepositoryExecution(repository)).rejects.toThrow(/explicit tenant credentials/);
});

test("controller repository operations reject stored local repositories before execution", async () => {
	await expect(
		Effect.runPromise(restic.snapshots({ backend: "local", path: "/etc" }, { organizationId: "tenant" })),
	).rejects.toThrow(/only support S3 and R2/);
});

test("local dispatch, webhooks and custom flags are denied while remote IDs remain usable", () => {
	expect(() => assertSharedAgentAllowed("local")).toThrow(/filesystem access/);
	expect(() => assertSharedAgentAllowed("tenant-machine")).not.toThrow();
	expect(() => assertSharedBackupOptionsAllowed({ backupWebhooks: { pre: { url: "http://localhost" } } })).toThrow(
		/webhooks/,
	);
	expect(() => assertSharedBackupOptionsAllowed({ customResticParams: ["--pack-size 999999"] })).toThrow(
		/Custom Restic/,
	);
	expect(() =>
		assertSharedBackupOptionsAllowed({ backupWebhooks: { pre: null, post: null }, customResticParams: [] }),
	).not.toThrow();
});

test("shared capabilities remove local operations without affecting self-hosted defaults", () => {
	expect(getInstanceFeatures()).toMatchObject({
		localFilesystem: false,
		configurationImport: false,
		notifications: false,
		webhooks: false,
		customResticParams: false,
		customRepositoryTls: false,
		ssoManagement: false,
		remoteVolumeBackends: false,
	});
	config.sharedInstance.enabled = false;
	expect(getInstanceFeatures()).toMatchObject({
		localFilesystem: true,
		configurationImport: true,
		notifications: true,
		webhooks: true,
		customResticParams: true,
		customRepositoryTls: true,
		ssoManagement: true,
		remoteVolumeBackends: true,
	});
	expect(() => assertSharedRepositoryAllowed({ backend: "local", path: "/backups" })).not.toThrow();
});

test("shared storage offers agent folders and only configured controller backends", async () => {
	const capabilities = { sysAdmin: true, rclone: true };
	const original = config.flags.enableRemoteAgents;
	config.flags.enableRemoteAgents = true;

	try {
		expect(getStorageBackends(capabilities)).toEqual({
			volumeBackends: [],
			repositoryBackends: ["local", "s3", "r2"],
		});

		config.sharedInstance.storageOrigins = [];
		expect(getStorageBackends(capabilities).repositoryBackends).toEqual(["local"]);
		expect(() => assertSharedRepositoryAllowed(repository)).toThrow();

		const folder = { backend: "local", path: "/backups" } as const;
		await expect(validateSharedRepositoryExecution(folder, "tenant-agent")).resolves.toBeUndefined();
		await expect(validateSharedRepositoryExecution(folder, "local")).rejects.toThrow();
	} finally {
		config.flags.enableRemoteAgents = original;
	}
});
