import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

export const Route = createFileRoute("/(dashboard)/settings/machines/connect")({
	validateSearch: z.object({ agentId: z.string().optional() }),
	beforeLoad: ({ search }) => {
		throw redirect({
			to: "/settings/organization/machines/connect",
			search: { agentId: search.agentId },
			replace: true,
		});
	},
});
