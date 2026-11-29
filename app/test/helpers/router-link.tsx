import type { ComponentProps } from "react";

type MockLinkProps = Omit<ComponentProps<"a">, "href"> & {
	to: string;
	search?: Record<string, string>;
	hash?: string;
};

/** Renders router links as plain anchors so components can be tested without a router instance. */
export function MockLink({ to, search, hash, children, ...props }: MockLinkProps) {
	const query = search ? `?${new URLSearchParams(search)}` : "";
	const fragment = hash ? `#${hash}` : "";

	return (
		<a href={`${to}${query}${fragment}`} {...props}>
			{children}
		</a>
	);
}
