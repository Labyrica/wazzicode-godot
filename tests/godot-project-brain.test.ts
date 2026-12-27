import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectGodotProject,
  ensureBrainCurrent,
  generateBrain,
  markBrainDirty,
  parseCSharp,
  parseGDScript,
  parseGodotResourceDependencies,
  queryBrain,
  readKnowledgeBase,
  readKnowledgeOverview,
  scanProject,
  withKnowledgeProjectLock,
} from "@gvibe/project-brain";

describe("Godot project detection and scanning", () => {
  it("reads Godot-native project settings without requiring a running editor", async () => {
    await withGodotProject(async (projectPath) => {
      const detected = await detectGodotProject(projectPath);
      expect(detected).toMatchObject({
        isGodotProject: true,
        configVersion: 5,
        projectName: "Signal & Steel",
        mainScene: "res://scenes/main.tscn",
        renderer: "gl_compatibility",
        viewport: { width: 1280, height: 720 },
        usesDotnet: false,
      });
      expect(detected.features).toEqual(["4.7", "GL Compatibility"]);
      expect(detected.autoloads).toEqual([
        { name: "SaveManager", path: "res://scripts/save_manager.gd", singleton: true },
      ]);
      expect(detected.inputActions).toEqual(["jump"]);
    });
  });

  it("indexes supported res:// assets, separates addons, excludes import state, and reports caps", async () => {
    await withGodotProject(async (projectPath) => {
      await write(projectPath, ".godot/editor/editor_layout.cfg", "ignored");
      await write(projectPath, "addons/example/runtime.gd", "extends Node\n");
      const complete = await scanProject(projectPath);
      expect(complete.scenes).toEqual([
        "res://scenes/enemy.tscn",
        "res://scenes/main.tscn",
      ]);
      expect(complete.gdScripts).toEqual([
        "res://addons/example/runtime.gd",
        "res://scripts/player_controller.gd",
        "res://scripts/save_manager.gd",
      ]);
      expect(complete.addonScripts).toEqual(["res://addons/example/runtime.gd"]);
      expect(complete.csharpScripts).toEqual(["res://scripts/NetPeer.cs"]);
      expect(complete.resources).toEqual(["res://data/player_stats.tres"]);
      expect(complete.shaders).toEqual(["res://shaders/hit_flash.gdshader"]);
      expect(complete.files.some((file) => file.path.includes(".godot"))).toBe(false);
      expect(complete.coverage.complete).toBe(true);

      const bounded = await scanProject(projectPath, { maxFiles: 3 });
      expect(bounded.scripts).toHaveLength(3);
      expect(bounded.coverage).toMatchObject({ scanned: 3, truncated: true, complete: false });
      expect(bounded.coverage.discovered).toBeGreaterThan(3);
    });
  });

  it("leaves out what the editor ignores, but keeps the C# that .NET still builds", async () => {
    await withGodotProject(async (projectPath) => {
      await write(projectPath, "docs/.gdignore", "");
      await write(projectPath, "docs/example.gd", "extends Node\n");
      await write(projectPath, "docs/nested/more.tscn", "[gd_scene format=3]\n");
      await write(projectPath, "docs/core/Rules.cs", "class Rules { }\n");
      await write(projectPath, "demo/project.godot", "config_version=5\n");
      await write(projectPath, "demo/demo.gd", "extends Node\n");
      await write(projectPath, ".tools/build.gd", "extends SceneTree\n");
      const { files } = await scanProject(projectPath);
      expect(files.map((file) => file.path).filter((file) => /docs|demo|tools/.test(file))).toEqual(["res://docs/core/Rules.cs"]);
    });
  });

  it("does not read project.godot through a symlink outside the project", async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "godot-project-link-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "godot-project-link-outside-"));
    try {
      const external = path.join(outside, "external.godot");
      const secret = "External Project Name Must Not Leak";
      await fs.writeFile(external, `config_version=5\n[application]\nconfig/name="${secret}"\n`, "utf8");
      await fs.symlink(external, path.join(projectPath, "project.godot"));

      const detected = await detectGodotProject(projectPath);
      const scanned = await scanProject(projectPath);

      expect(detected.isGodotProject).toBe(false);
      expect(detected).not.toHaveProperty("projectName");
      expect(JSON.stringify(detected)).not.toContain(secret);
      expect(scanned.coverage.errors).toContainEqual(expect.objectContaining({
        path: "project.godot",
        message: expect.stringContaining("resolves outside"),
      }));
      expect(scanned.coverage.complete).toBe(false);
    } finally {
      await fs.rm(projectPath, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe("Godot source parsing", () => {
  it("extracts the GDScript surface agents need to reason about", () => {
    const parsed = parseGDScript("res://player.gd", [
      "@tool",
      "class_name PlayerController",
      "extends CharacterBody2D",
      "signal health_changed(value: int)",
      "@export_range(1.0, 20.0) var speed: float = 8.0",
      "const Enemy = preload(\"res://scenes/enemy.tscn\")",
      "# preload(\"res://commented_out.gd\")",
      "func _physics_process(delta: float) -> void:",
      "    pass",
    ].join("\n"));

    expect(parsed).toMatchObject({
      className: "PlayerController",
      extends: "CharacterBody2D",
      tool: true,
    });
    expect(parsed.signals.map((signal) => signal.name)).toEqual(["health_changed"]);
    expect(parsed.exports).toEqual([
      expect.objectContaining({ name: "speed", type: "float", annotation: "@export_range(1.0, 20.0)" }),
    ]);
    expect(parsed.functions.map((fn) => fn.name)).toEqual(["_physics_process"]);
    expect(parsed.dependencies).toEqual([
      { path: "res://scenes/enemy.tscn", loader: "preload", line: 6 },
    ]);
  });

  it("reads every way the editor accepts to write a declaration", () => {
    const parsed = parseGDScript("res://actors/boss.gd", [
      '"""',
      "class_name NotThis",
      "func not_this():",
      '"""',
      '@tool @icon("res://boss (1).svg") class_name Boss extends "../enemy.gd".Phase # trailing',
      "signal phase_changed(",
      "\tfrom: int, # old",
      "\tto: int,",
      ")",
      '@export_group("Stats")',
      "var internal := 1",
      "@export var speed := 5.0",
      "@export var hp: int: set = set_hp",
      "@export",
      "var drops: Dictionary[String, Array] = {}",
      "func attack(",
      "\t\ttarget: Node,",
      '\t\tlabel: String = ")",',
      ") -> void:",
      "\tpass",
      '@rpc("any_peer") func sync(id: int) -> void: print(id)',
      "@abstract func defend() -> void",
      'var text := "first',
      "func not_this_either():",
      '"',
      "class Inner:",
      "\textends Resource",
      "\tfunc nested() -> int: return 1",
    ].join("\r\n"));

    expect(parsed).toMatchObject({ className: "Boss", classNameLine: 5, extends: "res://enemy.gd", extendsLine: 5, tool: true });
    expect(parsed.signals).toEqual([{ name: "phase_changed", signature: "signal phase_changed(from: int, to: int)", line: 6 }]);
    expect(parsed.exports).toEqual([
      { name: "speed", type: undefined, annotation: "@export", line: 12 },
      { name: "hp", type: "int", annotation: "@export", line: 13 },
      { name: "drops", type: "Dictionary[String, Array]", annotation: "@export", line: 14 },
    ]);
    expect(parsed.functions).toEqual([
      { name: "attack", signature: 'func attack(target: Node, label: String = ")") -> void:', line: 16 },
      { name: "sync", signature: "func sync(id: int) -> void:", line: 21 },
      { name: "defend", signature: "func defend() -> void", line: 22 },
      { name: "nested", signature: "func nested() -> int:", line: 28 },
    ]);
  });

  it("still reads the rest of a script with an unclosed bracket", () => {
    const parsed = parseGDScript("res://draft.gd", "extends Node\nfunc broken() -> void:\n\tprint((1\nfunc after() -> void:\n\tpass\n");
    expect(parsed.functions.map((fn) => fn.name)).toEqual(["broken", "after"]);
  });

  it("resolves paths from the script's folder and records those it only mentions", () => {
    const parsed = parseGDScript("res://ui/menus/title.gd", [
      "extends Control",
      'const Row = preload("../row.tscn")',
      'var theme_file := load("res://ui/theme.tres")',
      'func start() -> void: get_tree().change_scene_to_file("res://levels/city.tscn")',
      'func log_it() -> void: print("see res://not/a/path.gd", "res://levels/")',
    ].join("\n"));
    expect(parsed.dependencies).toEqual([
      { path: "res://ui/row.tscn", loader: "preload", line: 2 },
      { path: "res://ui/theme.tres", loader: "load", line: 3 },
      { path: "res://levels/city.tscn", loader: "path", line: 4 },
    ]);
  });

  it("reports the line of every C# class", () => {
    const parsed = parseCSharp("res://Net.cs", "class First { }\n\nclass Second : First { } class Third { }\n\n\nclass Fourth { }\n");
    expect(parsed.classes.map(({ name, line }) => [name, line])).toEqual([["First", 1], ["Second", 3], ["Third", 3], ["Fourth", 6]]);
  });

  it("distinguishes packed-scene instances from ordinary ext_resource references", () => {
    const dependencies = parseGodotResourceDependencies([
      "[gd_scene load_steps=3 format=3]",
      "[ext_resource type=\"Script\" path=\"res://player.gd\" id=\"1_script\"]",
      "[ext_resource type=\"PackedScene\" path=\"res://enemy.tscn\" id=\"2_enemy\"]",
      "[node name=\"Enemy\" parent=\".\" instance=ExtResource(\"2_enemy\")]",
    ].join("\n"));
    expect(dependencies).toEqual([
      { id: "2_enemy", path: "res://enemy.tscn", type: "PackedScene", instantiated: true, line: 3 },
      { id: "1_script", path: "res://player.gd", type: "Script", instantiated: false, line: 2 },
    ]);
  });
});

describe("Godot project knowledge graph", () => {
  it("writes a provenance-rich Godot graph and answers architecture queries", async () => {
    await withGodotProject(async (projectPath) => {
      await write(projectPath, "addons/combat_tools/plugin.gd", "@tool\nextends EditorPlugin\n");
      const generated = await generateBrain({ projectPath, write: true });
      expect(generated.brain.identity).toMatchObject({ isGodotProject: true, projectName: "Signal & Steel" });
      expect(generated.brain.architecture).toMatchObject({
        gdScriptCount: 3,
        csharpScriptCount: 1,
        signalCount: 1,
        exportCount: 1,
        hasSaveSystem: true,
        hasInputHandling: true,
      });

      for (const file of [
        ".godot-vibe/brain/project.json",
        ".godot-vibe/brain/overview.md",
        ".godot-vibe/brain/agent-context.md",
        ".godot-vibe/brain/manifest.json",
        ".godot-vibe/brain/entities.jsonl",
        ".godot-vibe/brain/relations.jsonl",
        ".godot-vibe/brain/index.md",
        ".godot-vibe/conventions.md",
      ]) await fs.access(path.join(projectPath, file));

      const knowledge = await readKnowledgeBase(projectPath);
      expect(knowledge?.manifest.schemaVersion).toBe(2);
      expect(knowledge?.manifest.project).toMatchObject({ isGodotProject: true, name: "Signal & Steel" });
      expect(new Set(knowledge?.entities.map((entity) => entity.kind))).toEqual(new Set([
        "project",
        "addon",
        "scene",
        "resource",
        "script",
        "class",
        "module",
        "shader",
      ]));
      expect(knowledge?.entities.some((entity) => entity.kind === "class" && entity.name === "PlayerController")).toBe(true);
      expect(knowledge?.entities.some((entity) => entity.kind === "class" && entity.name === "NetPeer")).toBe(true);
      expect(knowledge?.entities.some((entity) => entity.kind === "addon" && entity.name === "combat_tools")).toBe(true);
      expect(knowledge?.relations.some((relation) => relation.kind === "extends"
        && knowledge.entities.find((entity) => entity.id === relation.to)?.name === "CharacterBody2D")).toBe(true);
      expect(knowledge?.relations.some((relation) => relation.kind === "instantiates"
        && knowledge.entities.find((entity) => entity.id === relation.to)?.path === "res://scenes/enemy.tscn")).toBe(true);
      expect(knowledge?.relations.some((relation) => relation.kind === "references"
        && relation.provenance.path === "res://scripts/player_controller.gd")).toBe(true);

      const saving = await queryBrain(projectPath, { query: "what handles saving?", kinds: ["class"] });
      expect(saving.matches[0]?.entity.name).toBe("SaveManager");
      expect(saving.matches[0]?.entity.facts).toContainEqual(expect.objectContaining({
        key: "function",
        value: "func save_game() -> void:",
      }));

      const derived = await queryBrain(projectPath, {
        query: "classes extending CharacterBody2D",
        kinds: ["class"],
      });
      expect(derived.matches.map((match) => match.entity.name)).toContain("PlayerController");

      const dependencies = await queryBrain(projectPath, { query: "Main dependencies" });
      expect(dependencies.matches.map((match) => match.entity.path)).toEqual(expect.arrayContaining([
        "res://scripts/player_controller.gd",
        "res://scenes/enemy.tscn",
      ]));
    });
  });

  it("uses source fingerprints to avoid needless work and refresh changed scripts", async () => {
    await withGodotProject(async (projectPath) => {
      await generateBrain({ projectPath, write: true });
      const current = await ensureBrainCurrent(projectPath);
      expect(current).toMatchObject({ refreshed: false, reason: "current", written: [] });

      await write(projectPath, "scripts/save_manager.gd", [
        "class_name SaveCoordinator",
        "extends Node",
        "func persist_game() -> void:",
        "    FileAccess.open(\"user://save.dat\", FileAccess.WRITE)",
      ].join("\n"));
      const changed = await ensureBrainCurrent(projectPath);
      expect(changed).toMatchObject({ refreshed: true, reason: "changed" });
      expect(changed.knowledgeBase.entities.some((entity) => entity.name === "SaveCoordinator")).toBe(true);
      expect(changed.knowledgeBase.entities.some((entity) => entity.name === "SaveManager")).toBe(false);
    });
  });

  it("connects scripts to the classes, autoloads and paths they use", async () => {
    await withGodotProject(async (projectPath) => {
      await write(projectPath, "scripts/shop.gd", [
        "class_name Shop extends Node",
        'var customer: PlayerController # talks to SaveManager',
        "class Local: pass",
        "enum State { NetPeer }",
        "func close() -> void:",
        "\tLocal.new()",
        '\tprint("Shopkeeper", $Shopkeeper, State.NetPeer)',
        '\tget_tree().change_scene_to_file("res://scenes/main.tscn")',
      ].join("\n"));
      await write(projectPath, "scripts/local.gd", "class_name Local extends Node\n");
      await write(projectPath, "scripts/shopkeeper.gd", "class_name Shopkeeper extends Node\nfunc _ready() -> void: SaveManager.save_game()\n");
      await generateBrain({ projectPath, write: true });

      const users = async (query: string) => {
        const result = await queryBrain(projectPath, { query });
        expect(result.matchedBy).toBe("relations");
        return result.matches.map(({ entity }) => entity.name);
      };
      expect(await users("PlayerController dependents")).toEqual(["Shop", "main"]);
      expect(await users("What uses SaveManager?")).toEqual(["Shopkeeper", "Signal & Steel"]);
      expect(await users("who loads scenes/main.tscn")).toEqual(["Shop"]);
      expect(await users("Local dependents")).toEqual([]);
      expect(await users("Shopkeeper dependents")).toEqual([]);
      expect(new Set(await users("Shop dependencies"))).toEqual(new Set(["Node", "PlayerController", "main"]));
    });
  });

  it("follows uid:// references once the editor has saved the project's ids", async () => {
    await withGodotProject(async (projectPath) => {
      const settings = path.join(projectPath, "project.godot");
      await fs.writeFile(settings, (await fs.readFile(settings, "utf8"))
        .replace("res://scenes/main.tscn", "uid://c4y0q2lm8xk3a")
        .replace("*res://scripts/save_manager.gd", "*uid://d0anpkktpnvcx"), "utf8");
      await write(projectPath, "scripts/loader.gd", 'class_name Loader extends Node\nconst Main = preload("uid://c4y0q2lm8xk3a")\n');
      await generateBrain({ projectPath, write: true });
      expect((await detectGodotProject(projectPath)).mainScene).toBe("uid://c4y0q2lm8xk3a");
      expect(await ensureBrainCurrent(projectPath)).toMatchObject({ reason: "current" });

      // Ids and texts as Godot 4.7.1 pairs them.
      await delay(20);
      await write(projectPath, ".godot/uid_cache.bin", uidCache([
        [6859410832221758952n, "res://scenes/main.tscn"],
        [8914799791410049255n, "res://scripts/save_manager.gd"],
      ]));
      expect(await detectGodotProject(projectPath)).toMatchObject({
        mainScene: "res://scenes/main.tscn",
        autoloads: [{ name: "SaveManager", path: "res://scripts/save_manager.gd", singleton: true }],
      });
      const refreshed = await ensureBrainCurrent(projectPath);
      expect(refreshed.reason).toBe("changed");
      expect(refreshed.knowledgeBase.entities.filter((entity) => entity.path?.startsWith("uid://"))).toEqual([]);
      const { matches } = await queryBrain(projectPath, { query: "main.tscn dependents" });
      expect(matches.map(({ entity }) => entity.name)).toEqual(["Loader"]);
      expect(await ensureBrainCurrent(projectPath)).toMatchObject({ reason: "current" });
    });
  });

  it("clears a dirty mark without rebuilding a map whose sources did not change", async () => {
    await withGodotProject(async (projectPath) => {
      const { knowledgeBase: generated } = await generateBrain({ projectPath, write: true });
      await markBrainDirty(projectPath, "godot_create_node");
      expect((await readKnowledgeBase(projectPath))?.manifest.dirty.value).toBe(true);
      expect(await ensureBrainCurrent(projectPath)).toMatchObject({
        refreshed: false,
        written: [],
        knowledgeBase: { manifest: { generatedAt: generated.manifest.generatedAt, dirty: { value: false, reasons: [] } } },
      });
      expect((await readKnowledgeBase(projectPath))?.manifest.dirty.value).toBe(false);

      await markBrainDirty(projectPath, "godot_create_script");
      await write(projectPath, "scripts/late.gd", "class_name LateArrival\nextends Node\n");
      expect(await ensureBrainCurrent(projectPath)).toMatchObject({ refreshed: true, reason: "changed" });
    });
  });

  it("recovers the map's lock from an owner whose pid now belongs to another process", async () => {
    await withGodotProject(async (projectPath) => {
      await write(projectPath, ".godot-vibe/brain.lock/owner.json", JSON.stringify({
        pid: process.ppid, hostname: os.hostname(), createdAt: 1, token: "a-token-from-a-crashed-process",
      }));
      const run = withKnowledgeProjectLock(projectPath, async () => "ran", { staleMs: 200, timeoutMs: 10_000 });
      await expect(run).resolves.toBe("ran");
    });
  });

  it("shares one check between callers that ask together, and never answers from before an edit", async () => {
    await withGodotProject(async (projectPath) => {
      await generateBrain({ projectPath, write: true });
      const [first, second, third] = await Promise.all([
        ensureBrainCurrent(projectPath), ensureBrainCurrent(projectPath), ensureBrainCurrent(projectPath),
      ]);
      expect(second).toBe(first);
      expect(third).toBe(first);

      const running = ensureBrainCurrent(projectPath);
      await write(projectPath, "scripts/late.gd", "class_name LateArrival\nextends Node\n");
      const { knowledgeBase } = await ensureBrainCurrent(projectPath);
      expect(knowledgeBase.entities.some((entity) => entity.name === "LateArrival")).toBe(true);
      await running;
    });
  });

  it("notices an edit that keeps a file's size and modification time", async () => {
    await withGodotProject(async (projectPath) => {
      const file = path.join(projectPath, "scripts/save_manager.gd");
      const before = await fs.stat(file);
      await delay(2_100); // Only settled files are remembered between scans.
      await generateBrain({ projectPath, write: true });
      expect(await ensureBrainCurrent(projectPath)).toMatchObject({ reason: "current" });

      await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("SaveManager", "LoadManager"), "utf8");
      await fs.utimes(file, before.atime, before.mtime);
      const { reason, knowledgeBase } = await ensureBrainCurrent(projectPath);
      expect(reason).toBe("changed");
      expect(knowledgeBase.entities.some((entity) => entity.name === "LoadManager")).toBe(true);
    });
  });

  it("lists the project's own classes and top folders before anything from an addon", async () => {
    await withGodotProject(async (projectPath) => {
      for (let index = 0; index < 90; index++) {
        await write(projectPath, `addons/vendor/part_${index}/tool.gd`, `class_name Vendor${index}\nextends Node\n`);
      }
      await write(projectPath, "actors/enemies/bosses/boss.gd", "class_name Boss\nextends Node\n");
      await generateBrain({ projectPath, write: true });

      const index = await fs.readFile(path.join(projectPath, ".godot-vibe/brain/index.md"), "utf8");
      const classes = index.slice(index.indexOf("## Global classes"), index.indexOf("## Scenes")).split("\n").filter((line) => line.startsWith("- `"));
      expect(classes.slice(0, 4)).toEqual([
        "- `res://actors/enemies/bosses/boss.gd`",
        "- `res://scripts/player_controller.gd`",
        "- `res://scripts/save_manager.gd`",
        expect.stringContaining("res://addons/vendor/"),
      ]);
      const { manifest, modules } = await readKnowledgeOverview(projectPath, 6);
      expect(manifest.project.name).toBe("Signal & Steel");
      expect(modules).toEqual(["actors", "data", "scenes", "scripts", "shaders", "enemies"]);
    });
  });

  it("rejects a brain target symlink without writing outside the project", async () => {
    await withGodotProject(async (projectPath) => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), "godot-brain-outside-"));
      try {
        await fs.mkdir(path.join(projectPath, ".godot-vibe"));
        await fs.symlink(outside, path.join(projectPath, ".godot-vibe", "brain"));

        await expect(generateBrain({ projectPath, write: true })).rejects.toThrow("resolves outside");
        expect(await fs.readdir(outside)).toEqual([]);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });

  it("rejects a generated-state parent symlink without writing outside the project", async () => {
    await withGodotProject(async (projectPath) => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), "godot-brain-parent-outside-"));
      try {
        await fs.symlink(outside, path.join(projectPath, ".godot-vibe"));

        await expect(generateBrain({ projectPath, write: true })).rejects.toThrow("resolves outside");
        expect(await fs.readdir(outside)).toEqual([]);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });
});

async function withGodotProject(run: (projectPath: string) => Promise<void>): Promise<void> {
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "godot-project-brain-"));
  try {
    await writeFixture(projectPath);
    await run(projectPath);
  } finally {
    await fs.rm(projectPath, { recursive: true, force: true });
  }
}

