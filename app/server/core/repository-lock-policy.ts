type Lock = { type: "shared" | "exclusive" };

export const canAcquireRepositoryLock = (type: Lock["type"], active: readonly Lock[], ahead: readonly Lock[]) => {
	if (type === "exclusive") return active.length === 0 && ahead.length === 0;
	return !active.some((lock) => lock.type === "exclusive") && !ahead.some((waiter) => waiter.type === "exclusive");
};

export const promotionBatch = <T extends Lock & { id: string }>(
	id: string,
	active: readonly Lock[],
	queue: readonly T[],
): T[] => {
	const index = queue.findIndex((waiter) => waiter.id === id);
	if (index < 0) return [];
	const waiter = queue[index];
	if (!canAcquireRepositoryLock(waiter.type, active, queue.slice(0, index))) return [];
	if (waiter.type === "exclusive") return [waiter];

	const writer = queue.findIndex((entry) => entry.type === "exclusive");
	return queue.slice(0, writer === -1 ? queue.length : writer);
};
