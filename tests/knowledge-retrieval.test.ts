import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateBrain,
  queryBrain,
  type BrainQueryResult,
  type KnowledgeEntity,
  type KnowledgeRelation,
} from "@gvibe/project-brain";
import { allTools, buildContext } from "@gvibe/mcp-server";
import { KNOWLEDGE_QUERY_MAX_BYTES, projectBrainQuery } from "../packages/mcp-server/src/knowledgeProjection.js";

let project: string;

const script = (name: string, base: string, body: string[] = []): string =>
  [`class_name ${name} extends ${base}`, ...body, ""].join("\n");
const scene = (root: string, script?: string, instances: string[] = []): string => [
  "[gd_scene format=3]",
  ...(script ? [`[ext_resource type="Script" path="${script}" id="s"]`] : []),
  ...instances.map((file, index) => `[ext_resource type="PackedScene" path="${file}" id="${index}"]`),
  `[node name="${root}" type="Node"]`,
  ...(script ? ['script = ExtResource("s")'] : []),
  ...instances.map((_, index) => `[node name="N${index}" parent="." instance=ExtResource("${index}")]`),
  "",
].join("\n");

const FILES: Record<string, string> = {
  "project.godot": 'config_version=5\n[application]\nconfig/name="Courier"\nrun/main_scene="res://levels/city.tscn"\n[autoload]\nSaves="*res://core/save_manager.gd"\n',
  "core/save_manager.gd": script("SaveManager", "Node", ["signal save_completed(slot: int)", "func save_game(slot: int) -> void: pass", "func load_game(slot: int) -> bool: return true"]),
  "core/settings_store.gd": script("SettingsStore", "RefCounted", ["func read_settings() -> Dictionary: return {}"]),
  "actors/player/player_controller.gd": script("PlayerController", "CharacterBody3D", ["func jump() -> void: pass", "func dash() -> void: pass", "func land() -> void: Saves.save_game(1)", "func fall() -> void: pass"]),
  "actors/player/player.tscn": scene("Player", "res://actors/player/player_controller.gd", ["res://ui/hud.tscn"]),
  "actors/enemies/enemy.gd": script("Enemy", "CharacterBody3D"),
  "actors/enemies/drone.gd": script("Drone", "Enemy"),
  "actors/enemies/boss/elite_drone.gd": script("EliteDrone", "Drone"),
  "items/delivery_package.gd": script("DeliveryPackage", "RigidBody3D", ["func deliver() -> void: pass"]),
  "ui/hud.tscn": scene("Hud"),
  "ui/save_slot_panel.gd": script("SaveSlotPanel", "PanelContainer"),
  "video/cutscene_player.gd": script("CutscenePlayer", "Node"),
  "levels/city.tscn": scene("City", undefined, ["res://actors/player/player.tscn"]),
  "tests/test_save_manager.gd": script("TestSaveManager", "Node", ["func test_save_game() -> void: SaveManager.new()"]),
  "addons/dialogue/dialogue_manager.gd": script("DialogueManager", "Node", ["func save_state() -> void: pass"]),
  ...Object.fromEntries(Array.from({ length: 24 }, (_, index) =>
    [`addons/vendor/input_handle_${index}.gd`, script(`InputHandle${index}`, "Node")])),
};

beforeAll(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), "gvibe-knowledge-retrieval-"));
  for (const [file, contents] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true });
    await fs.writeFile(path.join(project, file), contents, "utf8");
  }
  await generateBrain({ projectPath: project });
});

