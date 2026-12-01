export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
	trace: string;
	machine?: string;
	project?: string;
	checkpoint?: string;
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
	readonly ctx: LogContext;
	log(event: string, fields?: LogFields, level?: LogLevel): void;
	child(extra: Partial<LogContext>): Logger;
}

export type LogSink = (line: string, level: LogLevel) => void;

const consoleSink: LogSink = (line, level) => {
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
};

export function createLogger(ctx: LogContext, sink: LogSink = consoleSink): Logger {
	return {
		ctx,
		log(event, fields = {}, level = "info") {
			sink(JSON.stringify({ ts: new Date().toISOString(), level, event, ...ctx, ...fields }), level);
		},
		child(extra) {
			return createLogger({ ...ctx, ...extra }, sink);
		},
	};
}

export function newTraceId(): string {
	const b = crypto.getRandomValues(new Uint8Array(8));
	return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
