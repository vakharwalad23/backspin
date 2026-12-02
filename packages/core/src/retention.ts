import type { ManifestSummary } from "./manifest.ts";

export interface RetentionPolicy {
	/** Always keep the newest N. */
	keepLast: number;
	/** Keep the newest checkpoint of each hour for this many hours. */
	hourlyHours: number;
	/** Keep the newest checkpoint of each day for this many days. */
	dailyDays: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { keepLast: 50, hourlyHours: 24, dailyDays: 30 };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Which checkpoints to keep. Pinned ones (shared, branch points, imported,
 * labelled by a user) and `protect` (the head, a pending restore target)
 * are always kept.
 */
export function selectRetained(all: readonly ManifestSummary[], nowMs: number, policy: RetentionPolicy, protect: ReadonlySet<string> = new Set()): Set<string> {
	const keep = new Set<string>();
	const newestFirst = [...all].sort((a, b) => b.createdMs - a.createdMs || (a.id < b.id ? 1 : -1));
	for (const m of newestFirst.slice(0, policy.keepLast)) keep.add(m.id);
	for (const m of all) if (m.pinned || protect.has(m.id)) keep.add(m.id);
	const bucket = (size: number, span: number) => {
		const seen = new Set<number>();
		for (const m of newestFirst) {
			if (nowMs - m.createdMs > span) continue;
			const b = Math.floor(m.createdMs / size);
			if (!seen.has(b)) {
				seen.add(b);
				keep.add(m.id);
			}
		}
	};
	bucket(HOUR, policy.hourlyHours * HOUR);
	bucket(DAY, policy.dailyDays * DAY);
	return keep;
}
