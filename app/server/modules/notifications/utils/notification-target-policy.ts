import { BadRequestError } from "http-errors-enhanced";
import type { NotificationConfig } from "~/schemas/notifications";
import { config } from "~/server/core/config";
import { getHttpEndpointOrigin, getTransportScheme } from "./shoutrrr-params";

type ShoutrrrTargetGetter = (url: URL) => readonly string[];

const getHttpTargets = (url: URL) => [`${getTransportScheme(url)}://${url.host}`];
const getHttpsTargets = (url: URL) => [`https://${url.host}`];
const getMqttTargets = (url: URL) => [`${url.protocol}//${url.host || "localhost"}`];

const fixedProviderShoutrrrSchemes = new Set([
	"discord",
	"ifttt",
	"join",
	"logger",
	"notifiarr",
	"pushover",
	"pushbullet",
	"slack",
	"teams",
	"twilio",
	"wecom",
]);

const getGoogleChatTargets = (url: URL) => {
	if (!url.host) {
		return [];
	}

	const target = `https://${url.host}`;
	return getComparableTarget(target) === "https://chat.googleapis.com" ? [] : [target];
};

const getSignalTargets = (url: URL) => {
	if (!url.hostname || url.port === "0") {
		throw new BadRequestError("Invalid Signal notification target");
	}

	for (const key of url.searchParams.keys()) {
		const name = key.toLowerCase();
		if (name === "host" || name === "port") {
			throw new BadRequestError("Specify the Signal host and port in the URL, not in query parameters.");
		}
	}

	// Shoutrrr uses port 8080 for both HTTP and HTTPS when the port is omitted.
	const scheme = getTransportScheme(url);
	return [`${scheme}://${url.hostname}:${url.port || "8080"}`];
};

const customShoutrrrTargets: Record<string, ShoutrrrTargetGetter> = {
	bark: getHttpTargets,
	generic: getHttpTargets,
	"generic+http": (url) => [`http://${url.host}`],
	"generic+https": getHttpsTargets,
	googlechat: getGoogleChatTargets,
	gotify: getHttpTargets,
	hangouts: getGoogleChatTargets,
	lark: getHttpsTargets,
	matrix: getHttpTargets,
	mattermost: getHttpTargets,
	mqtt: getMqttTargets,
	mqtts: getMqttTargets,
	ntfy: (url) => {
		const target = `${getTransportScheme(url)}://${url.host}`;
		return getComparableTarget(target) === "https://ntfy.sh" ? [] : [target];
	},
	opsgenie: getHttpsTargets,
	pagerduty: getHttpsTargets,
	rocketchat: getHttpTargets,
	signal: getSignalTargets,
	smtp: (url) => {
		const targets = url.host ? [`smtp://${url.host}`] : [];
		const tokenOrigin = getHttpEndpointOrigin(url, "tokenurl");
		if (tokenOrigin) targets.push(tokenOrigin);
		return targets;
	},
	telegram: (url) => {
		const origin = getHttpEndpointOrigin(url, "apiurl");
		return !origin || origin === "https://api.telegram.org" ? [] : [origin];
	},
	zulip: getHttpsTargets,
};

const getComparableTarget = (target: string) => {
	if (!URL.canParse(target)) {
		return null;
	}

	const url = new URL(target);
	if (url.origin !== "null") {
		return url.origin;
	}

	return url.host ? `${url.protocol}//${url.host}` : null;
};

const isAllowedNotificationTarget = (target: string, allowedTargets: readonly string[]) => {
	const comparableTarget = getComparableTarget(target);
	return (
		comparableTarget !== null &&
		allowedTargets.some((allowedTarget) => getComparableTarget(allowedTarget) === comparableTarget)
	);
};

const assertTargetAllowed = (target: string, allowedTargets: readonly string[]) => {
	if (config.runtime === "desktop") {
		return;
	}
	if (!isAllowedNotificationTarget(target, allowedTargets)) {
		throw new BadRequestError(
			`Notification webhook URL origin is not allowed. Add ${getComparableTarget(target) ?? target} to WEBHOOK_ALLOWED_ORIGINS.`,
		);
	}
};

const getCustomShoutrrrTargets = (shoutrrrUrl: string) => {
	const parsedUrl = URL.parse(shoutrrrUrl);
	if (!parsedUrl) {
		throw new BadRequestError("Invalid custom Shoutrrr URL");
	}

	const scheme = parsedUrl.protocol.slice(0, -1).toLowerCase();
	if (fixedProviderShoutrrrSchemes.has(scheme)) {
		return [];
	}

	if (!Object.hasOwn(customShoutrrrTargets, scheme)) {
		throw new BadRequestError(`Custom Shoutrrr scheme "${scheme}" is not supported by the SSRF policy.`);
	}

	return customShoutrrrTargets[scheme](parsedUrl);
};

const getNotificationTargets = (notificationConfig: NotificationConfig): readonly string[] => {
	switch (notificationConfig.type) {
		case "email":
		case "slack":
		case "discord":
		case "pushover":
		case "telegram":
			return [];
		case "generic":
			return [notificationConfig.url];
		case "gotify":
			return [notificationConfig.serverUrl];
		case "ntfy":
			return notificationConfig.serverUrl ? [notificationConfig.serverUrl] : [];
		case "custom":
			return getCustomShoutrrrTargets(notificationConfig.shoutrrrUrl);
		default: {
			const _exhaustive: never = notificationConfig;
			throw new BadRequestError(
				`Unsupported notification type "${(_exhaustive as NotificationConfig).type}" for the SSRF policy.`,
			);
		}
	}
};

export const assertNotificationTargetAllowed = (
	notificationConfig: NotificationConfig,
	allowedTargets: readonly string[],
) => {
	for (const target of getNotificationTargets(notificationConfig)) {
		assertTargetAllowed(target, allowedTargets);
	}
};
