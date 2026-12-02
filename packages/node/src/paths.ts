import { join } from "node:path";

/** One SQLite file per machine; names like "p1/m2" or "share/a/b" become safe file names. */
export function machineDb(dataDir: string, name: string): string {
	return join(dataDir, "machines", `${name.replaceAll("/", "~")}.sqlite`);
}

export function machineNameOf(file: string): string {
	return file.replace(/\.sqlite$/, "").replaceAll("~", "/");
}

export function projectDb(dataDir: string, id: string): string {
	return join(dataDir, "projects", `${id}.sqlite`);
}
