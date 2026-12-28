import { Context, Layer } from "effect";
import { expect, test } from "vitest";
import { useBareDeployment, withTestService } from "~/test/helpers/application-context";
import { createApplicationHost } from "../application";
import { currentApplicationContext } from "../application-context";

useBareDeployment();

class Label extends Context.Service<Label, string>()("test/Label") {}
class Extra extends Context.Service<Extra, string>()("test/Extra") {}

const label = () => Context.getOrUndefined(currentApplicationContext(), Label);
const extra = () => Context.getOrUndefined(currentApplicationContext(), Extra);

test("application bindings replace the outer context while scoped overrides preserve sibling services", async () => {
	const first = await createApplicationHost(
		Layer.merge(Layer.succeed(Label, "first"), Layer.succeed(Extra, "first only")),
	).acquire();
	const second = await createApplicationHost(Layer.succeed(Label, "second")).acquire();
	try {
		await first.run(async () => {
			await Promise.all([
				second.run(async () => {
					await Promise.resolve();
					expect(label()).toBe("second");
					expect(extra()).toBeUndefined();
				}),
				withTestService(Label, "override", async () => {
					await Promise.resolve();
					expect(label()).toBe("override");
					expect(extra()).toBe("first only");
				}),
			]);
			expect(label()).toBe("first");
		});
		expect(label()).toBeUndefined();
	} finally {
		await Promise.all([first.release(), second.release()]);
	}
});
