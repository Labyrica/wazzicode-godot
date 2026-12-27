import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { z, type ZodRawShape } from "zod";
import { BRIDGE_DISCOVERY_REL, PRODUCT_VERSION, PROTOCOL_VERSION, type BridgeResponse, type SelectionInspectResult, type ToolEnvelope } from "@gvibe/core";
import { readBridgeDiscovery, redactBridgeDiscovery } from "@gvibe/bridge-client";
import { resolveProjectPath } from "@gvibe/safety";
import {
  ensureBrainCurrent,
  generateBrain,
  queryKnowledgeBase,
  type Brain,
  type KnowledgeEntityKind,
} from "@gvibe/project-brain";
import type { AnyToolDef, ToolDef } from "../registry.js";
import { executeTool, needsWholeProject } from "../execute.js";
import { projectSelection } from "../editorProjection.js";
import { projectBrainQuery, projectCoverage, projectKnowledgeManifest } from "../knowledgeProjection.js";
import { BRIDGE_METHODS, bridgeCall, err, mapData, ok, timed } from "./_helpers.js";

const EmptyShape = {};
const ADDON_PLUGIN_PATH = "res://addons/godot_vibe_os/plugin.cfg";
const RUNTIME_PROBE_AUTOLOAD_NAME = "FoundryRuntimeProbe";
/** The editor writes the id from runtime_probe.gd.uid when the autoload is added in its own dialog. */
const RUNTIME_PROBE_VALUES: unknown[] = ["*res://addons/godot_vibe_os/runtime_probe.gd", "*uid://bb6hvxwjtmb82"];

export const godotDiagnoseConnection: ToolDef<typeof EmptyShape, unknown> = {
  name: "godot_diagnose_connection",
  description: "Diagnoses the complete MCP-to-Godot path: project/addon presence, plugin and runtime-probe config, authenticated discovery, protocol, health, RPC, and project identity.",
  requires: ["godot_bridge", "filesystem"],
  inputShape: EmptyShape,
  async run(_args, ctx) {
    const addonPath = path.join(ctx.projectPath, "addons", "godot_vibe_os", "plugin.cfg");
    let projectFile: string | null = null;
    try { projectFile = (await resolveProjectPath(ctx.projectPath, "project.godot")).absolute; } catch { /* Unsafe project files are not valid projects. */ }
    const runtimeProbePath = path.join(ctx.projectPath, "addons", "godot_vibe_os", "runtime_probe.gd");
    const [projectExists, addonExists, runtimeProbeExists, enabledText, health, rpc] = await Promise.all([
      projectFile ? exists(projectFile) : false, exists(addonPath), exists(runtimeProbePath), projectFile ? fs.readFile(projectFile, "utf8").catch(() => "") : "",
      (ctx.bridge.health?.() ?? Promise.resolve(null)).catch(() => null),
      ctx.bridge.call(BRIDGE_METHODS.systemHealth).catch((error): BridgeResponse => ({
        id: "diagnose",
        ok: false,
        result: null,
        error: { code: "GODOT_NOT_CONNECTED", message: error instanceof Error ? error.message : String(error) },
        meta: {},
      })),
    ]);
    const rawDiscovery = readBridgeDiscovery(ctx.projectPath);
    const discovery = redactBridgeDiscovery(rawDiscovery);
    const enabled = isEditorPluginEnabled(enabledText, ADDON_PLUGIN_PATH);
    const runtimeProbeConfigured = runtimeProbeExists && isRuntimeProbeEnabled(enabledText);
    const findings: string[] = [];
    if (!projectExists) findings.push("project.godot is missing.");
    if (!addonExists) findings.push("addons/godot_vibe_os/plugin.cfg is missing.");
    if (addonExists && !enabled) findings.push("The addon is installed but is not listed in [editor_plugins].");
    if (addonExists && !runtimeProbeConfigured) findings.push("FoundryRuntimeProbe is missing or is not configured in [autoload].");
    if (!discovery) findings.push(`No ${BRIDGE_DISCOVERY_REL} discovery file exists.`);
    else if (discovery.protocolVersion !== PROTOCOL_VERSION) findings.push(`Bridge protocol ${discovery.protocolVersion} does not match ${PROTOCOL_VERSION}.`);
    if (!health) findings.push("Bridge health check failed.");
    if (health?.projectPath && path.resolve(health.projectPath) !== path.resolve(ctx.projectPath)) findings.push(`Godot serves '${health.projectPath}', not '${ctx.projectPath}'.`);
    if (!rpc.ok) findings.push(`Bridge RPC check failed: ${rpc.error.code} — ${rpc.error.message}`);
    const state = health && rpc.ok ? "connected" : health ? "reloading" : "not_connected";
    const passed = findings.length === 0;
    if (passed) findings.push("Addon installation, runtime probe, authentication, protocol, identity, health, and RPC checks passed.");
    return ok({ state, server: { version: PRODUCT_VERSION, protocolVersion: PROTOCOL_VERSION, projectPath: ctx.projectPath }, project: { valid: projectExists }, godotAddon: { detected: addonExists, enabled, runtimeProbeConfigured, path: addonExists ? addonPath : undefined }, discovery, health, rpc: rpc.ok ? { ok: true } : { ok: false, error: rpc.error }, findings, nextAction: nextConnectionAction(projectExists, addonExists, enabled, runtimeProbeConfigured, state) }, { source: ctx.bridge.source, durationMs: 0 }, passed ? [] : findings);
  },
};

