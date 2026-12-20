import { and, eq, gt, inArray, lte, not, or } from "drizzle-orm";
import { logger } from "@zerobyte/core/node";
import { NotFoundError } from "http-errors-enhanced";
import { runEffectPromise } from "../utils/errors";
import { db } from "../db/db";
import {
	repositoryLocksTable,
	repositoryLockWaitersTable,
	type Repository,
	type RepositoryLock,
	type RepositoryLockWaiter,
} from "../db/schema";
import { getProcessSingleton } from "../utils/process-singleton";
import { Cause, Effect, Exit, Schedule, Scope } from "effect";

type RepositoryIdentity = Pick<Repository, "id" | "shortId" | "organizationId">;

type LockedOperation<A> = () => Promise<A> | Effect.Effect<A, unknown>;

export const assertRepositoryExists = ({ id, shortId, organizationId }: RepositoryIdentity) => {
	const existing = db.query.repositoriesTable
		.findFirst({
			where: { id, shortId, organizationId },
			columns: { id: true },
		})
		.sync();

	if (!existing) throw new NotFoundError("Repository not found");
};

type LockType = "shared" | "exclusive";

interface LockRequest {
	repositoryId: string;
	type: LockType;
	operation: string;
}

type AcquiredLock = Pick<RepositoryLock, "id">;
type RepositoryMutexTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type HeartbeatTarget = "lock" | "waiter";
type QueueAttempt = { status: "acquired"; lock: AcquiredLock } | { status: "waiting" } | { status: "missing" };

const LOCK_LEASE_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5_000;
const LOCK_POLL_MS = 250;
const LOCK_POLL_CLEANUP_MS = 5_000;

const writeLocks = <A>(run: Parameters<typeof db.transaction<A>>[0]) =>
	db.transaction<A>(run, { behavior: "immediate" });

class RepositoryMutex {
	private readonly ownerId = Bun.randomUUIDv7();
	private readonly held = new Set<string>();
	private nextPollCleanupAt = 0;

	private generateLockId(): string {
		return `lock_${Bun.randomUUIDv7()}`;
	}

	activeLockCondition(now: number) {
		const lease = gt(repositoryLocksTable.expiresAt, now);
		return or(lease, inArray(repositoryLocksTable.id, [...this.held])) ?? lease;
	}

	private cleanupExpired(tx: RepositoryMutexTransaction, now: number) {
		tx.delete(repositoryLocksTable)
			.where(not(this.activeLockCondition(now)))
			.run();
		tx.delete(repositoryLockWaitersTable).where(lte(repositoryLockWaitersTable.expiresAt, now)).run();
	}

	private cleanupExpiredDuringPolling(tx: RepositoryMutexTransaction, now: number) {
		if (now < this.nextPollCleanupAt) return;

		this.cleanupExpired(tx, now);
		this.nextPollCleanupAt = now + LOCK_POLL_CLEANUP_MS;
	}

	private getActiveLocks(tx: RepositoryMutexTransaction, repositoryId: string, now: number) {
		return tx
			.select()
			.from(repositoryLocksTable)
			.where(and(eq(repositoryLocksTable.repositoryId, repositoryId), this.activeLockCondition(now)))
			.all();
	}

	private getWaiters(tx: RepositoryMutexTransaction, repositoryId: string, now: number) {
		return tx.query.repositoryLockWaitersTable
			.findMany({
				where: { AND: [{ repositoryId: { eq: repositoryId } }, { expiresAt: { gt: now } }] },
				orderBy: { requestedAt: "asc", id: "asc" },
			})
			.sync();
	}

	private getActiveLockById(tx: RepositoryMutexTransaction, lockId: string, now: number) {
		return tx
			.select({ id: repositoryLocksTable.id })
			.from(repositoryLocksTable)
			.where(and(eq(repositoryLocksTable.id, lockId), this.activeLockCondition(now)))
			.get();
	}

	private getWaiterById(tx: RepositoryMutexTransaction, waiterId: string, now: number) {
		return tx.query.repositoryLockWaitersTable
			.findFirst({ where: { AND: [{ id: { eq: waiterId } }, { expiresAt: { gt: now } }] } })
			.sync();
	}

