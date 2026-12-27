import { describe, expect, it } from "vitest";
import type { BridgeMethod, BridgeResponse, SceneTreeNode } from "@gvibe/core";
import { allTools, buildContext, readSceneTreeResource, type BridgeClient } from "@gvibe/mcp-server";

/** Editor answers are shortened for the agent. What the addon sends is copied from Godot 4.7.1. */

type Params = Record<string, unknown>;

/** An editor that gives the prepared answers and remembers what it was asked. */
function editor(replies: Partial<Record<BridgeMethod, (params: Params) => unknown>>, calls: Params[] = []): BridgeClient {
  return {
    source: "godot_bridge",
    async call<T>(method: BridgeMethod, params: Params = {}): Promise<BridgeResponse<T>> {
      calls.push(params);
      return { id: "t", ok: true, result: replies[method]!(params) as T, error: null, meta: { durationMs: 1 } } as BridgeResponse<T>;
    },
    isConnected: async () => true,
    health: async () => null,
  } as BridgeClient;
}

async function run(name: string, args: Params, bridge: BridgeClient): Promise<any> {
  const env = await allTools.find((tool) => tool.name === name)!.run(args as never, buildContext({ projectPath: "/project", bridgeOverride: bridge }));
  if (!env.ok) throw new Error(env.error.message);
  return JSON.parse(JSON.stringify(env.data));
}

const info = (name: string, type: number, extra: Params = {}) => ({ class_name: "", hint: 0, hint_string: "", name, type, usage: 6, ...extra });
const method = (name: string, args: unknown[], result: unknown, extra: Params = {}) => ({ args, default_args: [], flags: 1, id: 1, name, return: result, ...extra });
const nothing = info("", 0);

const CLASSES: Record<string, { parent: string; properties: unknown[]; methods: unknown[]; signals: unknown[] }> = {
  CharacterBody2D: {
    parent: "CanvasItem",
    properties: [
      info("Floor", 0, { hint_string: "floor_", usage: 64 }),
      info("motion_mode", 2, { hint: 2, hint_string: "Grounded,Floating", usage: 16390 }),
      info("floor_max_angle", 3, { hint: 1, hint_string: "0,180,0.1,radians_as_degrees" }),
      info("velocity", 5, { hint_string: "suffix:px/s", usage: 2 }),
    ],
    methods: [
      method("move_and_slide", [], info("", 1)),
      method("get_floor_angle", [info("up_direction", 5)], info("", 3), { default_args: [{ type: "Vector2", x: 0, y: -1 }], flags: 5 }),
    ],
    signals: [],
  },
  CanvasItem: {
    parent: "Node",
    properties: [info("material", 24, { class_name: "CanvasItemMaterial,ShaderMaterial", hint: 17, hint_string: "CanvasItemMaterial,ShaderMaterial" })],
    methods: [],
    signals: [method("draw", [], nothing)],
  },
  Node: {
    parent: "",
    properties: [info("process_thread_messages", 2, { hint: 6, hint_string: "Process,Physics Process" })],
    methods: [
      method("_process", [info("delta", 3)], nothing, { flags: 8 }),
      method("add_child", [info("node", 24, { class_name: "Node" }), info("force_readable_name", 1), info("internal", 2, { class_name: "Node.InternalMode", usage: 65542 })], nothing, { default_args: [false, 0] }),
      method("get_children", [info("include_internal", 1)], info("", 28, { hint: 31, hint_string: "Node" }), { default_args: [false], flags: 5 }),
      method("rpc", [info("method", 21)], info("", 2, { class_name: "Error", usage: 65542 }), { flags: 17 }),
    ],
    signals: [method("child_entered_tree", [info("node", 24, { class_name: "Node", hint: 17, hint_string: "Node" })], nothing)],
  },
  Samples: {
    parent: "",
    properties: [
      info("fallbacks", 28, { hint: 31, hint_string: "24/17:Font" }),
      info("connections", 28, { hint: 31, hint_string: "27/0:" }),
      info("type_names", 27, { hint: 38, hint_string: "int;String" }),
      info("data", 0, { usage: 131078 }),
      info("custom_data_layers", 0, { usage: 262148 }),
    ],
    methods: [
      method("open", [info("path", 4), info("flags", 2, { class_name: "FileAccess.ModeFlags", usage: 65542 })], info("", 24, { class_name: "FileAccess", hint: 17, hint_string: "FileAccess" }), { flags: 33 }),
      method("get_meta", [info("name", 21), info("default", 0, { usage: 131078 })], info("", 0, { usage: 131078 }), { default_args: [null], flags: 5 }),
      method("defaults", [info("text", 4), info("callback", 25), info("xform", 18), info("rid", 23)], nothing, { default_args: ["a b", "null::null", "[X: (1.0, 0.0, 0.0)]", "RID(0)"] }),
    ],
    signals: [],
  },
};

