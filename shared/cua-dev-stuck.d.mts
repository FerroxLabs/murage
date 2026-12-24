export function devCuaStuckSocket(generation: string): string;
export function notifyDevCuaStuck(generation: string): void;
export function pinDevCuaDriver(socketPath: string): Promise<{ socket: string; pid: number; close: () => Promise<void> }>;
export function devCuaDriverExited(pid: number): boolean;
