import { Result } from "effect";
import { BadRequestError } from "http-errors-enhanced";
import type { PlanningError } from "./planner";

export const requirePlan = <A>(plan: Result.Result<A, PlanningError>) =>
	Result.getOrThrowWith(plan, (error) => new BadRequestError(error.message));
