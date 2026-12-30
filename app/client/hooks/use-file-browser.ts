import { useCallback, useEffect, useMemo, useState } from "react";
import { parseError } from "~/client/lib/errors";
import { logger } from "~/client/lib/logger";
import type { FileEntry } from "../components/file-tree";

export type FetchFolderResult = {
	files: FileEntry[];
	offset?: number;
	limit?: number;
	total?: number;
	hasMore?: boolean;
};

type FetchFolderFn = (path: string, offset?: number) => Promise<FetchFolderResult>;

type PathTransformFns = {
	strip?: (path: string) => string;
	add?: (path: string) => string;
};

type UseFileBrowserOptions = {
	initialData?: FetchFolderResult;
	isLoading?: boolean;
	fetchFolder: FetchFolderFn;
	prefetchFolder?: (path: string) => void;
	pathTransform?: PathTransformFns;
	rootPath?: string;
};

type FolderPaginationState = {
	currentOffset: number;
	limit: number;
	hasMore: boolean;
	isLoadingMore: boolean;
};

export const useFileBrowser = (props: UseFileBrowserOptions) => {
	const { initialData, isLoading, fetchFolder, prefetchFolder, pathTransform, rootPath = "/" } = props;
	const [folderErrors, setFolderErrors] = useState<ReadonlyMap<string, string>>(new Map());
	const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
	const [fetchedFolders, setFetchedFolders] = useState<Set<string>>(new Set([rootPath]));
	const [loadingFolders, setLoadingFolders] = useState<Set<string>>(new Set());
	const [allFiles, setAllFiles] = useState<Map<string, FileEntry>>(new Map());
	const [folderPagination, setFolderPagination] = useState<Map<string, FolderPaginationState>>(new Map());

	const stripPath = pathTransform?.strip;
	const addPath = pathTransform?.add;

	const setFolderError = useCallback((path: string, message?: string) => {
		setFolderErrors((prev) => {
			const next = new Map(prev);
			if (message === undefined) next.delete(path);
			else next.set(path, message);
			return next;
		});
	}, []);

	const mergeFolder = useCallback(
		(folderPath: string, result: FetchFolderResult, offset = 0, limit = 100) => {
			setAllFiles((prev) => {
				const next = new Map(prev);
				for (const file of result.files) {
					const path = stripPath ? stripPath(file.path) : file.path;
					if (path !== folderPath) next.set(path, { ...file, path });
				}
				return next;
			});

			setFolderPagination((prev) => {
				const next = new Map(prev);
				next.set(folderPath, {
					currentOffset: result.offset ?? offset,
					limit: result.limit ?? limit,
					hasMore: result.hasMore ?? false,
					isLoadingMore: false,
				});
				return next;
			});
		},
		[stripPath],
	);

	useEffect(() => {
		if (!initialData) return;
		// oxlint-disable-next-line react/set-state-in-effect -- Preserve loaded pages when refreshing the root.
		mergeFolder(rootPath, initialData);
		setFetchedFolders((prev) => new Set(prev).add(rootPath));
	}, [initialData, mergeFolder, rootPath]);

	const fileArray = useMemo(() => Array.from(allFiles.values()), [allFiles]);

	const handleFolderToggle = useCallback(
		async (folderPath: string, expanded: boolean) => {
			setExpandedFolders((prev) => {
				const next = new Set(prev);
				if (expanded) {
					next.add(folderPath);
				} else {
					next.delete(folderPath);
				}
				return next;
			});

			if (!expanded || fetchedFolders.has(folderPath)) return;

			setFolderError(folderPath);
			setLoadingFolders((prev) => new Set(prev).add(folderPath));

			try {
				const pathToFetch = addPath ? addPath(folderPath) : folderPath;
				const result = await fetchFolder(pathToFetch);

				mergeFolder(folderPath, result);
				setFetchedFolders((prev) => new Set(prev).add(folderPath));
			} catch (error) {
				logger.error("Failed to fetch folder contents:", error);
				setFolderError(folderPath, parseError(error)?.message ?? "Failed to read folder");
			} finally {
				setLoadingFolders((prev) => {
					const next = new Set(prev);
					next.delete(folderPath);
					return next;
				});
			}
		},
		[fetchedFolders, fetchFolder, mergeFolder, addPath, setFolderError],
	);

	const handleLoadMore = useCallback(
		async (folderPath: string) => {
			const pagination = folderPagination.get(folderPath);
			if (!pagination?.hasMore || pagination?.isLoadingMore) {
				return;
			}

			setFolderError(folderPath);
			setFolderPagination((prev) => {
				const next = new Map(prev);
				next.set(folderPath, { ...pagination, isLoadingMore: true });
				return next;
			});

			try {
				const pathToFetch = addPath ? addPath(folderPath) : folderPath;
				const nextOffset = pagination.currentOffset + pagination.limit;
				const result = await fetchFolder(pathToFetch, nextOffset);

				mergeFolder(folderPath, result, nextOffset, pagination.limit);
			} catch (error) {
				logger.error("Failed to load more files:", error);
				setFolderError(folderPath, parseError(error)?.message ?? "Failed to read folder");
				setFolderPagination((prev) => {
					const next = new Map(prev);
					next.set(folderPath, { ...pagination, isLoadingMore: false });
					return next;
				});
			}
		},
		[folderPagination, fetchFolder, mergeFolder, addPath, setFolderError],
	);

	const handleFolderHover = useCallback(
		(folderPath: string) => {
			if (!fetchedFolders.has(folderPath) && !loadingFolders.has(folderPath) && prefetchFolder) {
				const pathToPrefetch = addPath ? addPath(folderPath) : folderPath;
				prefetchFolder(pathToPrefetch);
			}
		},
		[fetchedFolders, loadingFolders, prefetchFolder, addPath],
	);

	const getFolderPagination = useCallback(
		(folderPath: string) => {
			return folderPagination.get(folderPath) ?? { hasMore: false, isLoadingMore: false };
		},
		[folderPagination],
	);

	const retryFolder = useCallback(
		async (folderPath: string) => {
			if (fetchedFolders.has(folderPath)) {
				await handleLoadMore(folderPath);
				return;
			}
			await handleFolderToggle(folderPath, true);
		},
		[fetchedFolders, handleFolderToggle, handleLoadMore],
	);

	return {
		folderErrors,
		fileArray,
		expandedFolders,
		loadingFolders,
		handleFolderToggle,
		handleFolderHover,
		handleLoadMore,
		getFolderPagination,
		retryFolder,
		isLoading: Boolean(isLoading) && fileArray.length === 0,
		isEmpty: fileArray.length === 0 && !isLoading,
	};
};
