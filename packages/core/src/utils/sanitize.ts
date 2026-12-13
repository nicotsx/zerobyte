/**
 * Sanitizes sensitive information from strings
 * This removes passwords and credentials from logs and error messages
 */
export const sanitizeSensitiveData = (text: string): string => {
	if (process.env.NODE_ENV === "development") {
		return text;
	}

	let sanitized = text.replace(/\b(pass|password)=((?:\\.|[^\s,])*)/gi, "$1=***");

	sanitized = sanitized.replace(/\/\/([^:@\s/?#]+):([^\s/?#]+)@/g, "//$1:***@");

	// A slash can be part of a malformed HTTP password. Skip valid host-and-port authorities.
	sanitized = sanitized.replace(
		/(\bhttps?:\/\/[^:[\]@\s/?#]+:)(?!\d+\/)[^@\s/?#]+\/[^@\s?#]*(?:@[^\s/?#]*)?@/gi,
		"$1***@",
	);

	// Gotify puts its token in the final path segment.
	sanitized = sanitized.replace(
		/(\bgotify:\/\/[^/\s?#"]+\/(?:[^\s?#"]*\/)?)([^/\s?#"]+)(?=[\s?#"]|$)/gi,
		(url, prefix: string, token: string) => (token.includes(":") && token.includes("@") ? `${prefix}***` : url),
	);

	return sanitized;
};
