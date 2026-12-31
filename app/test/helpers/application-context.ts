import { aroundEach } from "vitest";
import { Context } from "effect";
import {
	bindApplicationContext,
	currentApplicationContext,
	withoutApplicationContext,
} from "~/server/runtime/application-context";

export const withTestService = <I, S, A>(key: Context.Key<I, S>, service: NoInfer<S>, work: () => A) =>
	bindApplicationContext(Context.add(currentApplicationContext(), key, service))(work);

// Runtime tests must see the connection context published during startup, even when it changes mid-test.
export const useBareDeployment = () => aroundEach(withoutApplicationContext);