const OrientShape = { task: z.string().min(1).max(1_000).optional() };
export const godotOrient: ToolDef<typeof OrientShape, unknown> = {
  name: "godot_orient",
  description: "One-call session bootstrap: live Godot identity, open scenes, selection, import state, play state, git status, project-map coverage, and the project knowledge relevant to a task.",
  requires: ["godot_bridge", "filesystem", "git", "project_brain"],
  inputShape: OrientShape,
  async run(args, ctx) {
    const section = (label: string, env: ToolEnvelope<unknown>, warnings: string[]) => { if (env.ok) return env.data; warnings.push(`${label}: ${env.error.code}`); return { unavailable: env.error.code }; };
    const warnings: string[] = [];
    const knowledge = (async () => { const { knowledgeBase: base } = await ensureBrainCurrent(ctx.projectPath); const relevant = args.task ? queryKnowledgeBase(base, { query: args.task, limit: 6 }) : undefined; return { ...projectKnowledgeManifest(base.manifest), relevant: relevant && projectBrainQuery(relevant) }; })().catch((error: unknown) => ({ unavailable: error instanceof Error ? error.message : String(error) }));
    const [summary, scenes, selection, filesystem, playing, git, brain] = await Promise.all([
      bridgeCall(ctx.bridge, BRIDGE_METHODS.systemSummary), bridgeCall(ctx.bridge, BRIDGE_METHODS.sceneGetOpenScenes),
      bridgeCall<SelectionInspectResult>(ctx.bridge, BRIDGE_METHODS.selectionInspect, { includeProperties: false }).then((env) => mapData(env, projectSelection)), bridgeCall(ctx.bridge, BRIDGE_METHODS.filesystemStatus),
      bridgeCall(ctx.bridge, BRIDGE_METHODS.playStatus), runGitStatus(ctx.projectPath), knowledge,
    ]);
    if (!summary.ok) warnings.push("Godot bridge is not reachable; open this project in the editor with the addon enabled.");
    if ("unavailable" in brain) warnings.push(`Project map unavailable: ${brain.unavailable}`);
    return ok({ bridgeReachable: summary.ok, summary: section("summary", summary, warnings), openScenes: section("openScenes", scenes, warnings), selection: section("selection", selection, warnings), filesystem: section("filesystem", filesystem, warnings), play: section("play", playing, warnings), git, brain }, { source: ctx.bridge.source, durationMs: 0 }, warnings);
  },
};

