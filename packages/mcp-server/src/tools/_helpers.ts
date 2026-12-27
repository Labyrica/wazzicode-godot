import type { ToolEnvelope } from "@gvibe/core";

export { bridgeCall, isUnknownMethodError } from "@gvibe/bridge-client";
export { BRIDGE_METHODS, ok, err, timed } from "@gvibe/core";

export function mapData<T, R>(env: ToolEnvelope<T>, project: (data: T) => R): ToolEnvelope<R> {
  return env.ok ? { ...env, data: project(env.data) } : env;
}
