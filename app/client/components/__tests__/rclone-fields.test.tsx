import { useForm } from "react-hook-form";
import { afterEach, expect, test, vi } from "vitest";
import type { RepositoryFormValues } from "~/client/modules/repositories/components/create-repository-form";
import { RcloneRepositoryForm } from "~/client/modules/repositories/components/repository-forms/rclone-repository-form";
import type { FormValues } from "~/client/modules/volumes/components/create-volume-form";
import { RcloneForm } from "~/client/modules/volumes/components/volume-forms/rclone-form";
import { http, HttpResponse, server } from "~/test/msw/server";
import { cleanup, render, screen, userEvent } from "~/test/test-utils";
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
] as const)("the %s form offers a retry after discovery fails and preserves the selected remote", async (_, Fields) => {
	server.use(
		http.get("/api/v1/system/info", () => HttpResponse.json({ capabilities: { rclone: true } })),
		http.get(endpoint, () => HttpResponse.json({ message: "Unavailable" }, { status: 503 })),
	);
	const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
	render(
		<form onSubmit={onSubmit}>
			<Fields />
		</form>,
	);

	expect(await screen.findByText("Unable to load rclone remotes")).toBeTruthy();
	expect(screen.queryByText("No rclone remotes configured")).toBeNull();

	server.use(http.get(endpoint, () => HttpResponse.json([{ name: "archive", type: "s3" }])));
	await userEvent.click(screen.getByRole("button", { name: "Retry" }));

	const remote = await screen.findByRole("combobox", { name: "Remote" });
	expect(remote.textContent).toContain("archive (s3)");
	expect(onSubmit).not.toHaveBeenCalled();
});

test("a successful empty inventory shows configuration help", async () => {
	server.use(http.get(endpoint, () => HttpResponse.json([])));
	render(<RepositoryFields />);

	expect(await screen.findByText("No rclone remotes configured")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});