const BrainShape = { write: z.boolean().optional(), detailLevel: z.enum(["summary", "normal", "full"]).optional() };
interface GenerateBrainOutput { engine: Brain["engine"]; manifest: ReturnType<typeof projectKnowledgeManifest>; written: string[] }
export const godotGenerateProjectBrain: ToolDef<typeof BrainShape, GenerateBrainOutput> = {
  name: "godot_generate_project_brain",
  description: "Rebuilds the source-backed Godot project map (settings, addons, scenes, resources, GDScript classes/signals/exports/functions, shaders, dependencies) and reports its coverage. Read it with godot_query_project_brain.",
  requires: ["filesystem", "project_brain"],
  inputShape: BrainShape,
  async run(args, ctx) { try { const { result, durationMs } = await timed(() => generateBrain({ projectPath: ctx.projectPath, write: args.write ?? true })); return ok({ engine: result.brain.engine, manifest: projectKnowledgeManifest(result.knowledgeBase.manifest), written: result.written }, { source: "project_brain", durationMs, detailLevel: args.detailLevel, projectPath: ctx.projectPath }); } catch (error) { return err("INTERNAL_ERROR", `Project-map generation failed: ${error instanceof Error ? error.message : String(error)}`, { source: "project_brain" }); } },
};

const ENTITY_KINDS = ["project", "addon", "scene", "resource", "script", "class", "module", "shader"] as const;
const QueryShape = { query: z.string().min(1).max(2_000), kinds: z.array(z.enum(ENTITY_KINDS)).optional(), limit: z.number().int().min(1).max(20).optional() };
export const godotQueryProjectBrain: ToolDef<typeof QueryShape, unknown> = {
  name: "godot_query_project_brain",
  description: "Answers one question about this project's architecture, ownership, classes, signals, scenes, resources, addons, or dependencies from its current source files. For exact lists ask 'X dependents', 'X dependencies', 'classes extending X', or 'scripts in the X folder': matchedBy is then 'relations', while 'text' means closest matches. Open the named file before editing it.",
  requires: ["filesystem", "project_brain"],
  inputShape: QueryShape,
  async run(args, ctx) { try { const { result, durationMs } = await timed(async () => { const { knowledgeBase } = await ensureBrainCurrent(ctx.projectPath); const query = queryKnowledgeBase(knowledgeBase, { query: args.query, kinds: args.kinds as KnowledgeEntityKind[] | undefined, limit: args.limit }); const { coverage } = knowledgeBase.manifest; return { ...projectBrainQuery(query), ...(coverage.complete ? {} : projectCoverage(coverage)) }; }); return ok(result, { source: "project_brain", durationMs, projectPath: ctx.projectPath }); } catch (error) { return err("INTERNAL_ERROR", `Project-map query failed: ${error instanceof Error ? error.message : String(error)}`, { source: "project_brain" }); } },
};

const BatchShape = { operations: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()).optional() })).min(1).max(50), stopOnError: z.boolean().optional() };
export const godotBatch: ToolDef<typeof BatchShape, unknown> = {
  name: "godot_batch",
  description: "Runs an ordered Godot tool plan in one round trip. Every nested write still passes through the same safety gate, snapshot, and action log.",
  requires: ["godot_bridge"],
  // Held across the whole batch, or another agent's write could land between two operations.
  exclusive: (args, ctx) => args.operations.some((op) => {
    const tool = ctx.tools?.find((candidate) => candidate.name === op.tool);
    return tool !== undefined && tool.name !== "godot_batch" && (tool.write === true || needsWholeProject(tool, op.args ?? {}, ctx));
  }),
  inputShape: BatchShape,
  async run(args, ctx) {
    const results: Array<Record<string, unknown>> = []; let allOk = true;
    for (let index = 0; index < args.operations.length; index++) { ctx.signal?.throwIfAborted(); const op = args.operations[index]; if (op.tool === "godot_batch") { allOk = false; results.push({ index, tool: op.tool, ok: false, error: { code: "INVALID_ARGUMENT", message: "godot_batch cannot be nested." } }); if (args.stopOnError ?? true) break; continue; } const tool = (ctx.tools ?? []).find((candidate) => candidate.name === op.tool); if (!tool) { allOk = false; results.push({ index, tool: op.tool, ok: false, error: { code: "INVALID_ARGUMENT", message: `Unknown tool '${op.tool}'.` } }); if (args.stopOnError ?? true) break; continue; } let parsed: Record<string, unknown>; try { parsed = z.object(tool.inputShape as ZodRawShape).parse(op.args ?? {}); } catch (error) { allOk = false; results.push({ index, tool: op.tool, ok: false, error: { code: "INVALID_ARGUMENT", message: error instanceof Error ? error.message : String(error) } }); if (args.stopOnError ?? true) break; continue; } const env = await executeTool(tool as AnyToolDef, parsed, ctx); results.push(env.ok ? { index, tool: op.tool, ok: true, data: env.data } : { index, tool: op.tool, ok: false, error: env.error }); if (!env.ok) { allOk = false; if (args.stopOnError ?? true) break; } }
    return ok({ allOk, ranCount: results.length, total: args.operations.length, results }, { source: ctx.bridge.source, durationMs: 0 }, allOk ? [] : ["One or more batch operations failed."]);
  },
};

