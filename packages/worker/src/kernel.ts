import { sparseTemplate, type DiskTemplate } from "@backspin/core/disk";
import kernelModule from "unkernel/unkernel.wasm";
import unkernelPackage from "unkernel/package.json";
import type { RestorableSnapshot } from "@backspin/core/checkpoint";
import { bundledBoot, coreDevices, createKernelOn, readKwsparse, type CreateKernelOptions, type KernelInstance, type KernelSnapshot } from "unkernel/core";

export type Vm = KernelInstance;

// Measured 2026-12-02: 16 KiB rewrites ~2.5x fewer bytes than 64 KiB per checkpoint for ~2.5x the rows (docs/architecture.md).
export const MEMORY_CHUNK = 16384;
export const DISK_CHUNK = 65536;
/** The kernel build this Worker ships; a checkpoint from another build cold-boots its disk instead of resuming. */
export const KERNEL_VERSION: string = unkernelPackage.version;
// Several objects can share one 128 MB isolate; 48 MiB (36 usable) still runs apk and python3.
export const DEFAULT_MEMORY_MIB = 48;

let template: Promise<{ size: number; template: DiskTemplate }> | null = null;

/** The bundled ext4 template the data disk starts from (decoded once per isolate). */
export function dataDiskTemplate(): Promise<{ size: number; template: DiskTemplate }> {
	template ??= (async () => {
		const raw = bundledBoot(kernelModule).datadisk;
		if (!raw) throw new Error("the kernel bundle has no data disk template");
		const img = await readKwsparse(raw);
		return { size: img.size, template: sparseTemplate(img.map(), img.blockSize, DISK_CHUNK) };
	})();
	return template;
}

/** A kernel on this thread, interpreter only: workerd cannot compile wasm at run time. */
export function startKernel(opts: CreateKernelOptions): Promise<Vm> {
	const platform = { defaultKernel: () => kernelModule, defaultMemoryMiB: () => DEFAULT_MEMORY_MIB, devices: coreDevices };
	return createKernelOn(platform, { jit: false, ...opts });
}

/**
 * A checkpoint as unkernel's restore option. Its host fields are a
 * KernelSnapshot the SDK produced, kept as JSON; memoryBytes and fillMemory
 * replace `memory` through the SDK patch (docs/tech-stack.md, item 6).
 */
export function asKernelRestore(s: RestorableSnapshot): KernelSnapshot {
	return s as unknown as KernelSnapshot;
}
