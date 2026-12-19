import type { RepositoryConfig } from "@zerobyte/core/restic";
import * as fs from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { logger } from "@zerobyte/core/node";
import * as os from "node:os";
import * as path from "node:path";
import { reportSourceError } from "./filesystem-paths";
import { z } from "zod";
import {
	agentTrustedRootSchema,
	MAX_AGENT_TRUSTED_ROOTS,
	type AgentTrustedRoot,
} from "@zerobyte/contracts/agent-protocol";
import {
	trustedRootAllows,
	getLocalFilesystemRootId,
	trustedRootDescriptorSchema,
	filesystemSourceSchema,
	normalizeTrustedSourceRelativePath,
	type FilesystemSource,
} from "@zerobyte/contracts/volumes";

const configuredRootSchema = z.object({
	id: trustedRootDescriptorSchema.shape.id,
	label: trustedRootDescriptorSchema.shape.label,
	path: z.string().trim().min(1),
	allowBackup: z.boolean().default(true),
	allowRestore: z.boolean().optional(),
	allowRepository: z.boolean().optional(),
});

export const configuredRootsSchema = z
	.array(configuredRootSchema)
	.max(MAX_AGENT_TRUSTED_ROOTS, `ZEROBYTE_AGENT_ROOTS must contain at most ${MAX_AGENT_TRUSTED_ROOTS} roots`);

export type ConfiguredRoot = z.infer<typeof configuredRootSchema>;

type TrustedRoot = {
	descriptor: AgentTrustedRoot;
	canonicalPath: string;
};

export type TrustedRootRegistry = ReadonlyMap<string, TrustedRoot>;

const expandHome = (configuredPath: string) => {
	if (configuredPath === "~") {
		return os.homedir();
	}

	if (configuredPath.startsWith("~/") || configuredPath.startsWith("~\\")) {
		return path.join(os.homedir(), configuredPath.slice(2));
	}

	if (configuredPath.startsWith("~")) {
		throw new Error(`Trusted root path does not support another user's home: ${configuredPath}`);
	}

	return configuredPath;
};

export const resolveConfiguredRootPath = (configuredPath: string) => path.resolve(expandHome(configuredPath));

export const parseConfiguredRoots = (rawValue: string): ConfiguredRoot[] => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawValue);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`ZEROBYTE_AGENT_ROOTS must be valid JSON: ${message}`);
	}

	const result = configuredRootsSchema.safeParse(parsed);

	if (!result.success) {
		throw new Error(`Invalid ZEROBYTE_AGENT_ROOTS: ${result.error.message}`);
	}

	assertUniqueRootFields(result.data);

	return result.data;
};

const assertUniqueRootFields = (roots: ConfiguredRoot[]) => {
	const ids = new Set<string>();
	const labels = new Set<string>();

	for (const root of roots) {
		const normalizedLabel = root.label.toLocaleLowerCase();
		if (ids.has(root.id)) {
			throw new Error(`ZEROBYTE_AGENT_ROOTS contains duplicate id "${root.id}"`);
		}
		if (labels.has(normalizedLabel)) {
			throw new Error(`ZEROBYTE_AGENT_ROOTS contains duplicate label "${root.label}"`);
		}

		ids.add(root.id);
		labels.add(normalizedLabel);
	}
};

const resolveCanonicalPath = (absolutePath: string) => {
	try {
		return fs.realpathSync.native(absolutePath);
	} catch (error) {
		// WinFsp drives (e.g. rclone mount) make the native realpath fail with EUNKNOWN
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EUNKNOWN") {
			return fs.realpathSync(absolutePath);
		}
		throw error;
	}
};

