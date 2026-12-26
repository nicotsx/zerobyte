import { Context } from "effect";
import { bindApplicationContext, currentApplicationContext } from "~/server/runtime/application-context";

export const withTestService = <I, S, A>(key: Context.Key<I, S>, service: NoInfer<S>, work: () => A) =>
	bindApplicationContext(Context.add(currentApplicationContext(), key, service))(work);
