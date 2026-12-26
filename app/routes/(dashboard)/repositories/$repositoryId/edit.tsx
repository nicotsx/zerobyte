import { createFileRoute } from "@tanstack/react-router";
import { RouteError } from "~/client/components/route-error";
import { getRepositoryOptions } from "~/client/api-client/@tanstack/react-query.gen";
import { EditRepositoryPage } from "~/client/modules/repositories/routes/edit-repository";

export const Route = createFileRoute("/(dashboard)/repositories/$repositoryId/edit")({
	component: RouteComponent,
	errorComponent: RouteError,
	loader: ({ params, context }) =>
		context.queryClient.fetchQuery({
			...getRepositoryOptions({ path: { shortId: params.repositoryId } }),
			staleTime: 0,
		}),
	staticData: {
		breadcrumb: (match) => [
			{ label: "Repositories", href: "/repositories" },
			{ label: match.loaderData?.name || "Repository", href: `/repositories/${match.params.repositoryId}` },
			{ label: "Edit" },
		],
	},
	head: ({ loaderData }) => ({
		meta: [
			{ title: `Zerobyte - Edit ${loaderData?.name ?? "Repository"}` },
			{
				name: "description",
				content: "Edit repository configuration.",
			},
		],
	}),
});

function RouteComponent() {
	const { repositoryId } = Route.useParams();

	return <EditRepositoryPage repositoryId={repositoryId} />;
}
