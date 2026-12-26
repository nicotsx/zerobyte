import { useForm } from "react-hook-form";
import { afterEach, expect, test, vi } from "vitest";
import { listRcloneRemotesQueryKey } from "~/client/api-client/@tanstack/react-query.gen";
import type { RepositoryFormValues } from "~/client/modules/repositories/components/create-repository-form";
import { RcloneRepositoryForm } from "~/client/modules/repositories/components/repository-forms/rclone-repository-form";
import type { FormValues } from "~/client/modules/volumes/components/create-volume-form";
import { RcloneForm } from "~/client/modules/volumes/components/volume-forms/rclone-form";
import { http, HttpResponse, server } from "~/test/msw/server";
import { act, cleanup, render, screen, userEvent, waitFor } from "~/test/test-utils";
import { Form } from "../ui/form";

const endpoint = "/api/v1/repositories/rclone-remotes";

function RepositoryFields() {
	const form = useForm<RepositoryFormValues>({ defaultValues: { backend: "rclone", remote: "archive" } });
	return (
		<Form {...form}>
			<RcloneRepositoryForm form={form} />
		</Form>
	);
}

function VolumeFields() {
	const form = useForm<FormValues>({ defaultValues: { backend: "rclone", remote: "archive" } });
	return (
		<Form {...form}>
			<RcloneForm form={form} />
		</Form>
	);
}

afterEach(cleanup);

test.each([
	["repository", RepositoryFields],
	["volume", VolumeFields],
] as const)(
	"the %s form preserves the user's remote selection when retrying discovery without cached data",
	async (_, Fields) => {
		const remotes = [
			{ name: "archive", type: "s3" },
			{ name: "photos", type: "drive" },
		];
		server.use(
			http.get("/api/v1/system/info", () => HttpResponse.json({ capabilities: { rclone: true } })),
			http.get(endpoint, () => HttpResponse.json(remotes)),
		);
		const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
		const { queryClient } = render(
			<form onSubmit={onSubmit}>
				<Fields />
			</form>,
		);

		const remote = () => screen.getByRole("combobox", { name: "Remote" });
		await waitFor(() => expect(remote().textContent).toContain("archive (s3)"));
		await userEvent.click(remote());
		await userEvent.click(screen.getByRole("option", { name: "photos (drive)" }));
		expect(remote().textContent).toContain("photos (drive)");

		server.use(
			http.get(endpoint, () => HttpResponse.json({ message: "Unavailable" }, { status: 503 }), { once: true }),
		);
		await act(() => queryClient.resetQueries({ queryKey: listRcloneRemotesQueryKey() }));

		expect(await screen.findByText("Unable to load rclone remotes")).toBeTruthy();
		expect(screen.queryByText("No rclone remotes configured")).toBeNull();

		await userEvent.click(screen.getByRole("button", { name: "Retry" }));

		await waitFor(() => expect(remote().textContent).toContain("photos (drive)"));
		expect(onSubmit).not.toHaveBeenCalled();
	},
);

test("a successful empty inventory shows configuration help", async () => {
	server.use(http.get(endpoint, () => HttpResponse.json([])));
	render(<RepositoryFields />);

	expect(await screen.findByText("No rclone remotes configured")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});
