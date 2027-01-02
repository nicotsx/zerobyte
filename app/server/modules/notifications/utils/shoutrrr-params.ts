import { BadRequestError } from "http-errors-enhanced";

export const normalizeShoutrrrParamName = (key: string) => key.replaceAll("\u0130", "i").toLowerCase();

export const getTransportScheme = (url: URL) => {
	const supportsScheme = url.protocol === "ntfy:" || url.protocol === "bark:";
	let scheme: "http" | "https" | undefined;
	for (const [key, value] of url.searchParams) {
		const name = normalizeShoutrrrParamName(key);
		const isLegacyScheme = supportsScheme && name === "scheme";
		if (name !== "disabletls" && !isLegacyScheme) continue;
		if (scheme !== undefined) throw new BadRequestError("Specify the notification transport only once.");

		const setting = value.toLowerCase();
		if (isLegacyScheme) {
			if (setting !== "http" && setting !== "https") throw new BadRequestError("Invalid notification scheme.");
			scheme = setting;
		} else if (["true", "1", "yes", "y"].includes(setting)) {
			scheme = "http";
		} else if (["false", "0", "no", "n"].includes(setting)) {
			scheme = "https";
		} else {
			throw new BadRequestError("Invalid DisableTLS value.");
		}
	}

	return scheme ?? "https";
};

export const getHttpEndpointOrigin = (url: URL, name: "apiurl" | "tokenurl") => {
	let value: string | undefined;
	for (const [key, param] of url.searchParams) {
		if (!/^[\x21-\x7e]+$/.test(key)) {
			throw new BadRequestError("Invalid notification parameter name.");
		}
		if (key.toLowerCase() !== name) continue;
		if (value !== undefined) throw new BadRequestError(`Specify ${name} only once.`);
		value = param;
	}

	if (!value) return null;

	const isHttpUrl = /^https?:\/\/[^/]/i.test(value) && !/[\s\\]/.test(value);
	const endpoint = isHttpUrl ? URL.parse(value) : null;
	if (!endpoint || endpoint.username || endpoint.password) {
		throw new BadRequestError(`Invalid notification ${name} endpoint.`);
	}
	return endpoint.origin;
};
