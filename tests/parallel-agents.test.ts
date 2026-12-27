import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ok, type BridgeMethod, type BridgeResponse } from "@gvibe/core";
import { allTools, buildContext, toolAnnotations, type BridgeClient } from "@gvibe/mcp-server";
import { GVibeConfigSchema, writeConfig } from "@gvibe/safety";
import { executeTool, needsWholeProject } from "../packages/mcp-server/src/execute.js";
import type { AnyToolDef, ToolContext } from "../packages/mcp-server/src/registry.js";

/**
 * Several agents share one live editor. Everything that changes the project or the editor runs one
 * call at a time, a batch counts as one call, and reading never waits.
 */

const temporaryProjects: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryProjects.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "gvibe-parallel-"));
  temporaryProjects.push(root);
  await mkdir(path.join(root, "scripts"), { recursive: true });
  return root;
}

/** An editor that records when each call starts and ends, so interleaving is visible. */
function recordingBridge(events: string[], replies: Record<string, () => Promise<unknown>> = {}): BridgeClient {
  return {
    source: "godot_bridge",
    async call<T>(method: BridgeMethod): Promise<BridgeResponse<T>> {
      events.push(`${method}:start`);
      const result = replies[method] ? await replies[method]() : await delay(5).then(() => ({}));
      events.push(`${method}:end`);
      return { id: "t", ok: true, result: result as T, error: null, meta: { durationMs: 1 } } as BridgeResponse<T>;
    },
    isConnected: async () => true,
    health: async () => null,
  } as BridgeClient;
}

function tool(name: string): AnyToolDef {
  return allTools.find((candidate) => candidate.name === name)!;
}

function context(projectPath: string, bridge: BridgeClient): ToolContext {
  return buildContext({ projectPath, bridgeOverride: bridge });
}

