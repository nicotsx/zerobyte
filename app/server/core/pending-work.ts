export class PendingWork {
	private readonly pending = new Set<Promise<unknown>>();

	track = <T>(work: Promise<T>) => {
		this.pending.add(work);
		const settled = () => this.pending.delete(work);
		void work.then(settled, settled);
		return work;
	};

	async drain() {
		// A running tick can dispatch more work while the current batch settles.
		while (this.pending.size) await Promise.allSettled(this.pending);
	}
}