const canonicalizeRoot = (root: ConfiguredRoot): TrustedRoot => {
	const absolutePath = resolveConfiguredRootPath(root.path);

	let canonicalPath: string;

	try {
		canonicalPath = resolveCanonicalPath(absolutePath);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Trusted root "${root.id}" cannot be resolved: ${message}`);
	}

	const stats = fs.statSync(canonicalPath);

	if (!stats.isDirectory()) {
		throw new Error(`Trusted root "${root.id}" is not a directory`);
	}

	const descriptor = agentTrustedRootSchema.parse({
		id: root.id,
		label: root.label,
		canBackup: root.allowBackup,
		...(root.allowRepository && { canStoreRepository: true }),
		...(root.allowRestore && { canRestore: true }),
	});

	return { descriptor, canonicalPath };
};

export const createTrustedRootRegistry = (options?: {
	roots?: ConfiguredRoot[];
	builtinLocal?: boolean;
}): TrustedRootRegistry => {
	const configuredRoots = [...(options?.roots ?? [])];
	const builtinRootIds = new Set<string>();

	if (options?.builtinLocal) {
		const rootPaths: string[] = [];

		if (process.platform === "win32") {
			for (const driveLetter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
				const rootPath = `${driveLetter}:\\`;

				if (fs.existsSync(rootPath)) {
					rootPaths.push(rootPath);
				}
			}
		} else {
			rootPaths.push(path.parse(process.cwd()).root);
		}

		const builtinRoots = rootPaths.map((rootPath) => ({
			id: getLocalFilesystemRootId(rootPath),
			label: process.platform === "win32" ? `Local filesystem (${rootPath.slice(0, 2)})` : "Local filesystem",
			path: rootPath,
			allowBackup: true,
		}));

		for (const root of builtinRoots) builtinRootIds.add(root.id);
		configuredRoots.unshift(...builtinRoots);
	}

	if (configuredRoots.length > MAX_AGENT_TRUSTED_ROOTS) {
		throw new Error(`The agent may expose at most ${MAX_AGENT_TRUSTED_ROOTS} roots, including its built-in root`);
	}

	assertUniqueRootFields(configuredRoots);

	const entries = configuredRoots.flatMap((root) => {
		try {
			const trustedRoot = canonicalizeRoot(root);

			return [[root.id, trustedRoot] as const];
		} catch (error) {
			if (process.platform === "win32" && builtinRootIds.has(root.id)) return [];
			throw error;
		}
	});

	return new Map(entries);
};

export const getTrustedRootDescriptors = (registry: TrustedRootRegistry) => {
	return [...registry.values()].map((root) => root.descriptor);
};

export const normalizeTrustedRelativePath = normalizeTrustedSourceRelativePath;

export const isInsideRoot = (canonicalRoot: string, candidate: string) => {
	const relative = path.relative(canonicalRoot, candidate);
	return (
		relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
	);
};

export const resolveFilesystemSource = async (
	registry: TrustedRootRegistry,
	referenceInput: FilesystemSource,
	purpose: "backup" | "browse" = "backup",
) => {
	const reference = filesystemSourceSchema.parse(referenceInput);
	const root = registry.get(reference.rootId);

	if (!root) {
		throw new Error(`Unknown trusted root "${reference.rootId}"`);
	}

	if (!trustedRootAllows(root.descriptor, purpose)) {
		throw new Error(`Trusted root "${reference.rootId}" does not allow backups`);
	}

	const relativePath = normalizeTrustedRelativePath(reference.relativePath);
	const unresolvedPath = path.resolve(root.canonicalPath, relativePath);

	if (!isInsideRoot(root.canonicalPath, unresolvedPath)) {
		throw new Error("Trusted source path escapes its configured root");
	}

	let canonicalPath: string;

	try {
		canonicalPath = await realpath(unresolvedPath);
	} catch (error) {
		throw new Error(reportSourceError(error, "Trusted source path cannot be resolved"));
	}

	if (!isInsideRoot(root.canonicalPath, canonicalPath)) {
		throw new Error("Trusted source path escapes its configured root through a symlink");
	}

	return {
		canonicalPath,
		containmentRootPath: root.canonicalPath,
	};
};

const resolvePath = async (absolutePath: string) => {
	const missingSegments: string[] = [];
	let candidate = absolutePath;

	for (;;) {
		let existingPath: string;

		try {
			existingPath = await realpath(candidate);
		} catch (error) {
			const parent = path.dirname(candidate);
			const isMissing = error instanceof Error && "code" in error && error.code === "ENOENT";

			if (!isMissing || parent === candidate) {
				throw error;
			}

			const isDanglingLink = await lstat(candidate).then(
				() => true,
				(error: unknown) => {
					if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
					throw error;
				},
			);
			if (isDanglingLink) {
				throw new Error("Restore path cannot be resolved safely");
			}

			missingSegments.unshift(path.basename(candidate));
			candidate = parent;
			continue;
		}

		if (missingSegments.includes("..")) {
			throw new Error("Restore path cannot be resolved safely");
		}

		return { canonical: path.join(existingPath, ...missingSegments), existing: existingPath, missingSegments };
	}
};

const resolveRestoreEntry = (absolutePath: string) =>
	resolvePath(absolutePath).catch((error: unknown) => {
		logger.warn("Could not resolve a restore path", error);
		throw new Error("Restore path cannot be resolved safely");
	});

export type RestoreGrant = { existing: string; subfolders: string[] };

const resolveRestorePath = async (
	registry: TrustedRootRegistry,
	target: string,
	rootId?: string,
): Promise<RestoreGrant> => {
	const root = rootId === undefined ? undefined : registry.get(rootId);
	if (rootId !== undefined && !root?.descriptor.canRestore) {
		throw new Error("The selected location does not allow restores");
	}

	const candidate = root ? path.join(root.canonicalPath, normalizeTrustedRelativePath(target)) : target;
	if (!path.isAbsolute(candidate)) throw new Error("Original restore paths must be absolute");

	const roots = root ? [root] : [...registry.values()];
	const isAllowed = (entry: string) =>
		roots.some((root) => root.descriptor.canRestore && isInsideRoot(root.canonicalPath, entry));

	const outsideLocation = "Restore path is outside the locations that allow restores on this machine";
	if (!isAllowed(candidate)) throw new Error(outsideLocation);

	const entry = await resolveRestoreEntry(candidate);
	if (!isAllowed(entry.canonical) || !isAllowed(entry.existing)) throw new Error(outsideLocation);
	if (!root && path.resolve(candidate) !== entry.canonical) {
		throw new Error("The original path follows a symlink. Choose a custom restore location.");
	}

	const { existing, missingSegments } = entry;
	const stats = await lstat(existing).catch(() => {
		throw new Error("Restore path cannot be resolved safely");
	});

	// Restic must be able to replace a file, so mount its parent instead of the file itself.
	if (!root && !missingSegments.length && stats.isFile()) {
		const parent = path.dirname(existing);
		if (!isAllowed(parent)) throw new Error(outsideLocation);
		return { existing: parent, subfolders: [] };
	}
	if (!stats.isDirectory()) throw new Error("Choose a directory for the restore location");

	// For missing originals, Restic creates the last component (which may be a file).
	return { existing, subfolders: root ? missingSegments : missingSegments.slice(0, -1) };
};

// Planning and execution share these checks. Only execution may create directories.
export const resolveRestoreDestination = async (
	registry: TrustedRootRegistry,
	protectedPaths: string[],
	destination: string[] | FilesystemSource,
) => {
	const entries = Array.isArray(destination) ? destination : [destination];
	if (!entries.length) throw new Error("Choose a restore location on this machine");

	const blocked = (
		await Promise.all(
			protectedPaths.map(async (entry) => {
				const absolute = path.resolve(entry);
				return [absolute, (await resolveRestoreEntry(absolute)).canonical];
			}),
		)
	).flat();

	const grants = new Map<string, RestoreGrant>();
	let target = "/";
	for (const entry of entries) {
		const grant =
			typeof entry === "string"
				? await resolveRestorePath(registry, entry)
				: await resolveRestorePath(registry, entry.relativePath, entry.rootId);
		const writable = path.join(grant.existing, ...grant.subfolders);
		if (blocked.some((dir) => isInsideRoot(dir, writable) || isInsideRoot(writable, dir))) {
			throw new Error("Restore target path overlaps a protected location");
		}
		if (typeof entry !== "string") target = writable;
		grants.set(writable, grant);
	}
	return { target, grants: [...grants.values()] };
};

// Remote machines only accept root-relative local repositories. Never interpret a controller path as a host path.
export const resolveRepositoryConfig = async (
	registry: TrustedRootRegistry,
	config: RepositoryConfig,
	builtinLocal = false,
): Promise<RepositoryConfig> => {
	if (config.backend !== "local") return config;
	const { trustedRootId, ...local } = config;
	if (builtinLocal && trustedRootId === undefined) return local;
	const root = trustedRootId && registry.get(trustedRootId);
	if (!root || !root.descriptor.canStoreRepository)
		throw new Error("Choose a location that allows repository storage");
	const relative = normalizeTrustedRelativePath(config.path);
	const target = path.resolve(root.canonicalPath, relative);
	const { canonical } = await resolvePath(target);
	if (!isInsideRoot(root.canonicalPath, canonical) || target !== canonical)
		throw new Error("Invalid repository path");
	return { ...local, path: canonical };
};
