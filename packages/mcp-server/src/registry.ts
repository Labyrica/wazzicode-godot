import { z, ZodRawShape } from "zod";
import { ToolEnvelope, WriteTarget } from "@gvibe/core";
import { BridgeClient } from "@gvibe/bridge-client";
import type { ToolGroupController } from "./groups.js";

export type { WriteTarget };

export interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}
/** Emits notifications/progress for the in-flight call. Absent unless the client asked for it. */
export type ProgressReporter = (update: ProgressUpdate) => void;

export interface ConfirmRequest {
  message: string;
}
/** Asks the project owner to approve one blocked write. Absent unless the client can elicit. */
export type WriteConfirmer = (request: ConfirmRequest) => Promise<boolean>;

export interface ToolContext {
  bridge: BridgeClient;
  projectPath: string;
  configMockMode: boolean;
  /** The full tool registry, so godot_batch can resolve tools by name. */
  tools?: AnyToolDef[];
  /** Live tool-group toggle controller; set by createServer (absent in direct/test contexts). */
  toolGroups?: ToolGroupController;
  /** Compact generated project-map context appended to the MCP server primer. */
  projectKnowledgePrimer?: string;
  /** Per-call progress channel; set by createServer when the client sent a progressToken. */
  progress?: ProgressReporter;
  /** Per-call interactive approval channel; set by createServer for elicitation-capable clients. */
  confirmWrite?: WriteConfirmer;
  /** Aborted when the client cancels the in-flight call; set by createServer. */
  signal?: AbortSignal;
}

export interface ToolDef<TShape extends ZodRawShape = ZodRawShape, TOutput = unknown> {
  name: string;
  description: string;
  inputShape: TShape;
  /** Stable hint of what this tool needs. Used by docs and `gvibe doctor`. */
  requires: Array<"godot_bridge" | "filesystem" | "git" | "project_brain">;
  /** Mutates project state. The server gates these behind safetyMode and logs them. */
  write?: boolean;
  /** What kind of state a write tool touches; drives per-target safety flags. */
  writeTarget?: WriteTarget;
  /** Needs the project to itself for the whole call without being a gated write. */
  exclusive?: boolean | ((args: z.infer<z.ZodObject<TShape>>, ctx: ToolContext) => boolean);
  run: (
    args: z.infer<z.ZodObject<TShape>>,
    ctx: ToolContext
  ) => Promise<ToolEnvelope<TOutput>>;
}

/** What a tool declares it needs to run. Used by docs and `gvibe doctor`. */
export type ToolRequirement = "godot_bridge" | "filesystem" | "git" | "project_brain";

/**
 * Registry-side view of a tool with its generics erased. `ToolDef<Shape, Out>` is NOT
 * assignable to `ToolDef<ZodRawShape, unknown>` under strictFunctionTypes (a required-prop
 * args object rejects the index-signature type in the contravariant `run` slot), which is
 * why the registry used to double-cast every tool. `args: never` is the variance-safe
 * bottom type for "the registry never fabricates args itself": every concrete ToolDef
 * assigns cleanly, and the two execution call sites in execute.ts pass `args as never`
 * after zod-parsing against the tool's own inputShape.
 */
export interface AnyToolDef {
  name: string;
  description: string;
  inputShape: ZodRawShape;
  requires: ToolRequirement[];
  write?: boolean;
  writeTarget?: WriteTarget;
  exclusive?: boolean | ((args: never, ctx: ToolContext) => boolean);
  run: (args: never, ctx: ToolContext) => Promise<ToolEnvelope<unknown>>;
}
