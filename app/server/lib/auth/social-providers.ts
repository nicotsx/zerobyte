import { INSTANCE_SOCIAL_PROVIDERS, type InstanceSocialProvider } from "~/lib/instance-social-providers";
import { config } from "~/server/core/config";

export function getInstanceSsoConfig(provider: InstanceSocialProvider) {
	return provider === "google" ? config.googleSso : config.githubSso;
}

export function enabledSocialProviders() {
	if (config.runtime !== "server") return [];

	return INSTANCE_SOCIAL_PROVIDERS.filter((provider) => getInstanceSsoConfig(provider).enabled);
}