const reflecting = (calls: Params[] = []) => editor({
  "reflect.query": ({ className, limit }) => {
    const name = String(className);
    const cut = (list: unknown[]) => list.slice(0, Number(limit));
    const { parent, properties, methods, signals } = CLASSES[name];
    return { query: name, count: 1, classes: [{ name, parent, instantiable: true, properties: cut(properties), methods: cut(methods), signals: cut(signals) }] };
  },
}, calls);

describe("godot_reflect", () => {
  it("lists what a class declares as GDScript would declare it, and says that the rest is missing", async () => {
    expect(await run("godot_reflect", { className: "CharacterBody2D" }, reflecting())).toEqual({
      classes: [{
        name: "CharacterBody2D",
        parent: "CanvasItem",
        instantiable: true,
        properties: ["motion_mode: int (enum Grounded,Floating)", "floor_max_angle: float (radians)", "velocity: Vector2"],
        methods: ["move_and_slide() -> bool", "get_floor_angle(up_direction: Vector2 = Vector2(0, -1)) -> float"],
        signals: [],
      }],
      inheritedMembers: "not listed; find one with query",
    });
    const { classes: [node] } = await run("godot_reflect", { className: "Node" }, reflecting());
    expect(node.properties).toEqual(["process_thread_messages: int (flags Process,Physics Process)"]);
    expect(node.methods).toEqual([
      "virtual _process(delta: float) -> void",
      "add_child(node: Node, force_readable_name: bool = false, internal: Node.InternalMode = 0) -> void",
      "get_children(include_internal: bool = false) -> Array[Node]",
      "rpc(method: StringName, ...) -> Error",
    ]);
    expect(node.signals).toEqual(["child_entered_tree(node: Node)"]);
  });

  it("names typed collections, Variants, static methods, and defaults that JSON cannot carry", async () => {
    const { classes: [samples] } = await run("godot_reflect", { className: "Samples" }, reflecting());
    expect(samples.properties).toEqual(["fallbacks: Array[Font]", "connections: Array[Dictionary]", "type_names: Dictionary[int, String]", "data: Variant"]);
    expect(samples.methods).toEqual([
      "static open(path: String, flags: FileAccess.ModeFlags) -> FileAccess",
      "get_meta(name: StringName, default: Variant = null) -> Variant",
      'defaults(text: String = "a b", callback: Callable = Callable(), xform: Transform3D = [X: (1.0, 0.0, 0.0)], rid: RID = RID()) -> void',
    ]);
  });

  it("finds members by name in every parent class and names those that do not exist", async () => {
    const calls: Params[] = [];
    const found = await run("godot_reflect", { className: "CharacterBody2D", query: "move_and_slide(), add_child jump_now", limit: 1 }, reflecting(calls));
    expect(found).toEqual({
      classes: [
        { name: "CharacterBody2D", methods: ["move_and_slide() -> bool"] },
        { name: "Node", methods: ["add_child(node: Node, force_readable_name: bool = false, internal: Node.InternalMode = 0) -> void"] },
      ],
      notFound: ["jump_now"],
    });
    expect(calls.map(({ className }) => className)).toEqual(["CharacterBody2D", "CanvasItem", "Node"]);

    const csharp = await run("godot_reflect", { className: "CharacterBody2D", query: "CharacterBody2D.MoveAndSlide" }, reflecting());
    expect(csharp).toEqual({ classes: [{ name: "CharacterBody2D", methods: ["move_and_slide() -> bool"] }] });
  });

  it("lists every parent class on request, and never cuts a list silently", async () => {
    const all = await run("godot_reflect", { className: "CharacterBody2D", includeInherited: true }, reflecting());
    expect(all.classes.map(({ name }: { name: string }) => name)).toEqual(["CharacterBody2D", "CanvasItem", "Node"]);
    expect(all.classes[1].properties).toEqual(["material: CanvasItemMaterial | ShaderMaterial"]);
    expect(all).not.toHaveProperty("truncated");
    expect(await run("godot_reflect", { className: "Node", limit: 2 }, reflecting())).toMatchObject({ truncated: true });
  });
});

