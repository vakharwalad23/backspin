/// <reference path="./unkernel-core.d.ts" />
import type { RestorableSnapshot } from "@backspin/core/checkpoint";
import { sparseTemplate, type DiskTemplate } from "@backspin/core/disk";
import unkernelPackage from "unkernel/package.json" with { type: "json" };
import { bundledBoot, readKwsparse, type KernelSnapshot } from "unkernel/core";

// Measured 2026-12-02: 16 KiB rewrites ~2.5x fewer bytes than 64 KiB per checkpoint for ~2.5x the rows (docs/architecture.md).
export const MEMORY_CHUNK = 16384;
export const DISK_CHUNK = 65536;
/** The kernel build this engine ships; a checkpoint from another build cold-boots its disk instead of resuming. */
export const KERNEL_VERSION: string = unkernelPackage.version;
// Several Durable Objects can share one 128 MB isolate; 48 MiB (36 usable) still runs apk and python3.
export const DEFAULT_MEMORY_MIB = 48;

export interface DataTemplate {
	size: number;
	template: DiskTemplate;
}

const templates = new WeakMap<WebAssembly.Module, Promise<DataTemplate>>();

/** The bundled ext4 template the data disk starts from (decoded once per kernel module). */
export function dataDiskTemplate(kernel: WebAssembly.Module): Promise<DataTemplate> {
	let t = templates.get(kernel);
	if (!t) {
		t = (async () => {
			const raw = bundledBoot(kernel).datadisk;
			if (!raw) throw new Error("the kernel bundle has no data disk template");
			const img = await readKwsparse(raw);
			return { size: img.size, template: sparseTemplate(img.map(), img.blockSize, DISK_CHUNK) };
		})();
		templates.set(kernel, t);
	}
	return t;
}

/**
 * A checkpoint as unkernel's restore option. Its host fields are a
 * KernelSnapshot the SDK produced, kept as JSON; memoryBytes and fillMemory
 * replace `memory` through the SDK patch (docs/tech-stack.md, item 6).
 */
export function asKernelRestore(s: RestorableSnapshot): KernelSnapshot {
	return s as unknown as KernelSnapshot;
}
