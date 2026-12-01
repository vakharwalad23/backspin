declare module "unkernel/core" {
	export * from "unkernel/web";
	import type { CreateKernelOptions, KernelInstance } from "unkernel/web";
	export interface Platform {
		defaultKernel(): WebAssembly.Module;
		defaultMemoryMiB(): number;
		devices: unknown;
	}
	export const coreDevices: unknown;
	export function createKernelOn(platform: Platform, opts: CreateKernelOptions): Promise<KernelInstance>;
}
declare module "*.wasm" {
	const module: WebAssembly.Module;
	export default module;
}
