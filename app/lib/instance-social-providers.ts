export const INSTANCE_SOCIAL_PROVIDERS = ["google"] as const;

export type InstanceSocialProvider = (typeof INSTANCE_SOCIAL_PROVIDERS)[number];

export const INSTANCE_SOCIAL_PROVIDER_NAMES = {
	google: "Google",
} satisfies Record<InstanceSocialProvider, string>;

export function isInstanceSocialProvider(providerId: string): providerId is InstanceSocialProvider {
	return providerId === "google";
}
