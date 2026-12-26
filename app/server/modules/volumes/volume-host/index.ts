import { makeDirectoryBackend } from "./backends/directory";
import { makeNfsBackend } from "./backends/nfs";
import { makeRcloneBackend } from "./backends/rclone";
import { makeSftpBackend } from "./backends/sftp";
import { makeSmbBackend } from "./backends/smb";
import { makeWebdavBackend } from "./backends/webdav";
import type { BackendConfig } from "@zerobyte/contracts/volumes";
import type { VolumeBackend } from "./types";

export const createVolumeBackend = (config: BackendConfig, mountPath: string): VolumeBackend => {
	switch (config.backend) {
		case "directory":
			return makeDirectoryBackend(config, mountPath);
		case "nfs":
			return makeNfsBackend(config, mountPath);
		case "smb":
			return makeSmbBackend(config, mountPath);
		case "webdav":
			return makeWebdavBackend(config, mountPath);
		case "rclone":
			return makeRcloneBackend(config, mountPath);
		case "sftp":
			return makeSftpBackend(config, mountPath);
		default: {
			const _exhaustive: never = config;
			throw new Error("Unsupported backend");
		}
	}
};