afterAll(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

async function names(query: string): Promise<string[]> {
  return (await queryBrain(project, { query })).matches.map(({ entity }) => entity.name);
}

async function ask(query: string): Promise<any> {
  const tool = allTools.find((candidate) => candidate.name === "godot_query_project_brain")!;
  const env = await tool.run({ query } as never, buildContext({ mock: true, projectPath: project }));
  if (!env.ok) throw new Error(env.error.message);
  return env.data;
}

describe("project knowledge retrieval", () => {
  it("ranks the project's own owner first for natural questions", async () => {
    for (const [question, owner] of [
      ["What handles saving?", "SaveManager"],
      ["Which script saves the game?", "SaveManager"],
      ["Which class handles deliveries?", "DeliveryPackage"],
      ["What stores and reads settings?", "SettingsStore"],
      ["player movement controller", "PlayerController"],
    ]) {
      expect((await names(question))[0], question).toBe(owner);
    }
    expect((await names("What handles saving?")).some((name) => name.startsWith("InputHandle"))).toBe(false);
    expect((await names("dialogue addon"))[0]).toBe("dialogue");
  });

  it("lists every subclass, direct ones first, however the question is put", async () => {
    for (const question of ["classes extending Enemy", "Which classes derive from Enemy?", "subclasses of Enemy", "what extends Enemy"]) {
      expect(await names(question), question).toEqual(["Drone", "EliteDrone"]);
    }
  });

  it("answers for the named thing only", async () => {
    expect(await names("Player dependents")).toEqual(["city"]);
    expect(await names("PlayerController dependents")).toEqual(["player"]);
    expect(await names("Node dependencies")).toEqual([]);
    expect(await names("scripts in the enemies folder")).toEqual(["elite_drone", "drone", "enemy"]);
  });

  it("falls back to a text search, and says so, when nothing has the name", async () => {
    const result = await queryBrain(project, { query: "Settings dependents" });
    expect(result.matchedBy).toBe("text");
    expect(result.matches[0].entity.name).toBe("SettingsStore");
    expect((await queryBrain(project, { query: "SettingsStore dependents" }))).toMatchObject({ matchedBy: "relations", total: 0, matches: [] });
  });
});

describe("project knowledge as the model sees it", () => {
  it("shows what a class declares and which scene uses it, and repeats nothing", async () => {
    const { matches } = await ask("PlayerController");
    expect(matches[0]).toEqual({
      score: expect.any(Number),
      entity: { kind: "class", name: "PlayerController", path: "res://actors/player/player_controller.gd", extends: "CharacterBody3D" },
      facts: [
        { key: "function", value: "func jump() -> void:", line: 2 },
        { key: "function", value: "func dash() -> void:", line: 3 },
        { key: "function", value: "func land() -> void:", line: 4 },
      ],
      factCount: 4,
      neighbors: [
        { relation: "references", direction: "incoming", line: 2, entity: { kind: "scene", name: "player", path: "res://actors/player/player.tscn" } },
        { relation: "references", direction: "outgoing", line: 4, evidence: "func land() -> void: Saves.save_game(1)", entity: { kind: "class", name: "SaveManager", path: "res://core/save_manager.gd" } },
      ],
    });
  });

  it("shows why each entity answers a relation question", async () => {
    expect(await ask("Saves dependents")).toEqual({
      matchedBy: "relations",
      matches: [
        {
          entity: { kind: "class", name: "PlayerController", path: "res://actors/player/player_controller.gd", extends: "CharacterBody3D" },
          neighbors: expect.arrayContaining([expect.objectContaining({ evidence: "func land() -> void: Saves.save_game(1)" })]),
        },
        expect.objectContaining({ entity: expect.objectContaining({ name: "TestSaveManager" }) }),
        expect.objectContaining({ entity: { kind: "project", name: "Courier", path: "." } }),
      ],
    });
  });

  it("bounds a large answer and says how much is missing", () => {
    const entity = (index: number): KnowledgeEntity => ({
      id: `class:${index}`,
      kind: "class",
      name: `Huge${index}`,
      path: `res://${"deep/".repeat(100)}huge_${index}.gd`,
      scope: "first-party",
      facts: Array.from({ length: 20 }, (_, line) => ({
        key: "function",
        value: `func huge_${line}(${"argument: int, ".repeat(100)})`,
        provenance: { source: "gdscript-text", path: "res://other.gd", line, evidence: "e".repeat(5_000) },
        observedAt: 0,
      })),
    });
    const relation: KnowledgeRelation = {
      id: "r", kind: "references", from: "class:0", to: "class:1", observedAt: 0,
      provenance: { source: "gdscript-text", path: "res://other.gd", line: 1, evidence: "e".repeat(5_000) },
    };
    const result: BrainQueryResult = {
      query: "huge", generatedAt: 0, matchedBy: "relations", total: 80,
      matches: Array.from({ length: 50 }, (_, index) => ({
        entity: entity(index), score: 200, neighborCount: 8,
        neighbors: Array.from({ length: 8 }, () => ({ relation, direction: "outgoing" as const, entity: entity(99) })),
      })),
    };
    const projected = projectBrainQuery(result);
    expect(projected.matches.length).toBeGreaterThan(3);
    expect(projected.omitted).toBe(80 - projected.matches.length);
    expect(projected.matches[0].neighborCount).toBe(8);
    expect(projected.matches[0].neighbors).toHaveLength(3);
    expect(Buffer.byteLength(JSON.stringify(projected), "utf8")).toBeLessThan(2 * KNOWLEDGE_QUERY_MAX_BYTES + 100);
    expect(Buffer.byteLength(JSON.stringify(projectBrainQuery({ ...result, matchedBy: "text" })), "utf8")).toBeLessThan(KNOWLEDGE_QUERY_MAX_BYTES + 100);
  });
});
