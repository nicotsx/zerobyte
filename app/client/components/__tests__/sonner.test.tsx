import { act, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, test, vi } from "vitest";
import { Toaster } from "../ui/sonner";

vi.mock("~/client/components/theme-provider", () => ({
	useTheme: () => ({ theme: "light" }),
}));

describe("Toaster", () => {
	test("renders error toasts with selectable text", async () => {
		render(<Toaster />);

		act(() => {
			toast.error("Copyable error message");
		});

		const message = await screen.findByText("Copyable error message");
		const toastElement = message.closest("[data-sonner-toast]");
		expect(toastElement?.className).toContain("select-text");
	});
});