/** A Godot that takes a moment to import, then reports every script it is asked to load as fine. */
async function fakeGodot(root: string, importMs: number): Promise<string> {
  const file = path.join(root, "fake-godot");
  await writeFile(file, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--import")) {
  fs.writeFileSync(${JSON.stringify(path.join(root, "import-started"))}, String(process.pid));
  setTimeout(() => undefined, ${importMs});
} else {
  const source = fs.readFileSync(args[args.indexOf("--script") + 1], "utf8");
  JSON.parse(/SCRIPTS: Array\\[String\\] = (.*)/.exec(source)[1]).forEach((_, index) => console.error("@@gvibe-check check " + index));
  console.error("@@gvibe-check done");
}
`, "utf8");
  await chmod(file, 0o755);
  return file;
}

const createNode = { tool: "godot_create_node", args: { className: "Node2D", name: "Enemy" } };
const saveScene = { tool: "godot_save_scene", args: { path: "res://main.tscn" } };

describe("one project, several agents", () => {
  it("keeps other writes and scene switches out of a running batch", async () => {
    const events: string[] = [];
    const ctx = context(await project(), recordingBridge(events));
    const [result] = await Promise.all([
      executeTool(tool("godot_batch"), { operations: [createNode, createNode, saveScene] }, ctx),
      executeTool(tool("godot_open_scene"), { path: "res://other.tscn" }, ctx),
      executeTool(tool("godot_delete_node"), { nodePath: "Enemy" }, ctx),
    ]);

    expect(result.ok && (result.data as { allOk: boolean }).allOk).toBe(true);
    expect(events.filter((event) => event.endsWith(":start"))).toEqual([
      "edit.createNode:start", "edit.createNode:start", "scene.save:start",
      "scene.open:start",
      "edit.deleteNode:start",
    ]);
  });

  it("lets reads, and batches made only of reads, through while a write is running", async () => {
    const events: string[] = [];
    let finish = (): void => undefined;
    const ctx = context(await project(), recordingBridge(events, {
      "edit.createNode": () => new Promise((resolve) => { finish = () => resolve({}); }),
    }));
    const slow = executeTool(tool("godot_create_node"), createNode.args, ctx);
    await until(() => events.includes("edit.createNode:start"));
    const read = { tool: "godot_get_play_status" };
    const results = await Promise.all([
      executeTool(tool("godot_get_open_scenes"), {}, ctx),
      executeTool(tool("godot_batch"), { operations: [read, read] }, ctx),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(events).not.toContain("edit.createNode:end");
    finish();
    await slow;
  });

  it("verifies one state of the project while another agent writes, even in read-only mode", async () => {
    if (process.platform === "win32") return;
    const root = await project();
    await writeFile(path.join(root, "scripts", "first.gd"), "extends Node\n", "utf8");
    const godotBinary = await fakeGodot(root, 150);
    const ctx = context(root, recordingBridge([]));

    const verify = executeTool(tool("godot_verify"), { godotBinary }, ctx);
    await until(() => exists(path.join(root, "import-started")));
    const write = executeTool(tool("godot_create_script"), { path: "res://scripts/second.gd", contents: "extends Node\n" }, ctx);
    const [verified, written] = await Promise.all([verify, write]);

    expect(written.ok).toBe(true);
    expect(verified.ok && verified.data).toMatchObject({ verdict: "pass", scripts: { checked: 1, failed: 0 } });

    await writeConfig(root, GVibeConfigSchema.parse({ safetyMode: "read_only" }));
    const readOnly = await executeTool(tool("godot_verify"), { godotBinary }, ctx);
    expect(readOnly.ok && readOnly.data).toMatchObject({ verdict: "pass", scripts: { checked: 2, failed: 0 } });
  });

  it("holds the project for every tool that is not read-only, except the map, which has its own lock", async () => {
    const ctx = context(await project(), recordingBridge([]));
    const unlocked = allTools.filter((candidate) => {
      if (toolAnnotations(candidate).readOnlyHint) {
        expect(candidate.write || needsWholeProject(candidate, {}, ctx), candidate.name).toBeFalsy();
        return false;
      }
      return !candidate.write && !needsWholeProject(candidate, { operations: [saveScene] }, ctx);
    });
    expect(unlocked.map((candidate) => candidate.name)).toEqual(["godot_generate_project_brain"]);
  });
});

describe("cancelled calls", () => {
  it("never reaches Godot with a write that was cancelled while it waited", async () => {
    const events: string[] = [];
    let finish = (): void => undefined;
    const ctx = context(await project(), recordingBridge(events, {
      "scene.save": () => new Promise((resolve) => { finish = () => resolve({}); }),
    }));
    const slow = executeTool(tool("godot_save_scene"), saveScene.args, ctx);
    await until(() => events.includes("scene.save:start"));
    const caller = new AbortController();
    const waiting = executeTool(tool("godot_create_node"), createNode.args, { ...ctx, signal: caller.signal });
    const rejected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    caller.abort();
    finish();
    await slow;
    await rejected;
    expect(events).not.toContain("edit.createNode:start");
  });

  it("stops the import and frees the project when a verification is cancelled", async () => {
    if (process.platform === "win32") return;
    const root = await project();
    const godotBinary = await fakeGodot(root, 60_000);
    const ctx = context(root, recordingBridge([]));
    const caller = new AbortController();
    const verify = executeTool(tool("godot_verify"), { godotBinary }, { ...ctx, signal: caller.signal });
    await until(() => exists(path.join(root, "import-started")));
    caller.abort();
    await verify;
    const next = await executeTool(tool("godot_create_node"), createNode.args, ctx);
    expect(next.ok).toBe(true);
    const pid = Number(await readFile(path.join(root, "import-started"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("stops a batch between two operations", async () => {
    let ran = 0;
    const caller = new AbortController();
    const step: AnyToolDef = {
      name: "godot_test_step",
      description: "test",
      inputShape: {},
      requires: [],
      async run() {
        ran++;
        caller.abort();
        return ok({}, { source: "godot_bridge" });
      },
    };
    const ctx = { ...context(await project(), recordingBridge([])), tools: [step], signal: caller.signal };
    await expect(
      executeTool(tool("godot_batch"), { operations: [{ tool: step.name }, { tool: step.name }] }, ctx)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(ran).toBe(1);
  });
});

function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await delay(5);
  }
}
