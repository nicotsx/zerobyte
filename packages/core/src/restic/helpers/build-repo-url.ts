import { type RepositoryConfig, sftpRepositoryAddressSchema } from "../schemas";
import { buildRcloneRemotePath } from "./rclone-remote";

export const buildRepoUrl = (config: RepositoryConfig): string => {
	switch (config.backend) {
		case "local":
			if (config.trustedRootId !== undefined)
				throw new Error("Repository must be resolved on its owning machine");

			return config.path.startsWith("local:") ? config.path : `local:${config.path}`;
		case "s3": {
			const endpoint = config.endpoint.trim().replace(/\/$/, "");
			return `s3:${endpoint}/${config.bucket}`;
		}
		case "r2": {
			const endpoint = config.endpoint
				.trim()
				.replace(/^https?:\/\//, "")
				.replace(/\/$/, "");
			return `s3:${endpoint}/${config.bucket}`;
		}
		case "gcs":
			return `gs:${config.bucket}:/`;
		case "azure":
			return `azure:${config.container}:/`;
		case "rclone":
			return `rclone:${buildRcloneRemotePath(config.remote, config.path)}`;
		case "rest": {
			const pathSuffix = config.path ? `/${config.path}` : "";
			return `rest:${config.url}${pathSuffix}`;
		}
		case "sftp": {
			const { user, host } = sftpRepositoryAddressSchema.parse(config);
			return `sftp:${user}@${host}:${config.path}`;
		}
		default: {
			throw new Error(`Unsupported repository backend: ${JSON.stringify(config)}`);
		}
	}
};