function exists(file: string): Promise<boolean> { return fs.access(file).then(() => true, () => false); }
function isEditorPluginEnabled(contents: string, pluginPath: string): boolean {
  const section = /^[ \t]*\[editor_plugins\][ \t]*(?:[;#].*)?\r?$/m.exec(contents);
  if (!section) return false;
  let start = section.index + section[0].length;
  if (contents[start] === "\n") start += 1;
  const next = /^[ \t]*\[[^\]\r\n]+\][ \t]*(?:[;#].*)?\r?$/gm;
  next.lastIndex = start;
  const body = contents.slice(start, next.exec(contents)?.index ?? contents.length);
  const enabled = /^[ \t]*enabled[ \t]*=[ \t]*PackedStringArray[ \t]*\(([^)\r\n]*)\)[ \t]*(?:[;#].*)?\r?$/m.exec(body);
  if (!enabled) return false;
  for (const match of enabled[1].matchAll(/"(?:\\.|[^"\\])*"/g)) {
    try { if (JSON.parse(match[0]) === pluginPath) return true; } catch { /* malformed entries are not enabled plugins */ }
  }
  return false;
}
function isRuntimeProbeEnabled(contents: string): boolean {
  const section = /^[ \t]*\[autoload\][ \t]*(?:[;#].*)?\r?$/m.exec(contents);
  if (!section) return false;
  let start = section.index + section[0].length;
  if (contents[start] === "\n") start += 1;
  const next = /^[ \t]*\[[^\]\r\n]+\][ \t]*(?:[;#].*)?\r?$/gm;
  next.lastIndex = start;
  const body = contents.slice(start, next.exec(contents)?.index ?? contents.length);
  const assignment = new RegExp(`^[ \\t]*${RUNTIME_PROBE_AUTOLOAD_NAME}[ \\t]*=[ \\t]*(.+?)[ \\t]*(?:[;#].*)?\\r?$`, "m").exec(body);
  if (!assignment) return false;
  try { return RUNTIME_PROBE_VALUES.includes(JSON.parse(assignment[1])); } catch { return false; }
}
function nextConnectionAction(project: boolean, addon: boolean, enabled: boolean, runtimeProbeConfigured: boolean, state: string): string { if (!project) return "Point GVIBE_PROJECT at a directory containing project.godot."; if (!addon) return "Run gvibe install-addon, then open the project in Godot."; if (!enabled) return "Enable Godot Vibe OS under Project > Project Settings > Plugins."; if (!runtimeProbeConfigured) return "Re-run gvibe install-addon to configure FoundryRuntimeProbe, then restart Godot."; if (state !== "connected") return "Open this project in Godot and wait for addon discovery."; return "No connection repair is needed."; }
const MAX_LISTED_CHANGES = 50;
function runGitStatus(cwd: string): Promise<unknown> {
  return new Promise((resolve) => execFile(
    "git",
    // Without optional locks: this must not make a commit fail that the app or the user runs meanwhile.
    ["--no-optional-locks", "-C", cwd, "status", "--porcelain=v1", "--branch"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
    (error, stdout) => {
      if (error) {
        resolve({ isGitRepo: false, ...(/not a git repository/i.test(error.message) ? {} : { unavailable: error.message.slice(0, 300) }) });
        return;
      }
      const [branch = "", ...changes] = stdout.split(/\r?\n/).filter(Boolean);
      const omitted = changes.length - MAX_LISTED_CHANGES;
      resolve({ isGitRepo: true, branch: branch.replace(/^## /, ""), clean: changes.length === 0, changes: changes.slice(0, MAX_LISTED_CHANGES), ...(omitted > 0 ? { changesOmitted: omitted } : {}) });
    },
  ));
}
