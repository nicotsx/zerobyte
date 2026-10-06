import { getCapabilities } from "../../core/capabilities";
import { config } from "../../core/config";
import { readPasswordLoginDisabled } from "../auth/sign-in-methods";
import type { UpdateInfoDto } from "./system.dto";
import semver from "semver";
import { cache, cacheKeys } from "../../utils/cache";
import { logger } from "@zerobyte/core/node";
import { db } from "../../db/db";
import { appMetadataTable } from "../../db/schema";
import { PASSWORD_LOGIN_DISABLED_KEY, REGISTRATION_ENABLED_KEY } from "~/server/core/constants";
import type { BackendType } from "@zerobyte/contracts/volumes";
import type { RepositoryBackend } from "@zerobyte/core/restic";
import { serverHasRuntimeFeature } from "~/server/lib/permission-service";
import { ForbiddenError } from "http-errors-enhanced";

const CACHE_TTL = 60 * 60;

const getSystemInfo = async () => {
	const capabilities = await getCapabilities();
	const volumeBackends: BackendType[] = ["directory"];
	const repositoryBackends: RepositoryBackend[] = ["local", "s3", "r2", "gcs", "azure", "sftp", "rest"];

	if (serverHasRuntimeFeature("remoteVolumeBackends")) {
		if (capabilities.sysAdmin) {
			volumeBackends.push("nfs", "smb", "webdav", "sftp");
		}

		if (capabilities.sysAdmin && capabilities.rclone) {
			volumeBackends.push("rclone");
		}

		if (capabilities.rclone) {
			repositoryBackends.push("rclone");
		}
	}

	return {
		runtime: config.runtime,
		capabilities: {
			rclone: capabilities.rclone,
			sysAdmin: capabilities.sysAdmin,
			volumeBackends,
			repositoryBackends,
		},
	};
};

interface GitHubRelease {
	tag_name: string;
	prerelease: boolean;
	html_url: string;
	published_at: string;
	body: string;
}

const getUpdates = async (): Promise<UpdateInfoDto> => {
	const CACHE_KEY = cacheKeys.system.githubReleases(config.appVersion);

	const cached = cache.get<UpdateInfoDto>(CACHE_KEY);
	if (cached) {
		return cached;
	}

	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 5000);

		const response = await fetch("https://api.github.com/repos/nicotsx/zerobyte/releases?per_page=100", {
			signal: controller.signal,
			headers: {
				"User-Agent": "zerobyte-app",
			},
		}).finally(() => clearTimeout(timeoutId));

		if (!response.ok) {
			throw new Error(`GitHub API returned ${response.status}`);
		}

		const releases = (await response.json()) as GitHubRelease[];
		const currentVersion = config.appVersion;

		const formattedReleases = releases
			.filter((r) => !r.prerelease)
			.map((r) => ({
				version: r.tag_name,
				url: r.html_url,
				publishedAt: r.published_at,
				body: r.body,
			}));

		const latestRelease = formattedReleases.find((release) => semver.valid(release.version));
		const latestVersion = latestRelease?.version ?? currentVersion;

		const hasUpdate = !!(
			currentVersion !== "dev" &&
			semver.valid(currentVersion) &&
			semver.valid(latestVersion) &&
			semver.gt(latestVersion, currentVersion)
		);

		const missedReleases =
			currentVersion === "dev" || !semver.valid(currentVersion)
				? []
				: formattedReleases.filter((r) => !!(semver.valid(r.version) && semver.gt(r.version, currentVersion)));

		const data = { currentVersion, latestVersion, hasUpdate, missedReleases };

		cache.set(CACHE_KEY, data, CACHE_TTL);

		return data;
	} catch (error) {
		logger.error("Failed to fetch updates from GitHub:", error);
		return {
			currentVersion: config.appVersion,
			latestVersion: config.appVersion,
			hasUpdate: false,
			missedReleases: [],
		};
	}
};

const canRegisterPublicUser = async () => {
	if (await isRegistrationEnabled()) return true;

	const existingUser = await db.query.usersTable.findFirst({ columns: { id: true } });

	return !existingUser;
};

const isRegistrationEnabled = async () => {
	if (config.authPolicyOverrides.registrationEnabled !== undefined) {
		return config.authPolicyOverrides.registrationEnabled;
	}

	const result = await db.query.appMetadataTable.findFirst({
		where: { key: REGISTRATION_ENABLED_KEY },
	});

	return result?.value === "true";
};

const isPasswordLoginDisabled = () => Promise.resolve(readPasswordLoginDisabled());

const saveAuthSetting = async (key: string, enabled: boolean) => {
	const now = Date.now();
	const value = String(enabled);

	await db
		.insert(appMetadataTable)
		.values({ key, value, createdAt: now, updatedAt: now })
		.onConflictDoUpdate({ target: appMetadataTable.key, set: { value, updatedAt: now } });

	logger.info(`${key} set to: ${value}`);
};

const setRegistrationEnabled = async (enabled: boolean) => {
	if (config.authPolicyOverrides.registrationEnabled !== undefined) {
		throw new ForbiddenError(
			"ENABLE_REGISTRATIONS is set. Change or remove it and restart Zerobyte to update this setting.",
		);
	}

	await saveAuthSetting(REGISTRATION_ENABLED_KEY, enabled);
};

const setPasswordLoginDisabled = async (disabled: boolean) => {
	if (config.authPolicyOverrides.passwordLoginDisabled !== undefined) {
		throw new ForbiddenError(
			"DISABLE_PASSWORD_LOGIN is set. Change or remove it and restart Zerobyte to update this setting.",
		);
	}

	await saveAuthSetting(PASSWORD_LOGIN_DISABLED_KEY, disabled);
};

const isDevPanelEnabled = () => config.flags.enableDevPanel;

const getRegistrationStatus = async () => ({
	enabled: await isRegistrationEnabled(),
	forcedByEnvironment: config.authPolicyOverrides.registrationEnabled !== undefined,
});

const getPasswordLoginStatus = async () => ({
	disabled: await isPasswordLoginDisabled(),
	forcedByEnvironment: config.authPolicyOverrides.passwordLoginDisabled !== undefined,
});

export const systemService = {
	getSystemInfo,
	getUpdates,
	canRegisterPublicUser,
	isRegistrationEnabled,
	getRegistrationStatus,
	setRegistrationEnabled,
	isPasswordLoginDisabled,
	getPasswordLoginStatus,
	setPasswordLoginDisabled,
	isDevPanelEnabled,
};