function node(path: string, type: string, children: SceneTreeNode[] = [], extra: Partial<SceneTreeNode> = {}): SceneTreeNode {
  return { name: path.split("/").at(-1)!, type, path, sceneFilePath: "", ownerPath: ".", childCount: children.length, instanceId: 1475572995792, children, ...extra };
}

function level(children: SceneTreeNode[]) {
  const root = node(".", "Node2D", children, { name: "Level", ownerPath: "", sceneFilePath: "res://level.tscn" });
  const count = (item: SceneTreeNode): number => 1 + item.children.reduce((sum, child) => sum + count(child), 0);
  return { scenePath: "res://level.tscn", root, nodeCount: count(root), truncated: false };
}

const treeOf = (tree: unknown, calls: Params[] = []) => editor({ "scene.getTree": () => tree }, calls);

describe("godot_get_scene_tree", () => {
  const enemy = node("Enemy", "CharacterBody2D", [
    node("Enemy/Sprite", "Sprite2D", [], { ownerPath: "Enemy" }),
    node("Enemy/Hand", "Node2D", [
      node("Enemy/Hand/Sword", "Sprite2D"),
      node("Enemy/Hand/Glow", "PointLight2D", [], { ownerPath: "Enemy/Hand" }),
    ], { ownerPath: "Enemy", sceneFilePath: "res://hand.tscn" }),
  ], { sceneFilePath: "res://enemy.tscn" });

  it("lists exact paths, and counts what belongs to an instanced scene instead of listing it", async () => {
    const tree = level([enemy, node("Spark", "Node2D", [], { ownerPath: "" })]);
    expect(await run("godot_get_scene_tree", {}, treeOf(tree))).toEqual({
      scenePath: "res://level.tscn",
      nodeCount: 7,
      listed: 4,
      nodes: [
        ". (Level): Node2D",
        "Enemy: CharacterBody2D = res://enemy.tscn (+2)",
        "Enemy/Hand/Sword: Sprite2D",
        "Spark: Node2D (not saved)",
      ],
    });
  });

  it("shows the inside of an instanced scene that is asked for", async () => {
    const inside = await run("godot_get_scene_tree", { nodePath: "Enemy" }, treeOf({ scenePath: "res://level.tscn", root: enemy, nodeCount: 5, truncated: false }));
    expect(inside.nodes).toEqual([
      "Enemy: CharacterBody2D = res://enemy.tscn",
      "Enemy/Sprite: Sprite2D",
      "Enemy/Hand: Node2D = res://hand.tscn (+1)",
      "Enemy/Hand/Sword: Sprite2D",
    ]);
  });

  it("keeps an overview of a large scene: whole branches, those nearest the root first", async () => {
    const room = (name: string, tiles: number) =>
      node(name, "Node2D", [node(`${name}/Tiles`, "Node2D", Array.from({ length: tiles }, (_, i) => node(`${name}/Tiles/Tile${i}`, "Sprite2D")))]);
    const tree = level([room("Hall", 1_500), room("Attic", 3), node("Player", "CharacterBody2D")]);
    const calls: Params[] = [];
    const overview = await run("godot_get_scene_tree", {}, treeOf(tree, calls));
    expect(overview.nodes).toEqual([
      ". (Level): Node2D", "Hall: Node2D", "Hall/Tiles: Node2D (+1500)", "Attic: Node2D", "Attic/Tiles: Node2D",
      "Attic/Tiles/Tile0: Sprite2D", "Attic/Tiles/Tile1: Sprite2D", "Attic/Tiles/Tile2: Sprite2D", "Player: CharacterBody2D",
    ]);
    expect(overview).toMatchObject({ nodeCount: 1_509, listed: 9 });
    expect(calls[0]).toEqual({ maxNodes: 5_000 });

    const one = await run("godot_get_scene_tree", { nodePath: "Hall/Tiles", maxNodes: 5_000 }, treeOf({ ...tree, root: tree.root.children[0].children[0], nodeCount: 1_501 }));
    expect(one.nodes[0]).toMatch(/^Hall\/Tiles: Node2D \(\+\d+\)$/);
    expect(one.nodes.length).toBeGreaterThan(700);
    expect(JSON.stringify(one).length).toBeLessThan(34_000);
  });

  it("gives the scene tree resource the same form", async () => {
    const { contents } = await readSceneTreeResource(buildContext({ projectPath: "/project", bridgeOverride: treeOf(level([node("Player", "Node2D")])) }));
    expect(JSON.parse(contents[0].text)).toEqual({ scenePath: "res://level.tscn", nodeCount: 2, nodes: [". (Level): Node2D", "Player: Node2D"] });
  });
});

