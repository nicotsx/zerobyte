export const INSTANCE_SOCIAL_PROVIDERS = ["google", "github"] as const;

export type InstanceSocialProvider = (typeof INSTANCE_SOCIAL_PROVIDERS)[number];

export const INSTANCE_SOCIAL_PROVIDER_NAMES = {
	google: "Google",
	github: "GitHub",
} satisfies Record<InstanceSocialProvider, string>;

export function isInstanceSocialProvider(providerId: string): providerId is InstanceSocialProvider {
	return providerId === "google" || providerId === "github";
}
