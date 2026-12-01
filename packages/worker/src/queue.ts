/** Runs state-changing machine operations one at a time, in arrival order. */
export class OpQueue {
	private tail: Promise<unknown> = Promise.resolve();

	run<T>(fn: () => Promise<T> | T): Promise<T> {
		const p = this.tail.then(fn, fn);
		this.tail = p.catch(() => {});
		return p;
	}
}