describe("property values", () => {
  const property = (name: string, value: unknown, hint = 0, hintString = "") => ({ name, type: 0, typeName: "", hint, hintString, value });
  const button = node("Start", "Button", [], {
    properties: [
      property("position", { type: "Vector2", x: 1.2999999523162842, y: -4 }),
      property("modulate", { a: 1, b: 0.5, g: 0, r: 1, type: "Color" }),
      property("rotation", 0.785398185253143, 1, "-360,360,0.1,or_less,or_greater,radians_as_degrees"),
      property("region", { type: "Rect2", position: { type: "Vector2", x: 0, y: 0 }, size: { type: "Vector2", x: 32, y: 32 } }),
      property("alignment", 1, 2, "Left,Center,Right"),
      property("icon", null, 17, "Texture2D"),
      property("theme", { instanceId: -9223370559771830000, resourcePath: "res://ui.tres", type: "Theme" }, 17, "Theme"),
      property("score", 123456789.125),
      property("save", { type: "slot", instanceId: 7, nested: [{ type: "Vector3i", x: 1, y: 2, z: 3 }] }),
    ],
  });
  const values = {
    position: [1.3, -4],
    modulate: [1, 0, 0.5, 1],
    rotation: 0.7853982,
    region: { type: "Rect2", position: [0, 0], size: [32, 32] },
    alignment: 1,
    icon: null,
    theme: { resourcePath: "res://ui.tres", type: "Theme" },
    score: 123456789.125,
    save: { type: "slot", nested: [[1, 2, 3]] },
  };

  it("come in the form godot_set_property takes, with the choices named once", async () => {
    const box = node("Box", "HBoxContainer", [], { ownerPath: "Panel", properties: [property("alignment", 0, 2, "Begin,Center,End")] });
    const calls: Params[] = [];
    const selected = await run("godot_inspect_selected", {}, editor({ "selection.inspect": () => ({ nodes: [button, box], count: 2 }) }, calls));
    expect(selected).toEqual({
      nodes: [
        { path: "Start", type: "Button", properties: values },
        { path: "Box", type: "HBoxContainer", owner: "Panel", properties: { alignment: 0 } },
      ],
      hints: { rotation: "radians", alignment: "Left,Center,Right", icon: "Texture2D", "HBoxContainer.alignment": "Begin,Center,End" },
    });
    // The addon's own default of 100 ends before the script of a Button, which has 139 properties.
    expect(calls).toEqual([{ maxProperties: 500 }]);
  });

  it("are read for few nodes at a time", async () => {
    const calls: Params[] = [];
    const tree = await run("godot_get_scene_tree", { includeProperties: true }, treeOf(level([button]), calls));
    expect(tree.nodes[1]).toEqual({ path: "Start", type: "Button", properties: values });
    expect(calls[0]).toEqual({ includeProperties: true, maxNodes: 100 });
  });

  it("are shortened in the results of scene edits too", async () => {
    const vector = (x: number) => ({ type: "Vector2", x, y: 0 });
    const bridge = editor({
      "edit.setProperty": () => ({ nodePath: "Start", property: "position", previous: vector(0), value: vector(8) }),
      "edit.instantiateScene": () => ({ ...enemyNode, sourceScene: "res://enemy.tscn" }),
    });
    const { children: _, ...enemyNode } = node("Enemy", "CharacterBody2D", [], { sceneFilePath: "res://enemy.tscn", childCount: 3 });
    expect(await run("godot_set_property", { nodePath: "Start", property: "position", value: [8, 0] }, bridge))
      .toEqual({ nodePath: "Start", property: "position", previous: [0, 0], value: [8, 0] });
    expect(await run("godot_instantiate_scene", { scenePath: "res://enemy.tscn" }, bridge))
      .toEqual({ path: "Enemy", type: "CharacterBody2D", scene: "res://enemy.tscn", childCount: 3 });
  });
});