	private canAcquireImmediately(type: LockType, activeLocks: RepositoryLock[], waiters: RepositoryLockWaiter[]) {
		if (type === "shared") {
			return (
				!activeLocks.some((lock) => lock.type === "exclusive") &&
				!waiters.some((waiter) => waiter.type === "exclusive")
			);
		}

		return activeLocks.length === 0 && waiters.length === 0;
	}

	private insertLock(
		tx: RepositoryMutexTransaction,
		request: LockRequest & { id: string; ownerId: string },
		now: number,
	) {
		const lock = {
			id: request.id,
			repositoryId: request.repositoryId,
			type: request.type,
			operation: request.operation,
			ownerId: request.ownerId,
			acquiredAt: now,
			expiresAt: now + LOCK_LEASE_MS,
			heartbeatAt: now,
		};

		tx.insert(repositoryLocksTable).values(lock).run();

		return lock;
	}

	private tryAcquireManyRows(requests: LockRequest[]) {
		const now = Date.now();

		return writeLocks((tx) => {
			this.cleanupExpired(tx, now);

			for (const request of requests) {
				const activeLocks = this.getActiveLocks(tx, request.repositoryId, now);
				const waiters = this.getWaiters(tx, request.repositoryId, now);

				if (!this.canAcquireImmediately(request.type, activeLocks, waiters)) {
					return null;
				}
			}

			return requests.map((request) =>
				this.insertLock(tx, { ...request, id: this.generateLockId(), ownerId: this.ownerId }, now),
			);
		});
	}

	private createWaiter(request: LockRequest, waiterId: string) {
		return Effect.sync(() => {
			const now = Date.now();
			writeLocks((tx) => {
				this.cleanupExpired(tx, now);
				tx.insert(repositoryLockWaitersTable)
					.values({
						id: waiterId,
						repositoryId: request.repositoryId,
						type: request.type,
						operation: request.operation,
						ownerId: this.ownerId,
						requestedAt: now,
						expiresAt: now + LOCK_LEASE_MS,
						heartbeatAt: now,
					})
					.run();
			});
		});
	}

	private deleteWaiter(waiterId: string) {
		return Effect.sync(() =>
			db
				.delete(repositoryLockWaitersTable)
				.where(
					and(
						eq(repositoryLockWaitersTable.id, waiterId),
						eq(repositoryLockWaitersTable.ownerId, this.ownerId),
					),
				)
				.run(),
		);
	}

	private deleteWaiterRow(tx: RepositoryMutexTransaction, waiterId: string): void {
		tx.delete(repositoryLockWaitersTable).where(eq(repositoryLockWaitersTable.id, waiterId)).run();
	}

	private promoteWaiter(tx: RepositoryMutexTransaction, waiter: RepositoryLockWaiter, now: number) {
		this.deleteWaiterRow(tx, waiter.id);
		return this.insertLock(tx, { ...waiter, id: waiter.id }, now);
	}

	private getLeadingSharedWaiters(waiters: RepositoryLockWaiter[]) {
		const leadingSharedWaiters: RepositoryLockWaiter[] = [];
		for (const waiter of waiters) {
			if (waiter.type === "exclusive") break;

			leadingSharedWaiters.push(waiter);
		}

		return leadingSharedWaiters;
	}

	private tryPromoteWaiter(waiterId: string): QueueAttempt {
		const now = Date.now();

		return writeLocks((tx) => {
			this.cleanupExpiredDuringPolling(tx, now);

			const activeLock = this.getActiveLockById(tx, waiterId, now);
			if (activeLock) {
				return { status: "acquired", lock: activeLock };
			}

			const waiter = this.getWaiterById(tx, waiterId, now);
			if (!waiter) {
				return { status: "missing" };
			}

			const activeLocks = this.getActiveLocks(tx, waiter.repositoryId, now);
			const waiters = this.getWaiters(tx, waiter.repositoryId, now);

			if (waiter.type === "exclusive") {
				if (activeLocks.length > 0 || waiters[0]?.id !== waiter.id) {
					return { status: "waiting" };
				}

				return { status: "acquired", lock: this.promoteWaiter(tx, waiter, now) };
			}

			if (activeLocks.some((lock) => lock.type === "exclusive")) {
				return { status: "waiting" };
			}

			const leadingSharedWaiters = this.getLeadingSharedWaiters(waiters);
			if (!leadingSharedWaiters.some((queuedWaiter) => queuedWaiter.id === waiter.id)) {
				return { status: "waiting" };
			}

			let acquiredLock: AcquiredLock | null = null;
			for (const sharedWaiter of leadingSharedWaiters) {
				const lock = this.promoteWaiter(tx, sharedWaiter, now);

				if (sharedWaiter.id === waiter.id) {
					acquiredLock = lock;
				}
			}

			if (!acquiredLock) {
				return { status: "waiting" };
			}

			return { status: "acquired", lock: acquiredLock };
		});
	}

