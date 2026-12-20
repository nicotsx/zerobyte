import type { TrustedRootDescriptor } from "./volumes";

export type TrustedRootPurpose = "backup" | "repository" | "browse";

export const trustedRootAllows = (
	root: Pick<TrustedRootDescriptor, "canBackup" | "canStoreRepository">,
	purpose: TrustedRootPurpose,
) => {
	const canStoreRepository = root.canStoreRepository === true;

	switch (purpose) {
		case "backup":
			return root.canBackup;
		case "repository":
			return canStoreRepository;
		case "browse":
			return root.canBackup || canStoreRepository;
	}
};
