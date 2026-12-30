export interface FileEntry {
	name: string;
	path: string;
	type: string;
	isSymlink?: boolean;
	size?: number;
	modifiedAt?: number;
	mode?: number;
}

export function buildFileEntryMap(files: FileEntry[]): Map<string, FileEntry> {
	const entries = new Map(files.map((file) => [file.path, file]));

	for (const file of files) {
		let path = file.path;
		while (path.lastIndexOf("/") > 0) {
			path = path.slice(0, path.lastIndexOf("/"));
			if (entries.has(path)) break;
			entries.set(path, { path, name: path.slice(path.lastIndexOf("/") + 1), type: "dir" });
		}
	}

	return entries;
}

export type TreeNode = {
	kind: "file" | "folder" | "symlink";
	name: string;
	fullPath: string;
	depth: number;
	size?: number;
};

function nodeKind(entry: FileEntry): TreeNode["kind"] {
	if (entry.isSymlink) return "symlink";
	return entry.type === "file" ? "file" : "folder";
}

function compareNodes(a: TreeNode, b: TreeNode) {
	if (a.kind === "folder" && b.kind !== "folder") return -1;
	if (a.kind !== "folder" && b.kind === "folder") return 1;
	if (a.name < b.name) return -1;
	if (a.name > b.name) return 1;
	return 0;
}

export function buildFileList(files: FileEntry[], foldersOnly: boolean): TreeNode[] {
	const entries = buildFileEntryMap(foldersOnly ? files.filter((file) => nodeKind(file) !== "file") : files);
	const children = new Map<string, TreeNode[]>();

	for (const entry of entries.values()) {
		const segments = entry.path.split("/").filter(Boolean);
		const name = segments.at(-1);
		if (!name) continue;

		const parent = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
		const siblings = children.get(parent) ?? [];
		siblings.push({
			kind: nodeKind(entry),
			name: entry.name || name,
			fullPath: entry.path,
			depth: segments.length - 1,
			size: entry.size,
		});
		children.set(parent, siblings);
	}

	const nodes: TreeNode[] = [];
	function visit(parent: string) {
		const siblings = children.get(parent);
		if (!siblings) return;

		for (const node of siblings.sort(compareNodes)) {
			nodes.push(node);
			if (node.kind === "folder") visit(node.fullPath);
		}
	}

	visit("/");
	return nodes;
}