	private waitForQueuedLock(request: LockRequest) {
		const waiterId = this.generateLockId();

		const attempt = Effect.sync(() => this.tryPromoteWaiter(waiterId)).pipe(
			Effect.flatMap((attempt) => {
				if (attempt.status === "acquired") {
					return Effect.succeed(attempt.lock);
				}

				if (attempt.status === "missing") {
					return Effect.gen({ self: this }, function* () {
						yield* this.createWaiter(request, waiterId);

						return yield* Effect.fail("retry");
					});
				}

				return Effect.fail("retry");
			}),
		);

		const cleanupAbandonedWaiter = Effect.gen({ self: this }, function* () {
			yield* this.deleteWaiter(waiterId);
			yield* this.release({ id: waiterId });
		});

		return Effect.scoped(
			Effect.gen({ self: this }, function* () {
				yield* this.heartbeat("waiter", waiterId).pipe(Effect.forkScoped);
				return yield* attempt.pipe(
					Effect.retry(Schedule.spaced(LOCK_POLL_MS)),
					Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : cleanupAbandonedWaiter)),
				);
			}),
		);
	}

	isLocked(repositoryId: string) {
		const now = Date.now();

		return writeLocks((tx) => {
			this.cleanupExpired(tx, now);
			return this.getActiveLocks(tx, repositoryId, now).length > 0;
		});
	}

	private release(lock: AcquiredLock) {
		return Effect.sync(() => {
			this.held.delete(lock.id);
			db.delete(repositoryLocksTable)
				.where(and(eq(repositoryLocksTable.id, lock.id), eq(repositoryLocksTable.ownerId, this.ownerId)))
				.run();
		});
	}

	private heartbeat(target: HeartbeatTarget, id: string) {
		const table = target === "lock" ? repositoryLocksTable : repositoryLockWaitersTable;
		return Effect.try(() => {
			const now = Date.now();
			db.update(table)
				.set({ heartbeatAt: now, expiresAt: now + LOCK_LEASE_MS })
				.where(and(eq(table.id, id), eq(table.ownerId, this.ownerId)))
				.run();
		}).pipe(
			Effect.catch((error) =>
				logger.effect.warn(`[Mutex] Failed to heartbeat ${target} ${id}: ${String(error)}`),
			),
			Effect.repeat(Schedule.spaced(LOCK_HEARTBEAT_MS)),
		);
	}

	private acquireOne(request: LockRequest) {
		return Effect.gen({ self: this }, function* () {
			const locks = this.tryAcquireManyRows([request]);
			if (locks) return locks;
			yield* logger.effect.debug(
				`[Mutex] Waiting for ${request.type} lock on repo ${request.repositoryId}: ${request.operation}`,
			);
			return [yield* this.waitForQueuedLock(request)];
		});
	}

	private acquireManyEffect(requests: LockRequest[]) {
		return Effect.gen({ self: this }, function* () {
			if (requests.length === 0) {
				return [];
			}

			const seenRepositoryIds = new Set<string>();
			for (const request of requests) {
				if (seenRepositoryIds.has(request.repositoryId)) {
					throw new Error(`Duplicate repository lock request: ${request.repositoryId}`);
				}
				seenRepositoryIds.add(request.repositoryId);
			}

			const sortedRequests = [...requests].sort((a, b) => a.repositoryId.localeCompare(b.repositoryId));

			return yield* Effect.sync(() => this.tryAcquireManyRows(sortedRequests)).pipe(
				Effect.flatMap((locks) => {
					if (locks) return Effect.succeed(locks);
					return Effect.fail("retry");
				}),
				Effect.retry(Schedule.spaced(LOCK_POLL_MS)),
			);
		});
	}

	private hold<E>(acquisition: Effect.Effect<AcquiredLock[], E>) {
		return Effect.uninterruptibleMask((restore) =>
			Effect.gen({ self: this }, function* () {
				const locks = yield* restore(acquisition);
				for (const lock of locks) {
					this.held.add(lock.id);
					yield* Effect.addFinalizer(() => this.release(lock));
				}
				for (const lock of locks) {
					yield* this.heartbeat("lock", lock.id).pipe(Effect.interruptible, Effect.forkScoped);
				}
			}),
		);
	}

	acquireExclusiveScoped(repositoryId: string, operation: string) {
		return this.hold(this.acquireOne({ repositoryId, operation, type: "exclusive" }));
	}

	private async acquire<E>(acquisition: Effect.Effect<AcquiredLock[], E>, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const scope = Scope.makeUnsafe();
		const hold = this.hold(acquisition).pipe(Effect.provideService(Scope.Scope, scope));
		const exit = await Effect.runPromiseExit(hold, { signal });
		if (Exit.isFailure(exit)) {
			await Effect.runPromise(Scope.close(scope, exit));
			signal?.throwIfAborted();
			throw Cause.squash(exit.cause);
		}
		return () => Effect.runSync(Scope.close(scope, Exit.void));
	}

	private withLocks<A>(
		acquire: () => Promise<() => void>,
		repositories: RepositoryIdentity[],
		run: LockedOperation<A>,
		signal?: AbortSignal,
	) {
		return runEffectPromise(
			Effect.acquireUseRelease(
				Effect.tryPromise({ try: acquire, catch: (error) => error }),
				() =>
					Effect.suspend(() => {
						signal?.throwIfAborted();
						for (const repository of repositories) assertRepositoryExists(repository);

						const result = run();
						if (Effect.isEffect(result)) return result;
						return Effect.tryPromise({ try: () => result, catch: (error) => error });
					}),
				(release) => Effect.sync(release),
			),
		);
	}

	withShared<A>(repository: RepositoryIdentity, operation: string, run: LockedOperation<A>, signal?: AbortSignal) {
		return this.withLocks(() => this.acquireShared(repository.id, operation, signal), [repository], run, signal);
	}

	withExclusive<A>(repository: RepositoryIdentity, operation: string, run: LockedOperation<A>, signal?: AbortSignal) {
		return this.withLocks(() => this.acquireExclusive(repository.id, operation, signal), [repository], run, signal);
	}

	withMany<A>(
		requests: { repository: RepositoryIdentity; type: LockType; operation: string }[],
		run: LockedOperation<A>,
		signal?: AbortSignal,
	) {
		const locks = requests.map(({ repository, type, operation }) => ({
			repositoryId: repository.id,
			type,
			operation,
		}));
		return this.withLocks(
			() => this.acquireMany(locks, signal),
			requests.map(({ repository }) => repository),
			run,
			signal,
		);
	}

	withSharedStream<A extends { completion: Promise<void> }>(
		repository: RepositoryIdentity,
		operation: string,
		open: () => Promise<A>,
	) {
		const ready = Promise.withResolvers<A>();
		const completion = this.withShared(repository, operation, async () => {
			const stream = await open();
			ready.resolve({ ...stream, completion });
			await stream.completion;
		});
		void completion.catch(ready.reject);

		return ready.promise;
	}

	async acquireShared(repositoryId: string, operation: string, signal?: AbortSignal) {
		return await this.acquire(this.acquireOne({ repositoryId, operation, type: "shared" }), signal);
	}

	async acquireExclusive(repositoryId: string, operation: string, signal?: AbortSignal) {
		return await this.acquire(this.acquireOne({ repositoryId, operation, type: "exclusive" }), signal);
	}

	async acquireMany(requests: LockRequest[], signal?: AbortSignal) {
		return await this.acquire(this.acquireManyEffect(requests), signal);
	}
}

export const repoMutex = getProcessSingleton("__zerobyteRepositoryMutex", () => new RepositoryMutex());
