import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allTools, buildContext, readActionLogResource } from "@gvibe/mcp-server";
import { appendAction, readActions } from "@gvibe/safety";

/** Every byte of a result is context the agent pays for, so results must not grow with the project. */

let project: string;

beforeEach(async () => {
  project = await mkdtemp(path.join(os.tmpdir(), "gvibe-result-size-"));
});

afterEach(async () => {
  await rm(project, { recursive: true, force: true });
});

const context = () => buildContext({ projectPath: project, mock: true });

async function run(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const env = await allTools.find((tool) => tool.name === name)!.run(args as never, context());
  if (!env.ok) throw new Error(env.error.message);
  return env.data;
}

function git(...args: string[]): void {
  execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
}

describe("project-sized data", () => {
  it("lists a bounded number of changed files, tracked ones first", async () => {
    expect((await run("godot_orient")).git).toEqual({ isGitRepo: false });

    git("init", "-q");
    await writeFile(path.join(project, "edited.gd"), "extends Node\n");
    git("add", "edited.gd");
    git("commit", "-qm", "init");
    await writeFile(path.join(project, "edited.gd"), "extends Node2D\n");
    await Promise.all(Array.from({ length: 200 }, (_, i) => writeFile(path.join(project, `texture${i}.png`), "")));

    const { git: status } = await run("godot_orient");
    expect(status).toMatchObject({ isGitRepo: true, clean: false });
    expect(status.changes).toHaveLength(50);
    expect(status.changes[0]).toBe(" M edited.gd");
    expect(status.changes.length + status.changesOmitted).toBeGreaterThanOrEqual(201);
  });

  it("reports a rebuilt project map without sending the map", async () => {
    await writeFile(path.join(project, "project.godot"), 'config_version=5\n[application]\nconfig/name="Sizes"\n');
    await mkdir(path.join(project, "scripts"), { recursive: true });
    for (let i = 0; i < 60; i++) {
      await writeFile(path.join(project, "scripts", `system_${i}.gd`), `class_name System${i}\nextends Node\n`);
    }
    const result = await run("godot_generate_project_brain");
    expect(result.manifest).toMatchObject({ name: "Sizes", coverage: "complete", counts: { firstPartyScripts: 60 } });
    expect(result.written.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(4_000);
  });

  it("clips long arguments in the action log and survives a torn line", async () => {
    const contents = "x".repeat(50_000);
    await appendAction(project, { timestamp: 1, tool: "godot_create_script", args: { path: "scripts/a.gd", contents }, result: "ok" });
    await appendFile(path.join(project, ".godot-vibe", "action_log.jsonl"), '{"timestamp":2,"tool":"godot_cre\n');
    await appendAction(project, { timestamp: 3, tool: "godot_save_scene", result: "ok" });

    expect((await readActions(project)).map((entry) => entry.timestamp)).toEqual([1, 3]);
    const { text } = (await readActionLogResource(context())).contents[0];
    expect(text.length).toBeLessThan(1_000);
    expect(text).toContain("scripts/a.gd");
    expect(text).toContain("(50000 chars)");
  });
});
