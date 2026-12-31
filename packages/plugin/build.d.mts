import type { BuildOptions } from 'esbuild';

export declare const OUT_FILE: string;
export declare function buildOptions(overrides?: BuildOptions): BuildOptions;
export declare function buildPlugin(overrides?: BuildOptions): Promise<string>;