async function writeFixture(projectPath: string): Promise<void> {
  await write(projectPath, "project.godot", [
    "; Engine configuration file.",
    "config_version=5",
    "",
    "[application]",
    'config/name="Signal & Steel"',
    'run/main_scene="res://scenes/main.tscn"',
    'config/features=PackedStringArray("4.7", "GL Compatibility")',
    "",
    "[autoload]",
    'SaveManager="*res://scripts/save_manager.gd"',
    "",
    "[display]",
    "window/size/viewport_width=1280",
    "window/size/viewport_height=720",
    "",
    "[input]",
    "jump={",
    '"deadzone": 0.5,',
    '"events": []',
    "}",
    "",
    "[rendering]",
    'renderer/rendering_method="gl_compatibility"',
    "",
  ].join("\n"));
  await write(projectPath, "scripts/player_controller.gd", [
    "class_name PlayerController",
    "extends CharacterBody2D",
    "signal health_changed(value: int)",
    "@export var speed: float = 8.0",
    'const EnemyScene = preload("res://scenes/enemy.tscn")',
    "func _physics_process(delta: float) -> void:",
    '    if Input.is_action_pressed("jump"):',
    "        velocity.y -= speed * delta",
  ].join("\n"));
  await write(projectPath, "scripts/save_manager.gd", [
    "class_name SaveManager",
    "extends Node",
    "func save_game() -> void:",
    '    FileAccess.open("user://save.dat", FileAccess.WRITE)',
  ].join("\n"));
  await write(projectPath, "scripts/NetPeer.cs", "public sealed class NetPeer : Node { }\n");
  await write(projectPath, "scenes/main.tscn", [
    "[gd_scene load_steps=3 format=3]",
    '[ext_resource type="Script" path="res://scripts/player_controller.gd" id="1_script"]',
    '[ext_resource type="PackedScene" path="res://scenes/enemy.tscn" id="2_enemy"]',
    '[node name="Main" type="Node2D"]',
    'script = ExtResource("1_script")',
    '[node name="Enemy" parent="." instance=ExtResource("2_enemy")]',
  ].join("\n"));
  await write(projectPath, "scenes/enemy.tscn", [
    "[gd_scene format=3]",
    '[node name="Enemy" type="CharacterBody2D"]',
  ].join("\n"));
  await write(projectPath, "data/player_stats.tres", [
    "[gd_resource type=\"Resource\" format=3]",
    "[resource]",
    "health = 100",
  ].join("\n"));
  await write(projectPath, "shaders/hit_flash.gdshader", "shader_type canvas_item;\n");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uidCache(entries: Array<[bigint, string]>): Buffer {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(entries.length);
  return Buffer.concat([count, ...entries.flatMap(([id, resourcePath]) => {
    const head = Buffer.alloc(12);
    head.writeBigUInt64LE(id);
    head.writeUInt32LE(Buffer.byteLength(resourcePath), 8);
    return [head, Buffer.from(resourcePath)];
  })]);
}

async function write(projectPath: string, relativePath: string, contents: string | Buffer): Promise<void> {
  const destination = path.join(projectPath, relativePath);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, contents, "utf8");
}
