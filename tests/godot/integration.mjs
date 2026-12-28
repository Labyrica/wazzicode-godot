import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixture");
const discoveryPath = path.join(fixture, ".godot", "godot-vibe-os", "bridge.json");
const editorLogPath = path.join(fixture, ".godot", "godot-vibe-os-integration.log");
const projectFilePath = path.join(fixture, "project.godot");
const mainScenePath = path.join(fixture, "main.tscn");
const importedMarkerPath = path.join(fixture, "template.tscn.import");
const inheritedScenePath = path.join(fixture, ".godot", "godot-vibe-os", "integration-inherited.tscn");
const captureSymlinkPath = path.join(fixture, ".godot", "godot-vibe-os", "captures", "integration-symlink.png");
const addonSource = path.join(here, "../../godot/addons/godot_vibe_os");
const originalProjectFile = readFileSync(projectFilePath);
const originalMainScene = readFileSync(mainScenePath);
const godot = process.env.GODOT_BIN
  ?? (existsSync("/opt/homebrew/bin/godot") ? "/opt/homebrew/bin/godot" : "godot");
const START_TIMEOUT_MS = 120_000;
// Godot keeps editor settings, caches and user:// data in the home folder. A test run must not touch the user's.
const godotHome = mkdtempSync(path.join(tmpdir(), "godot-vibe-home-"));
const godotEnv = {
  ...process.env,
  HOME: godotHome,
  XDG_CONFIG_HOME: path.join(godotHome, "config"),
  XDG_DATA_HOME: path.join(godotHome, "data"),
  XDG_CACHE_HOME: path.join(godotHome, "cache"),
  APPDATA: path.join(godotHome, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(godotHome, "AppData", "Local"),
};
const BIG_SCENE_NODES = 1 + 50 * 26;
const EDIT_SCENES = {
  "big.tscn": [
    "[gd_scene format=3]",
    '[node name="Big" type="Node2D"]',
    ...Array.from({ length: 50 }, (_, group) => [
      `[node name="Group${group}" type="Node2D" parent="."]`,
      ...Array.from({ length: 25 }, (_, item) => `[node name="Item${item}" type="Sprite2D" parent="Group${group}"]`),
    ]).flat(),
  ].join("\n\n"),
  "enemy.tscn": `[gd_scene format=3]

[node name="Enemy" type="Node2D"]

[node name="Body" type="Sprite2D" parent="."]
`,
  "derived.tscn": `[gd_scene format=3]

[ext_resource type="PackedScene" path="res://enemy.tscn" id="1"]

[node name="Derived" instance=ExtResource("1")]

[node name="Own" type="Node2D" parent="."]
`,
  "wraps_world.tscn": `[gd_scene format=3]

[ext_resource type="PackedScene" path="res://world.tscn" id="1"]

[node name="Wraps" type="Node2D"]

[node name="Inner" parent="." instance=ExtResource("1")]
`,
  "world.tscn": `[gd_scene format=3]

[ext_resource type="PackedScene" path="res://enemy.tscn" id="1"]

[node name="World" type="Node2D"]

[node name="Arm" type="Node2D" parent="."]
position = Vector2(10, 20)
rotation = 0.3
scale = Vector2(2, 3)

[node name="Hand" type="Node2D" parent="Arm"]
position = Vector2(7, 1)
rotation = 0.7

[node name="Finger" type="Node2D" parent="Arm/Hand"]

[node name="Other" type="Node2D" parent="."]
position = Vector2(5, 5)
rotation = 1.1

[node name="Hand" type="Node2D" parent="Other"]

[node name="World" type="Node2D" parent="."]

[node name="Closed" parent="." instance=ExtResource("1")]

[node name="Open" parent="." instance=ExtResource("1")]

[node name="Ui" type="Control" parent="."]
layout_mode = 3
anchors_preset = 0

[node name="Plain" type="Panel" parent="Ui"]
layout_mode = 0
offset_left = 10.0
offset_top = 20.0
offset_right = 110.0
offset_bottom = 60.0
grow_horizontal = 2
rotation = 0.5

[node name="Box" type="VBoxContainer" parent="Ui"]
layout_mode = 0

[editable path="Open"]
`,
};
// Saving in an editor with a window draws a progress dialog, which runs the main loop from inside the save.
const SCENE_THAT_RUNS_THE_BRIDGE_WHILE_SAVING = `@tool
extends Node2D


func _notification(what: int) -> void:
	if what != NOTIFICATION_EDITOR_PRE_SAVE:
		return
	OS.delay_msec(100)
	for plugin in EditorInterface.get_base_control().get_parent().find_children("*", "EditorPlugin", true, false):
		for child in plugin.get_children():
			if child.has_method("uptime_ms"):
				child._process(0.0)
`;
// A game that stops sends nothing more by itself. The events are what the editor must know by then.
const STOPPING_GAMES = {
  error: {
    script: `extends Node2D

var missing: Node


func _ready() -> void:
	print("before the error")
	missing.get_name()
`,
    events: [
      ["info", "message", "before the error\n", "", 0, ""],
      ["error", "script", "Cannot call method 'get_name' on a null value.", "res://error.gd", 8, "_ready"],
    ],
  },
  thread: {
    script: `extends Node2D

var missing: Node


func _ready() -> void:
	print("before the error")
	WorkerThreadPool.add_task(_work)
	OS.delay_msec(500)


func _work() -> void:
	missing.get_name()
`,
    events: [
      ["error", "script", "Cannot call method 'get_name' on a null value.", "res://thread.gd", 13, "_work"],
      ["info", "message", "before the error\n", "", 0, ""],
    ],
  },
  waiting: {
    script: `extends Node2D

var missing: Node


func _ready() -> void:
	WorkerThreadPool.wait_for_task_completion(WorkerThreadPool.add_task(_work))


func _work() -> void:
	missing.get_name()
`,
    events: [["error", "script", "Cannot call method 'get_name' on a null value.", "res://waiting.gd", 11, "_work"]],
  },
  recursion: {
    script: `extends Node2D


func _ready() -> void:
	_again()


func _again() -> void:
	_again()
`,
    events: [["error", "script", "Stack overflow (stack size: 1024). Check for infinite recursion in your script.", "res://recursion.gd", 9, "_again"]],
  },
  breakpoint: {
    script: `extends Node2D


func _ready() -> void:
	breakpoint
`,
    events: [],
  },
  quit: {
    script: `extends Node2D


func _process(_delta: float) -> void:
	print("in the last frame")
	get_tree().quit()


func _exit_tree() -> void:
	print("while closing")
`,
    events: [
      ["info", "message", "in the last frame\n", "", 0, ""],
      ["info", "message", "while closing\n", "", 0, ""],
    ],
  },
};
// Reaches what the protocol does not offer, such as undo, in the addon copy of a scenario.
const TEST_METHODS = `	match method:
		"test.evaluate":
			var script := GDScript.new()
			script.source_code = "extends RefCounted\\n\\n\\nfunc run(router):\\n" + str(params.source).indent("\\t") + "\\n"
			script.reload()
			return _ok(script.new().run(self))
		"test.fail":
			return _ok(params.missing.value)
`;

let editor;
let editorOutput = "";
let discovery;
let portBlocker;
let blockedPort;
let captureOutsideDirectory = "";
let captureSymlinkCreated = false;
let frameEvidence = "no frame evidence";
const capturePaths = [];

try {
  rejectRunningFixtureEditor();
  const bufferTest = spawnSync(godot, ["--headless", "--editor", "--path", fixture, "--script", "res://debug_buffer_test.gd", "--no-header"], {
    encoding: "utf8",
    timeout: START_TIMEOUT_MS,
    env: godotEnv,
  });
  assert.equal(bufferTest.status, 0, `debug buffer accounting failed:\n${bufferTest.stdout ?? ""}${bufferTest.stderr ?? ""}`);
  if (existsSync(discoveryPath)) unlinkSync(discoveryPath);
  if (existsSync(editorLogPath)) unlinkSync(editorLogPath);
  ({ server: portBlocker, port: blockedPort } = await blockPreferredPort());

  editor = spawn(godot, [
    "--headless",
    "--editor",
    "--path", fixture,
    "--no-header",
    "--log-file", editorLogPath,
  ], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...godotEnv, GODOT_VIBE_OS_PORT: String(blockedPort) },
  });
  editor.stdout.on("data", (chunk) => { editorOutput += chunk; });
  editor.stderr.on("data", (chunk) => { editorOutput += chunk; });

  discovery = await waitForDiscovery(editor, START_TIMEOUT_MS);
  assert.equal(discovery.host, "127.0.0.1");
  assert.ok(discovery.port > blockedPort && discovery.port < blockedPort + 32, "bridge must fall back when its preferred port is occupied");
  assert.equal(discovery.projectPath, fixture);
  assert.equal(discovery.protocolVersion, "1.1");
  assert.equal(typeof discovery.token, "string");
  assert.ok(discovery.token.length >= 24);
  if (process.platform !== "win32") {
    assert.equal(statSync(discoveryPath).mode & 0o777, 0o600, "bridge discovery must be readable only by its owner");
  }
  assert.deepEqual(readdirSync(path.dirname(discoveryPath)).filter((name) => name.startsWith(".bridge-")), [], "discovery publication must not leave temporary files");

  const unauthorized = await request("GET", "/health", undefined, "");
  assert.equal(unauthorized.status, 401);

  const health = await request("GET", "/health", undefined, discovery.token);
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  assert.equal(health.body.projectPath, fixture);

  const rpc = async (method, params = {}) => {
    const response = await request("POST", "/rpc", {
      id: `integration-${method}-${Date.now()}`,
      version: "1.1",
      method,
      params,
    }, discovery.token);
    assert.equal(response.status, 200, `${method}: HTTP ${response.status} ${JSON.stringify(response.body)}`);
    assert.equal(response.body.ok, true, `${method}: ${JSON.stringify(response.body.error)}`);
    assert.equal(response.body.meta.projectPath, fixture);
    assert.equal(typeof response.body.meta.godotVersion, "string");
    return response.body.result;
  };

  const rpcError = async (method, params, code) => {
    const response = await request("POST", "/rpc", {
      id: `integration-error-${Date.now()}`,
      version: "1.1",
      method,
      params,
    }, discovery.token);
    assert.equal(response.status, 400);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.error.code, code);
  };

  const systemHealth = await rpc("system.health");
  assert.equal(systemHealth.status, "ok");
  const summary = await rpc("system.summary");
  assert.equal(summary.engine, "godot");
  assert.equal(summary.projectName, "Godot Vibe OS Integration Fixture");
  await waitUntil(async () => !(await rpc("system.health")).filesystemScanning, START_TIMEOUT_MS, "first filesystem scan to finish");

  const opened = await rpc("scene.open", { path: "res://main.tscn" });
  assert.equal(opened.opened, true);
  const openScenes = await rpc("scene.getOpenScenes");
  assert.ok(openScenes.scenes.some((scene) => scene.path === "res://main.tscn" && scene.active));

  const inherited = await rpc("scene.open", { path: "res://template.tscn", inherited: true });
  assert.equal(inherited.opened, true);
  const inheritedTree = await rpc("scene.getTree");
  assert.equal(inheritedTree.scenePath, "");
  assert.ok(findNode(inheritedTree.root, "."));
  await rpcError("play.run", { mode: "current" }, "FEATURE_UNAVAILABLE");
  assert.equal((await rpc("play.status")).playing, false);
  const inheritedSaved = await rpc("scene.save", { path: "res://.godot/godot-vibe-os/integration-inherited.tscn", withPreview: false });
  assert.equal(inheritedSaved.saved, true);
  await rpc("scene.open", { path: "res://main.tscn" });

  let tree = await rpc("scene.getTree", { includeProperties: true });
  assert.equal(tree.scenePath, "res://main.tscn");
  assert.ok(findNode(tree.root, "Anchor"));
  assert.ok(findNode(tree.root, "ExistingTemplate"));

  const selection = await rpc("selection.inspect", { includeProperties: true });
  assert.ok(Array.isArray(selection.nodes));

  const fsStatus = await rpc("filesystem.status");
  assert.equal(typeof fsStatus.indexedFiles, "number");
  const scan = await rpc("filesystem.scan");
  assert.equal(scan.requested, true);
  await waitUntil(async () => !(await rpc("filesystem.status")).scanning, 20_000, "filesystem scan to finish");

  const dependencies = await rpc("resource.getDependencies", { path: "res://main.tscn" });
  assert.ok(dependencies.dependencies.some((dependency) => dependency.path === "res://template.tscn"));
  const reflection = await rpc("reflect.query", { className: "Node2D", limit: 80 });
  assert.equal(reflection.classes[0].name, "Node2D");
  assert.ok(reflection.classes[0].properties.some((property) => property.name === "position"));
  await rpcError("reflect.query", { className: "DefinitelyNotAGodotClass" }, "CLASS_NOT_FOUND");

  const propertyWrite = await rpc("edit.setProperty", {
    nodePath: "Anchor",
    property: "position",
    value: { x: 42, y: 24 },
  });
  assert.deepEqual(propertyWrite.value, { type: "Vector2", x: 42, y: 24 });
  tree = await rpc("scene.getTree", { nodePath: "Anchor", includeProperties: true });
  assert.equal(findProperty(tree.root, "position").type, 5);
  assert.deepEqual(findProperty(tree.root, "position").value, { type: "Vector2", x: 42, y: 24 });

  const created = await rpc("edit.createNode", {
    parentPath: ".",
    className: "Node2D",
    name: "BridgeNode",
    properties: { editor_description: "created by integration" },
  });
  assert.equal(created.path, "BridgeNode");
  const reparented = await rpc("edit.reparentNode", {
    nodePath: "BridgeNode",
    newParentPath: "Anchor",
  });
  assert.equal(reparented.nodePath, "Anchor/BridgeNode");
  const restoredParent = await rpc("edit.reparentNode", {
    nodePath: "Anchor/BridgeNode",
    newParentPath: ".",
  });
  assert.equal(restoredParent.nodePath, "BridgeNode");
  const deleted = await rpc("edit.deleteNode", { nodePath: "BridgeNode" });
  assert.equal(deleted.deleted, true);

  const instantiated = await rpc("edit.instantiateScene", {
    scenePath: "res://template.tscn",
    parentPath: ".",
    name: "InstancedByBridge",
  });
  assert.equal(instantiated.sourceScene, "res://template.tscn");
  tree = await rpc("scene.getTree");
  assert.ok(findNode(tree.root, "InstancedByBridge"));
  await rpc("edit.deleteNode", { nodePath: "InstancedByBridge" });

  await rpc("edit.setProperty", {
    nodePath: "Anchor",
    property: "position",
    value: { x: 10, y: 20 },
  });
  tree = await rpc("scene.getTree", { nodePath: "Anchor", includeProperties: true });
  assert.deepEqual(findProperty(tree.root, "position").value, { type: "Vector2", x: 10, y: 20 });
  const saved = await rpc("scene.save");
  assert.equal(saved.saved, true);
  await rpcError("scene.save", { path: "res://scenes/invalid.nope", withPreview: false }, "SCENE_SAVE_FAILED");
  const resaved = await rpc("scene.save", { path: "res://main.tscn", withPreview: false });
  assert.equal(resaved.saved, true);
  await rpcError("viewport.capture2D", { outputPath: ".godot/../escaped.png" }, "INVALID_ARGUMENT");
  await rpcError("viewport.capture2D", { outputPath: "res://scenes/main.tscn" }, "INVALID_ARGUMENT");
  await rpcError("viewport.capture2D", { outputPath: "user://capture.png" }, "INVALID_ARGUMENT");
  await rpcError("viewport.capture2D", { outputPath: ".godot/godot-vibe-os/captures/nested/capture.png" }, "INVALID_ARGUMENT");
  if (process.platform !== "win32") {
    mkdirSync(path.dirname(captureSymlinkPath), { recursive: true });
    captureOutsideDirectory = mkdtempSync(path.join(tmpdir(), "godot-vibe-capture-"));
    const outsideCapture = path.join(captureOutsideDirectory, "outside.png");
    writeFileSync(outsideCapture, "outside capture target");
    symlinkSync(outsideCapture, captureSymlinkPath, "file");
    captureSymlinkCreated = true;
    await rpcError("viewport.capture2D", {
      outputPath: ".godot/godot-vibe-os/captures/integration-symlink.png",
    }, "INVALID_ARGUMENT");
    unlinkSync(captureSymlinkPath);
    captureSymlinkCreated = false;
    rmSync(captureOutsideDirectory, { recursive: true, force: true });
    captureOutsideDirectory = "";
  }

  for (const [method, outputPath] of [
    ["viewport.capture2D", ".godot/godot-vibe-os/captures/integration-2d.png"],
    ["viewport.capture3D", ".godot/godot-vibe-os/captures/integration-3d.png"],
  ]) {
    const response = await request("POST", "/rpc", {
      id: `integration-${method}`,
      version: "1.1",
      method,
      params: { outputPath, width: 320, height: 180 },
    }, discovery.token);
    if (response.body.ok) {
      const png = Buffer.from(response.body.result.pngBase64, "base64");
      assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.equal(response.body.result.width, 320);
      assert.equal(response.body.result.height, 180);
      assert.ok(existsSync(response.body.result.absolutePath));
      capturePaths.push(response.body.result.absolutePath);
    } else {
      assert.equal(response.body.error.code, "CAPTURE_UNAVAILABLE");
    }
  }

  const startupDebug = await rpc("debug.snapshot", {
    maxEvents: 200,
    maxSamples: 1,
    includeScreenshot: false,
  });
  for (const event of startupDebug.events) {
    assert.doesNotMatch(event.message, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/, "debug event text must remain valid JSON");
  }
  const debugBaseline = await rpc("debug.snapshot", {
    maxEvents: 1,
    maxSamples: 1,
    includeScreenshot: false,
  });
  assert.equal(debugBaseline.runId, "");
  assert.equal(debugBaseline.runtimeConnected, false);
  await rpcError("debug.captureFrames", { frames: 4, intervalMs: 100 }, "PLAY_MODE_REQUIRED");
  const debugRun = await rpc("play.run", { mode: "current" });
  assert.equal(debugRun.started, true);
  let debugSnapshot;
  await waitUntil(async () => {
    debugSnapshot = await rpc("debug.snapshot", {
      sinceEventCursor: debugBaseline.eventCursor,
      sinceSampleCursor: debugBaseline.sampleCursor,
      maxEvents: 100,
      maxSamples: 40,
      includeScreenshot: false,
    });
    return debugSnapshot.runtimeConnected
      && debugSnapshot.samples.length > 0
      && debugSnapshot.events.some((event) => event.message.includes("FOUNDRY_DEBUG_FIXTURE_WARNING"));
  }, 15_000, "runtime debug evidence");
  assert.equal(debugSnapshot.playing, true);
  assert.ok(debugSnapshot.runId.length > 0);
  assert.equal(debugSnapshot.runtime.rootName, "FixtureRoot");
  assert.ok(debugSnapshot.runtime.nodeCount > 0);
  assert.equal(debugSnapshot.missedEvents, 0);
  const captureRequested = await rpc("debug.snapshot", {
    sinceEventCursor: debugBaseline.eventCursor,
    sinceSampleCursor: debugBaseline.sampleCursor,
    requestScreenshot: true,
    includeScreenshot: true,
  });
  assert.ok(captureRequested.screenshotId.length > 0);
  let debugCapture = captureRequested;
  if (debugCapture.capturePending) {
    await waitUntil(async () => {
      debugCapture = await rpc("debug.snapshot", {
        sinceEventCursor: debugBaseline.eventCursor,
        sinceSampleCursor: debugBaseline.sampleCursor,
        includeScreenshot: true,
      });
      return !debugCapture.capturePending;
    }, 10_000, "runtime screenshot result");
  }
  if (debugCapture.screenshot) {
    const png = Buffer.from(debugCapture.screenshot.pngBase64, "base64");
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  } else {
    assert.match(debugCapture.captureError, /display server|viewport|stopped/i);
  }

  const frameRequest = await rpc("debug.captureFrames", {
    frames: 4,
    intervalMs: 100,
    width: 240,
    format: "jpg",
    quality: 60,
    maxFrames: 4,
  });
  assert.deepEqual(frameRequest.requested, { frames: 4, intervalMs: 100, width: 240, format: "jpg", quality: 60 });
  assert.ok(
    ["pending", "complete", "error", "not_running"].includes(frameRequest.state),
    `unexpected frame capture state '${frameRequest.state}'`,
  );
  const collectedFrames = [...frameRequest.frames];
  let frameCapture = frameRequest;
  if (frameRequest.state === "pending") {
    assert.ok(frameRequest.captureId.length > 0, "a started frame sequence must be addressable");
    await waitUntil(async () => {
      frameCapture = await rpc("debug.captureFrames", {
        captureId: frameRequest.captureId,
        sinceIndex: collectedFrames.length > 0 ? collectedFrames[collectedFrames.length - 1].index : 0,
        maxFrames: 4,
      });
      collectedFrames.push(...frameCapture.frames);
      return frameCapture.state !== "pending" && collectedFrames.length >= frameCapture.capturedCount;
    }, 15_000, "runtime frame sequence");
  }
  if (collectedFrames.length > 0) {
    frameEvidence = `${collectedFrames.length} rendered game frames`;
    assert.deepEqual(collectedFrames.map((frame) => frame.index), collectedFrames.map((_, index) => index + 1));
    let previousOffset = -1;
    for (const frame of collectedFrames) {
      assert.match(frame.hash, /^[0-9a-f]{16}$/, "each frame must carry a hash, so that repeats can be left out");
      assert.equal(frame.mimeType, "image/jpeg");
      assert.ok(frame.width > 0 && frame.width <= 240, `frame width ${frame.width} must respect the request`);
      assert.ok(frame.height > 0);
      assert.ok(frame.tMs > previousOffset, "frame offsets must increase across the sequence");
      previousOffset = frame.tMs;
      const bytes = Buffer.from(frame.base64, "base64");
      assert.equal(bytes.length, frame.bytes);
      assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8], "jpg frames must start with a JPEG SOI marker");
    }
  } else {
    // Headless Godot cannot render, so the honest refusal is the verified behaviour here.
    frameEvidence = `honest '${frameCapture.error}' refusal`;
    assert.ok(["error", "not_running"].includes(frameCapture.state), `expected an honest refusal, got '${frameCapture.state}'`);
    assert.match(frameCapture.error, /display server|viewport|stopped|not connected|in progress/i);
  }
  const staleFramePoll = await rpc("debug.captureFrames", { captureId: "no-such-capture" });
  assert.equal(staleFramePoll.state, "error");
  assert.equal(staleFramePoll.frames.length, 0);

  const debugStopped = await rpc("play.stop");
  assert.equal(debugStopped.stopped, true);
  let retainedDebug;
  await waitUntil(async () => {
    retainedDebug = await rpc("debug.snapshot", {
      sinceEventCursor: debugBaseline.eventCursor,
      sinceSampleCursor: debugBaseline.sampleCursor,
      maxEvents: 100,
      maxSamples: 40,
      includeScreenshot: false,
    });
    return retainedDebug.stoppedAtMs !== null;
  }, 10_000, "retained stopped debug evidence");
  assert.equal(retainedDebug.runId, debugSnapshot.runId);
  assert.equal(retainedDebug.playing, false);
  assert.equal(retainedDebug.runtimeConnected, false, "a stopped runtime must not remain connected into the next launch");
  assert.ok(retainedDebug.events.some((event) => event.message.includes("FOUNDRY_DEBUG_FIXTURE_WARNING")));

  await rpc("play.run", { mode: "current" });
  const sequentialSnapshots = [];
  let guardedRun;
  await waitUntil(async () => {
    guardedRun = await rpc("debug.snapshot", { maxEvents: 1, maxSamples: 1 });
    sequentialSnapshots.push(guardedRun);
    return guardedRun.playing && guardedRun.runId && guardedRun.runId !== retainedDebug.runId;
  }, 10_000, "first guarded run identity");
  assert.equal(
    sequentialSnapshots.some((snapshot) => snapshot.runId === retainedDebug.runId && snapshot.runtimeConnected),
    false,
    "retained prior-run evidence must not appear connected while the next debugger session starts",
  );
  await rpc("play.stop", { expectedRunId: guardedRun.runId });
  await rpc("play.run", { mode: "main" });
  let replacementRun;
  await waitUntil(async () => {
    replacementRun = await rpc("debug.snapshot", { maxEvents: 1, maxSamples: 1 });
    return replacementRun.playing && replacementRun.runId && replacementRun.runId !== guardedRun.runId;
  }, 10_000, "replacement run identity");
  await rpcError("play.stop", { expectedRunId: guardedRun.runId }, "RUN_CHANGED");
  assert.equal((await rpc("play.status")).playing, true, "a replaced run must remain active");
  await rpc("play.stop", { expectedRunId: replacementRun.runId });
  await waitUntil(async () => {
    const stoppedRun = await rpc("debug.snapshot", { maxEvents: 1, maxSamples: 1 });
    return !stoppedRun.playing && stoppedRun.runId === replacementRun.runId && stoppedRun.stoppedAtMs !== null;
  }, 10_000, "replacement runtime process stop");

  for (const [params, expectedPath] of [
    [{ mode: "current" }, "res://main.tscn"],
    [{ mode: "main" }, "res://main.tscn"],
    [{ mode: "custom", path: "res://template.tscn" }, "res://template.tscn"],
  ]) {
    const run = await rpc("play.run", params);
    assert.equal(run.started, true);
    assert.equal(run.playing, true);
    assert.equal(run.scenePath, expectedPath);
    assert.equal(run.requestedMode, params.mode);
    const status = await rpc("play.status");
    assert.equal(status.playing, true);
    assert.equal(status.scenePath, expectedPath);
    const stopped = await rpc("play.stop");
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.playing, false);
    await waitUntil(async () => {
      const stoppedRun = await rpc("debug.snapshot", { maxEvents: 1, maxSamples: 1 });
      return !stoppedRun.playing && stoppedRun.stoppedAtMs !== null;
    }, 10_000, `${params.mode} runtime process stop`);
  }
  const alreadyStopped = await rpc("play.stop");
  assert.equal(alreadyStopped.stopped, false);
  assert.equal(alreadyStopped.playing, false);

  unlinkSync(projectFilePath);
  await rpcError("play.run", { mode: "current" }, "FEATURE_UNAVAILABLE");
  assert.equal((await rpc("play.status")).playing, false);
  writeFileSync(projectFilePath, originalProjectFile);

  writeFileSync(importedMarkerPath, "");
  await rpcError("scene.open", { path: "res://template.tscn" }, "FEATURE_UNAVAILABLE");
  const importedInherited = await rpc("scene.open", { path: "res://template.tscn", inherited: true });
  assert.equal(importedInherited.opened, true);
  assert.equal((await rpc("scene.getTree")).scenePath, "");
  unlinkSync(importedMarkerPath);

  await stopEditor();
  removeExitedEditorDiscovery();
  assert.equal(existsSync(discoveryPath), false);
  await testDiscoveryDirectorySymlinkContainment();
  await testDiscoveryFileSymlinkContainment();
  await testOwnershipSafeCleanup();
  await testPrimaryDiscoveryRecovery();
  await testRandomTokenFailure();
  await testRequestsAndEdits();
  await testRuntimeSessions();
  await testGameStops();
  // Opens windows, so it only runs with `pnpm test:godot --window`.
  if (process.argv.includes("--window")) await testCoveredPictures();
  console.log(`Godot addon integration passed: auth, 23 RPC methods, inherited imports, undoable edits, runtime debug evidence, game frame capture (${frameEvidence}), save, capture containment, play, multi-editor discovery lifecycle, parallel and abandoned callers, edits that survive saving, runs with several game instances, and why a game stopped.`);
} catch (error) {
  process.stderr.write(`${error.stack ?? error}\n`);
  if (editorOutput) process.stderr.write(`\nGodot output (tail):\n${editorOutput.slice(-8000)}\n`);
  process.exitCode = 1;
} finally {
  await stopEditor();
  if (!existsSync(projectFilePath) || !readFileSync(projectFilePath).equals(originalProjectFile)) writeFileSync(projectFilePath, originalProjectFile);
  if (!readFileSync(mainScenePath).equals(originalMainScene)) writeFileSync(mainScenePath, originalMainScene);
  if (existsSync(importedMarkerPath)) unlinkSync(importedMarkerPath);
  if (existsSync(inheritedScenePath)) unlinkSync(inheritedScenePath);
  if (captureSymlinkCreated) {
    try {
      unlinkSync(captureSymlinkPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (captureOutsideDirectory) rmSync(captureOutsideDirectory, { recursive: true, force: true });
  for (const capturePath of capturePaths) {
    if (existsSync(capturePath)) unlinkSync(capturePath);
  }
  removeExitedEditorDiscovery();
  if (portBlocker?.listening) portBlocker.close();
  rmSync(godotHome, { recursive: true, force: true });
}


function request(method, requestPath, payload, token, target = discovery) {
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.host,
      port: target.port,
      path: requestPath,
      method,
      timeout: 30_000,
      headers: {
        ...(token ? { "X-Godot-Vibe-Token": token } : {}),
        ...(body ? { "content-type": "application/json", "content-length": body.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch (error) {
          reject(new Error(`Non-JSON bridge response: ${text}`, { cause: error }));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Timed out: ${method} ${requestPath}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}


async function blockPreferredPort() {
  while (true) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    if (port <= 65504) return { server, port };
    await new Promise((resolve) => server.close(resolve));
  }
}


async function waitForDiscovery(child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Godot exited before discovery (code ${child.exitCode}).`);
    if (existsSync(discoveryPath)) {
      try {
        const value = JSON.parse(readFileSync(discoveryPath, "utf8"));
        if (value.port > 0 && value.token) return value;
      } catch {
        // The addon writes a tiny file; retry if observed between open and flush.
      }
    }
    await delay(50);
  }
  throw new Error("Timed out waiting for bridge discovery.");
}


async function waitUntil(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}


function findNode(node, targetPath) {
  if (node.path === targetPath) return node;
  for (const child of node.children ?? []) {
    const match = findNode(child, targetPath);
    if (match) return match;
  }
  return undefined;
}


function findProperty(node, name) {
  const property = node.properties?.find((item) => item.name === name);
  assert.ok(property, `Missing property '${name}' on ${node.path}`);
  return property;
}


function rejectRunningFixtureEditor() {
  if (!existsSync(discoveryPath)) return;
  try {
    const stale = JSON.parse(readFileSync(discoveryPath, "utf8"));
    if (typeof stale.pid === "number" && stale.pid > 0) {
      process.kill(stale.pid, 0);
      throw new Error(`Fixture editor PID ${stale.pid} is already running.`);
    }
  } catch (error) {
    if (error.code !== "ESRCH" && !error.message?.includes("Unexpected")) throw error;
  }
}


function removeExitedEditorDiscovery() {
  if (!editor || !existsSync(discoveryPath)) return;
  const stale = JSON.parse(readFileSync(discoveryPath, "utf8"));
  assert.equal(stale.pid, editor.pid, "refusing to remove discovery owned by another process");
  assert.throws(() => process.kill(stale.pid, 0), (error) => error.code === "ESRCH");
  unlinkSync(discoveryPath);
}


async function stopEditor() {
  if (!editor || editor.exitCode !== null || editor.signalCode !== null) return;
  // A game outlives the editor that started it.
  if (discovery) await bridgeClient(discovery).call("play.stop").catch(() => {});
  editor.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((resolve) => editor.once("exit", () => resolve(true))),
    delay(10_000).then(() => false),
  ]);
  if (exited) {
    return;
  }
  editor.kill("SIGKILL");
  await new Promise((resolve) => editor.once("exit", resolve));
}


async function testDiscoveryDirectorySymlinkContainment() {
  if (process.platform === "win32") return;
  const scenario = createProjectScenario("directory-link");
  const outside = mkdtempSync(path.join(tmpdir(), "godot-vibe-discovery-outside-"));
  const godotDirectory = path.join(scenario.project, ".godot");
  rmSync(godotDirectory, { recursive: true, force: true });
  symlinkSync(outside, godotDirectory, "dir");
  let run;
  try {
    run = spawnScenarioEditor(scenario.project);
    await waitForOutput(run, "Bridge discovery path cannot contain symbolic links or reparse points.", START_TIMEOUT_MS);
    assert.equal(existsSync(path.join(outside, "godot-vibe-os")), false, "startup must not create a discovery directory through a link");
  } finally {
    await terminateChild(run?.child);
    rmSync(scenario.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}


async function testDiscoveryFileSymlinkContainment() {
  if (process.platform === "win32") return;
  const scenario = createProjectScenario("file-link");
  const directory = path.join(scenario.project, ".godot", "godot-vibe-os");
  mkdirSync(directory, { recursive: true });
  const outside = path.join(scenario.root, "outside.txt");
  const original = "outside discovery target";
  writeFileSync(outside, original);
  symlinkSync(outside, path.join(directory, "bridge.json"), "file");
  let run;
  try {
    run = spawnScenarioEditor(scenario.project);
    await waitForOutput(run, "Bridge discovery path cannot contain symbolic links or reparse points.", START_TIMEOUT_MS);
    assert.equal(readFileSync(outside, "utf8"), original, "startup must not overwrite a linked discovery target");
  } finally {
    await terminateChild(run?.child);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}


async function testOwnershipSafeCleanup() {
  const scenario = createProjectScenario("ownership");
  const scenarioDiscovery = path.join(scenario.project, ".godot", "godot-vibe-os", "bridge.json");
  let run;
  try {
    run = spawnScenarioEditor(scenario.project, ["--quit-after", "20", "--max-fps", "5"]);
    const owned = await waitForDiscoveryPath(run.child, scenarioDiscovery, START_TIMEOUT_MS);
    const replacement = { ...owned, pid: process.pid, token: "replacement-owner-token-00000000000000000000" };
    writeFileSync(scenarioDiscovery, JSON.stringify(replacement));
    await waitForExit(run.child, 15_000);
    assert.deepEqual(JSON.parse(readFileSync(scenarioDiscovery, "utf8")), replacement, "an exiting editor must preserve another owner's discovery");
  } finally {
    await terminateChild(run?.child);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}


async function testPrimaryDiscoveryRecovery() {
  const scenario = createProjectScenario("multi-editor-recovery");
  const scenarioDiscovery = path.join(scenario.project, ".godot", "godot-vibe-os", "bridge.json");
  // Only an editor with a window takes over from another one, and these run headless.
  patchAddon(scenario.project, "bridge_server.gd", 'DisplayServer.get_name() != "headless"', "true");
  let primary;
  let secondary;
  try {
    primary = spawnScenarioEditor(scenario.project);
    const original = await waitForDiscoveryOwner(primary.child, scenarioDiscovery, primary.child.pid, START_TIMEOUT_MS);
    secondary = spawnScenarioEditor(scenario.project, ["--quit-after", "20", "--max-fps", "5"]);
    const temporary = await waitForDiscoveryOwner(secondary.child, scenarioDiscovery, secondary.child.pid, START_TIMEOUT_MS);
    assert.equal(temporary.port !== original.port, true, "the secondary editor must own a distinct bridge");
    assert.equal(temporary.token !== original.token, true, "each editor must use an independent bridge token");
    await waitForExit(secondary.child, 15_000);
    const restored = await waitForDiscoveryOwner(primary.child, scenarioDiscovery, primary.child.pid, 5_000);
    assert.equal(restored.port === original.port, true, "the surviving primary bridge port must be restored");
    assert.equal(restored.token === original.token, true, "the surviving primary bridge token must be restored");
    if (process.platform !== "win32") {
      assert.equal(statSync(scenarioDiscovery).mode & 0o777, 0o600, "recovered discovery must remain owner-only");
    }
    const health = await request("GET", "/health", undefined, original.token, restored);
    assert.equal(health.status, 200, "the recovered primary bridge must remain reachable");
    assert.equal(primary.output().includes(original.token), false, "the primary token must not appear in editor output");
    assert.equal(secondary.output().includes(temporary.token), false, "the secondary token must not appear in editor output");
  } finally {
    await terminateChild(secondary?.child);
    await terminateChild(primary?.child);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}


async function testRandomTokenFailure() {
  const scenario = createProjectScenario("rng-failure");
  patchAddon(scenario.project, "bridge_server.gd", "Crypto.new().generate_random_bytes(TOKEN_BYTES)", "PackedByteArray()");
  let run;
  try {
    run = spawnScenarioEditor(scenario.project);
    await waitForOutput(run, "Could not generate a secure bridge token.", START_TIMEOUT_MS);
    assert.equal(existsSync(path.join(scenario.project, ".godot", "godot-vibe-os", "bridge.json")), false, "RNG failure must not publish discovery");
  } finally {
    await terminateChild(run?.child);
    rmSync(scenario.root, { recursive: true, force: true });
  }
}


async function testRequestsAndEdits() {
  await withScenarioEditor("requests", {
    ...EDIT_SCENES,
    "settings.gd": `extends Node\n\n${Array.from({ length: 600 }, (_, index) => `@export var setting_${index} := ${index}\n`).join("")}`,
    "settings.tscn": '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://settings.gd" id="1"]\n\n[node name="Settings" type="Node"]\nscript = ExtResource("1")\n\n[node name="Child" type="Node" parent="."]\n',
    // The tabs of an earlier session, and enough scenes for the first scan to outlast the start of the bridge.
    ".godot/editor/editor_layout.cfg": '[EditorNode]\n\nopen_scenes=PackedStringArray("res://main.tscn")\ncurrent_scene="res://main.tscn"\n',
    ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`many/scene${index}.tscn`, `[gd_scene format=3]\n\n[node name="Scene${index}" type="Node2D"]\n`])),
  }, async (scenario) => {
    await checkSceneOpenedDuringStartup(scenario);
    await checkParallelCallers(scenario);
    await checkSlowAndOversizedClients(scenario);
    await checkUndoRestoresTheScene(scenario);
    await checkEditsThatCannotBeSaved(scenario);
    await checkNodePaths(scenario);
    await checkOpenAndSavedScenes(scenario);
    await checkNodesWithManyProperties(scenario);
    await checkScanDuringScan(scenario);
    await checkEditorPace(scenario);
    await checkHelpersKeepDiscovery(scenario);
    assert.doesNotMatch(scenario.output(), /SCRIPT ERROR/);
    await scenario.fails("test.fail", {}, "INTERNAL_ERROR");
  });
}


async function checkSceneOpenedDuringStartup({ call, rpc }) {
  let opened;
  await waitUntil(async () => {
    opened = await call("scene.open", { path: "res://world.tscn" });
    if (!opened.ok) assert.equal(opened.error.code, "GODOT_RELOADING");
    return opened.ok;
  }, START_TIMEOUT_MS, "the editor to accept a scene");
  await waitUntil(async () => !(await rpc("system.health")).filesystemScanning, START_TIMEOUT_MS, "the first scan to finish");
  assert.equal((await rpc("system.summary")).editedScene, "res://world.tscn", "tabs restored after the first scan must not replace the scene a caller opened");
}


async function checkParallelCallers({ child, target, rpc }) {
  await rpc("scene.open", { path: "res://big.tscn" });
  const trees = await Promise.all(Array.from({ length: 8 }, () => rpc("scene.getTree")));
  for (const tree of trees) assert.deepEqual(tree, trees[0]);
  assert.equal(trees[0].nodeCount, BIG_SCENE_NODES);
  assert.equal(trees[0].truncated, false);

  const names = Array.from({ length: 8 }, (_, index) => `Caller${index}`);
  await Promise.all(names.map((name) => rpc("edit.createNode", { className: "Node", name })));
  const created = (await rpc("scene.getTree", { maxDepth: 1 })).root.children.map((node) => node.name);
  assert.deepEqual(created.filter((name) => name.startsWith("Caller")).sort(), names, "every parallel edit must be applied once");

  await rpc("scene.open", { path: "res://world.tscn" });
  if (process.platform === "win32") return;
  // Requests pile up while the editor is busy, and a caller may give up in the meantime.
  child.kill("SIGSTOP");
  const queued = [];
  try {
    for (const name of ["Queued0", "Queued1", "Abandoned", "Queued2", "Queued3"]) {
      if (name === "Abandoned") {
        const abandoned = openRequest(target, "edit.createNode", { className: "Node", name });
        await delay(200);
        abandoned.destroy();
      } else {
        queued.push(rpc("edit.createNode", { className: "Node", name }));
        await delay(20);
      }
    }
  } finally {
    child.kill("SIGCONT");
  }
  await Promise.all(queued);
  const children = (await rpc("scene.getTree", { maxDepth: 1 })).root.children.map((node) => node.name);
  assert.deepEqual(children.slice(-4), ["Queued0", "Queued1", "Queued2", "Queued3"], "queued edits must run in the order they arrived");
  assert.equal(children.includes("Abandoned"), false, "a request whose caller has given up must not run");
  for (const name of children.slice(-4)) await rpc("edit.deleteNode", { nodePath: name });
}


async function checkSlowAndOversizedClients({ target, rpc }) {
  await rpc("scene.open", { path: "res://big.tscn" });
  const stalled = openRequest(target, "scene.getTree", { includeProperties: true });
  const response = await new Promise((resolve, reject) => {
    stalled.once("response", resolve);
    stalled.once("error", reject);
  });
  await rpc("system.health");
  await rpc("system.health");
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const tree = JSON.parse(Buffer.concat(chunks).toString("utf8")).result;
  assert.equal(tree.nodeCount, 1000, "a tree with properties is limited to 1000 nodes");
  assert.equal(tree.truncated, true);

  const oversized = await request("POST", "/rpc", { id: "oversized", version: "1.1", method: "system.health", params: { padding: "x".repeat(6 * 1024 * 1024) } }, target.token, target);
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.body, { error: "request_too_large" });

  await rpc("scene.open", { path: "res://world.tscn" });
  const text = "bell \u0007, vertical tab \u000b, escape \u001b[0m, backslash \\v, tab \t, newline \n";
  await rpc("edit.createNode", { className: "Node", name: "Text", properties: { editor_description: text } });
  const node = (await rpc("scene.getTree", { nodePath: "Text", includeProperties: true })).root;
  assert.equal(findProperty(node, "editor_description").value, text, "control characters must arrive as valid JSON");
  await rpc("edit.deleteNode", { nodePath: "Text" });
}


async function checkUndoRestoresTheScene({ project, rpc, evaluate }) {
  const save = async () => {
    await rpc("scene.save", { withPreview: false });
    return readFileSync(path.join(project, "world.tscn"), "utf8");
  };
  await rpc("scene.open", { path: "res://world.tscn" });
  const original = await save();
  for (const [method, params, nodePath] of [
    ["edit.deleteNode", { nodePath: "Arm" }, "Arm"],
    ["edit.reparentNode", { nodePath: "Arm/Hand", newParentPath: "Other" }, "Other/Hand2"],
    ["edit.reparentNode", { nodePath: "Arm/Hand", newParentPath: "Other", keepGlobalTransform: false }, "Other/Hand2"],
    ["edit.reparentNode", { nodePath: "Ui/Plain", newParentPath: "Ui/Box" }, "Ui/Box/Plain"],
    ["edit.setProperty", { nodePath: "Other", property: "position", value: { x: 1, y: 2 } }, "Other"],
    ["edit.createNode", { parentPath: "Arm", className: "Node2D", name: "Added" }, undefined],
    ["edit.instantiateScene", { parentPath: "Arm", scenePath: "res://enemy.tscn" }, undefined],
  ]) {
    const result = await rpc(method, params);
    if (nodePath) assert.equal(result.nodePath, nodePath);
    assert.notEqual(await save(), original, `${method} must change the saved scene`);
    await evaluate(`
var undo := EditorInterface.get_editor_undo_redo()
return undo.get_history_undo_redo(undo.get_object_history_id(EditorInterface.get_edited_scene_root())).undo()`);
    assert.equal(await save(), original, `one undo after ${method} ${JSON.stringify(params)} must restore the scene`);
  }
  await rpc("edit.reparentNode", { nodePath: "Arm", newParentPath: "Other" });
  const moved = await save();
  assert.match(moved, /\[node name="Hand" type="Node2D" parent="Other\/Arm"/);
  assert.match(moved, /\[node name="Finger" type="Node2D" parent="Other\/Arm\/Hand"/, "nodes below a moved node must be saved");
  await rpc("edit.reparentNode", { nodePath: "Other/Arm", newParentPath: "." });
}


async function checkEditsThatCannotBeSaved({ project, rpc, fails, evaluate }) {
  await rpc("scene.open", { path: "res://world.tscn" });
  // "Closed" and "Open" are instances of enemy.tscn. Only the second one has editable children.
  await fails("edit.setProperty", { nodePath: "Closed/Body", property: "visible", value: false }, "INVALID_ARGUMENT");
  await fails("edit.createNode", { parentPath: "Closed/Body", className: "Node" }, "INVALID_ARGUMENT");
  await fails("edit.instantiateScene", { parentPath: "Closed/Body", scenePath: "res://template.tscn" }, "INVALID_ARGUMENT");
  await fails("edit.deleteNode", { nodePath: "Closed/Body" }, "INVALID_ARGUMENT");
  await fails("edit.reparentNode", { nodePath: "Other", newParentPath: "Closed/Body" }, "INVALID_ARGUMENT");
  await fails("edit.deleteNode", { nodePath: "Open/Body" }, "INVALID_ARGUMENT");
  await fails("edit.setProperty", { nodePath: "Open/Body", property: "name", value: "Renamed" }, "INVALID_ARGUMENT");
  await rpc("edit.setProperty", { nodePath: "Open/Body", property: "visible", value: false });
  await rpc("edit.createNode", { parentPath: "Open/Body", className: "Node", name: "InsideOpen" });
  await rpc("edit.createNode", { parentPath: "Closed", className: "Node", name: "BelowClosed" });
  await evaluate('EditorInterface.get_edited_scene_root().add_child(Node.new())\nEditorInterface.get_edited_scene_root().get_child(-1).name = "Generated"');
  await fails("edit.createNode", { parentPath: "Generated", className: "Node" }, "INVALID_ARGUMENT");
  await rpc("scene.save", { withPreview: false });
  const world = readFileSync(path.join(project, "world.tscn"), "utf8");
  assert.match(world, /\[node name="InsideOpen" type="Node" parent="Open\/Body"/);
  assert.match(world, /\[node name="BelowClosed" type="Node" parent="Closed"/);

  await rpc("scene.open", { path: "res://derived.tscn" });
  await fails("edit.deleteNode", { nodePath: "Body" }, "INVALID_ARGUMENT");
  await fails("edit.reparentNode", { nodePath: "Body", newParentPath: "Own" }, "INVALID_ARGUMENT");
  await fails("edit.setProperty", { nodePath: "Body", property: "name", value: "Renamed" }, "INVALID_ARGUMENT");
  await rpc("edit.setProperty", { nodePath: "Body", property: "visible", value: false });
  await rpc("edit.setProperty", { nodePath: "Own", property: "name", value: "Renamed" });
  await rpc("edit.deleteNode", { nodePath: "Renamed" });

  for (const [edited, instanced] of [["world", "world"], ["world", "wraps_world"], ["enemy", "derived"]]) {
    await rpc("scene.open", { path: `res://${edited}.tscn` });
    await fails("edit.instantiateScene", { scenePath: `res://${instanced}.tscn` }, "INVALID_ARGUMENT");
  }
}


async function checkNodePaths({ rpc, fails }) {
  await rpc("scene.open", { path: "res://world.tscn" });
  // The root is called World, and so is one of its children.
  for (const [nodePath, resolved] of [["World", "World"], [".", "."], ["/World/Arm", "Arm"], ["Arm/Hand", "Arm/Hand"]]) {
    assert.equal((await rpc("scene.getTree", { nodePath, maxDepth: 0 })).root.path, resolved);
  }
  for (const nodePath of ["..", "../..", "Arm/../..", "Missing"]) await fails("scene.getTree", { nodePath }, "NODE_NOT_FOUND");
}


async function checkOpenAndSavedScenes({ project, rpc, fails, evaluate }) {
  const enemy = readFileSync(path.join(project, "enemy.tscn"), "utf8");
  const untouched = readFileSync(path.join(project, "template.tscn"), "utf8");
  await rpc("scene.open", { path: "res://world.tscn" });
  await fails("scene.save", { path: "res://enemy.tscn", withPreview: false }, "INVALID_ARGUMENT");
  await fails("scene.save", { path: "res://template.tscn", withPreview: false }, "INVALID_ARGUMENT");
  assert.equal(readFileSync(path.join(project, "enemy.tscn"), "utf8"), enemy, "saving must not replace a scene that is open in another tab");
  assert.equal(readFileSync(path.join(project, "template.tscn"), "utf8"), untouched, "saving must not replace another scene file");

  // An empty tab between the others: Godot 4.7 lists it, but it has no root node.
  assert.equal(await evaluate(`
for tabs in EditorInterface.get_base_control().find_children("*", "EditorSceneTabs", true, false):
	for button in tabs.find_children("*", "Button", true, false):
		if button.get_parent() is TabBar:
			button.pressed.emit()
			return true
return false`), true);
  await rpc("scene.open", { path: "res://world.tscn" });
  await rpc("scene.open", { path: "res://template.tscn" });
  const open = await rpc("scene.getOpenScenes");
  assert.equal(open.activeScene, "res://template.tscn");
  assert.deepEqual(open.scenes.filter((scene) => scene.active).map((scene) => [scene.path, scene.name]), [["res://template.tscn", "TemplateMarker"]]);
  assert.equal(open.scenes.find((scene) => scene.path === "res://world.tscn").name, "World");
}


async function checkNodesWithManyProperties({ rpc, evaluate }) {
  await rpc("scene.open", { path: "res://settings.tscn" });
  await evaluate(`
var selection := EditorInterface.get_selection()
selection.clear()
selection.add_node(EditorInterface.get_edited_scene_root())`);
  const [selected] = (await rpc("selection.inspect", { maxProperties: 500 })).nodes;
  assert.equal(selected.properties.length, 500);
  const tree = await rpc("scene.getTree", { includeProperties: true });
  assert.deepEqual([tree.root.properties.length, tree.truncated], [500, true], "a tree must say when it leaves out properties");
  assert.equal((await rpc("scene.getTree", { nodePath: "Child", includeProperties: true })).truncated, false);
}


async function checkScanDuringScan({ rpc, evaluate }) {
  for (const [file, ready] of [
    ["during.tscn", "filesystem.get_scanning_progress() > 0.0 or not filesystem.is_scanning()"],
    // The scan thread is done, but the editor takes its result over in the next frame.
    ["finished.tscn", "not filesystem.is_scanning()"],
  ]) {
    await waitUntil(async () => !(await rpc("filesystem.status")).scanning, START_TIMEOUT_MS, "an idle filesystem");
    await evaluate(`
var filesystem := EditorInterface.get_resource_filesystem()
filesystem.scan()
while not (${ready}):
	OS.delay_usec(100)
FileAccess.open("res://many/${file}", FileAccess.WRITE).store_string("[gd_scene format=3]\\n\\n[node name=\\"Late\\" type=\\"Node\\"]\\n")
return router.dispatch("filesystem.scan", {}).ok`);
    await waitUntil(async () => !(await rpc("filesystem.status")).scanning, START_TIMEOUT_MS, "the repeated scan to finish");
    assert.equal(await evaluate(`return EditorInterface.get_resource_filesystem().get_file_type("res://many/${file}")`), "PackedScene", "a scan requested while another one runs must not be lost");
  }
}


async function checkEditorPace({ evaluate }) {
  // 100 ms between frames is what the editor uses while its window is not focused.
  await evaluate(`
var seen := {"shortest": 100_000, "longest": 0}
Engine.set_meta("test_pace", seen)
OS.low_processor_usage_mode_sleep_usec = 100_000
(Engine.get_main_loop() as SceneTree).process_frame.connect(func() -> void:
	seen.shortest = mini(seen.shortest, OS.low_processor_usage_mode_sleep_usec)
	seen.longest = maxi(seen.longest, OS.low_processor_usage_mode_sleep_usec))`);
  let seen;
  for (let attempt = 0; attempt < 20 && seen?.longest !== 100_000; attempt += 1) {
    await delay(400);
    seen = await evaluate('return Engine.get_meta("test_pace")');
  }
  assert.ok(seen.shortest < 10_000, "requests must not wait for the frames of an unfocused editor");
  assert.equal(seen.longest, 100_000, "the editor must get its own frame rate back once requests stop");
}


async function checkHelpersKeepDiscovery({ child, project, discoveryFile, target, rpc }) {
  const helperEnv = { ...godotEnv, GODOT_VIBE_OS_NO_BRIDGE: "1" };
  for (const env of [godotEnv, helperEnv]) {
    await importProject(project, env, async () => {
      let owner = target;
      try {
        owner = JSON.parse(readFileSync(discoveryFile, "utf8"));
      } catch {
        // The editor renews the file every second; retry if observed in between.
      }
      assert.deepEqual([owner.pid, owner.port, owner.token], [target.pid, target.port, target.token], "an import run must not take over discovery from the open editor");
      await rpc("system.health");
    });
  }
  if (process.platform === "win32") return;
  // An editor that is frozen for longer than its lease no longer counts as open.
  child.kill("SIGSTOP");
  try {
    const expired = JSON.stringify({ ...JSON.parse(readFileSync(discoveryFile, "utf8")), heartbeatAt: Date.now() - 60_000 });
    writeFileSync(discoveryFile, expired);
    await importProject(project, helperEnv, () => {
      assert.equal(readFileSync(discoveryFile, "utf8"), expired, "a helper process must leave the discovery of a frozen editor alone");
    });
  } finally {
    child.kill("SIGCONT");
  }
  await rpc("system.health");
}


async function importProject(project, env, check) {
  const importer = spawn(godot, ["--headless", "--path", project, "--import", "--quit"], { stdio: "ignore", env });
  try {
    while (importer.exitCode === null && importer.signalCode === null) {
      await check();
      await delay(10);
    }
    assert.equal(importer.exitCode, 0);
    await check();
  } finally {
    await terminateChild(importer);
  }
}


async function testRuntimeSessions() {
  await withScenarioEditor("runtime", {
    ".godot/editor/project_metadata.cfg": "[debug_options]\n\nmultiple_instances_enabled=true\nrun_instance_count=2\n",
    "saving.gd": SCENE_THAT_RUNS_THE_BRIDGE_WHILE_SAVING,
    "saving.tscn": '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://saving.gd" id="1"]\n\n[node name="Saving" type="Node2D"]\nscript = ExtResource("1")\n',
  }, async (scenario) => {
    const { rpc } = scenario;
    await waitUntil(async () => !(await rpc("system.health")).filesystemScanning, START_TIMEOUT_MS, "the first scan to finish");
    await checkEventTime(scenario);
    await checkRequestsDuringSave(scenario);
    await checkGameInstances(scenario);
    assert.doesNotMatch(scenario.output(), /SCRIPT ERROR|Parent node is busy/);
  });
}


async function checkEventTime({ rpc, evaluate }) {
  const { eventCursor } = await rpc("debug.snapshot");
  const loggedAt = await evaluate('push_warning("logged before it is read")\nreturn Time.get_ticks_msec()');
  await delay(1_500);
  const { events } = await rpc("debug.snapshot", { sinceEventCursor: eventCursor });
  const event = events.find((candidate) => candidate.message === "logged before it is read");
  assert.ok(Math.abs(event?.timestampMs - loggedAt) < 500, "an event carries the time it was logged, not the time it was read");
}


async function checkRequestsDuringSave({ child, project, rpc }) {
  await rpc("scene.open", { path: "res://saving.tscn" });
  if (process.platform === "win32") return;
  child.kill("SIGSTOP");
  const requests = [];
  try {
    for (const name of ["First", "Second", undefined, "Third"]) {
      requests.push(name ? rpc("edit.createNode", { className: "Node", name }) : rpc("scene.save", { withPreview: false }));
      await delay(20);
    }
  } finally {
    child.kill("SIGCONT");
  }
  await Promise.all(requests);
  assert.deepEqual((await rpc("scene.getTree")).root.children.map((node) => node.name), ["First", "Second", "Third"], "a request that arrives during a save must run after it");
  const saved = readFileSync(path.join(project, "saving.tscn"), "utf8");
  assert.match(saved, /name="Second"/);
  assert.doesNotMatch(saved, /name="Third"/);
  await rpc("scene.save", { withPreview: false });
}


async function checkGameInstances(scenario) {
  const { child, discoveryFile, target, rpc, fails, evaluate } = scenario;
  const snapshot = (client = rpc) => client("debug.snapshot", { maxEvents: 1, maxSamples: 1 });
  await rpc("scene.open", { path: "res://main.tscn" });
  const startTwoGames = async () => {
    const { eventCursor } = await snapshot();
    await rpc("play.run", { mode: "current" });
    let state;
    await waitUntil(async () => {
      state = await rpc("debug.snapshot", { sinceEventCursor: eventCursor, maxEvents: 200, maxSamples: 1 });
      // Each of the games logs the warning of the fixture scene once.
      const warnings = state.events.filter((event) => event.message.includes("FOUNDRY_DEBUG_FIXTURE_WARNING"));
      return state.runtimeConnected && warnings.length === 2;
    }, START_TIMEOUT_MS, "both game instances");
    return state;
  };

  const run = await startTwoGames();
  for (let poll = 0; poll < 10; poll += 1) {
    const state = await snapshot();
    assert.deepEqual([state.runId, state.runtimeConnected, state.runtime?.pid], [run.runId, true, run.runtime.pid], "a second game instance must not replace the run");
    await delay(60);
  }
  await rpc("play.stop", { expectedRunId: run.runId });
  await waitUntil(async () => (await snapshot()).stoppedAtMs !== null, 10_000, "the stop of both instances");
  await delay(300);
  const stopped = await snapshot();
  assert.equal(stopped.runId, run.runId, "a late message of the second instance must not start another run");
  assert.notEqual(stopped.stoppedAtMs, null);

  const second = await startTwoGames();
  process.kill(second.runtime.pid, "SIGTERM");
  let remaining;
  await waitUntil(async () => {
    remaining = await snapshot();
    return remaining.runtimeConnected && remaining.runId !== second.runId;
  }, START_TIMEOUT_MS, "the remaining instance");
  assert.notEqual(remaining.runtime.pid, second.runtime.pid);
  assert.equal(remaining.runtime.rootName, "FixtureRoot");
  await fails("play.stop", { expectedRunId: second.runId }, "RUN_CHANGED");

  await evaluate(`(func() -> void:
	EditorInterface.set_plugin_enabled("godot_vibe_os", false)
	EditorInterface.set_plugin_enabled("godot_vibe_os", true)).call_deferred()`);
  let restarted;
  await waitUntil(async () => {
    restarted = await waitForDiscoveryOwner(child, discoveryFile, child.pid, START_TIMEOUT_MS);
    return restarted.token !== target.token;
  }, START_TIMEOUT_MS, "the restarted bridge");
  const again = bridgeClient(restarted);
  let reconnected;
  await waitUntil(async () => {
    reconnected = await snapshot(again.rpc);
    return reconnected.runtimeConnected;
  }, START_TIMEOUT_MS, "the running game after the addon was restarted");
  assert.equal(reconnected.runtime.pid, remaining.runtime.pid);
  await again.rpc("play.stop", { expectedRunId: reconnected.runId });
  await waitUntil(async () => (await snapshot(again.rpc)).stoppedAtMs !== null, 10_000, "the stop of the remaining instance");
}


async function testGameStops() {
  // The form in which the editor itself stores an autoload and the main scene.
  const probeUid = readFileSync(path.join(addonSource, "runtime_probe.gd.uid"), "utf8").trim();
  const sceneUid = /uid="([^"]+)"/.exec(originalMainScene.toString("utf8"))[1];
  const files = {
    "project.godot": originalProjectFile.toString("utf8")
      .replace("*res://addons/godot_vibe_os/runtime_probe.gd", `*${probeUid}`)
      .replace('run/main_scene="res://main.tscn"', `run/main_scene="${sceneUid}"`),
  };
  for (const [name, { script }] of Object.entries(STOPPING_GAMES)) {
    files[`${name}.gd`] = script;
    files[`${name}.tscn`] = `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://${name}.gd" id="1"]\n\n[node name="Game" type="Node2D"]\nscript = ExtResource("1")\n`;
  }
  await withScenarioEditor("stops", files, async ({ rpc, output }) => {
    await waitUntil(async () => !(await rpc("system.health")).filesystemScanning, START_TIMEOUT_MS, "the first scan to finish");
    assert.doesNotMatch(output(), /Runtime debugging is unavailable/, "a probe that the project names by uid is configured");
    assert.equal((await rpc("play.run", { mode: "main" })).scenePath, "res://main.tscn");
    assert.equal((await rpc("play.status")).scenePath, "res://main.tscn");
    await rpc("play.stop");
    for (const [name, { events }] of Object.entries(STOPPING_GAMES)) {
      const before = await rpc("debug.snapshot", { maxEvents: 1 });
      await rpc("scene.open", { path: `res://${name}.tscn` });
      await rpc("play.run", { mode: "current" });
      let state;
      await waitUntil(async () => {
        state = await rpc("debug.snapshot", { sinceEventCursor: before.eventCursor, maxEvents: 200 });
        return state.runId !== before.runId && (state.breaked || state.stoppedAtMs !== null);
      }, START_TIMEOUT_MS, `the ${name} game to stop`);
      assert.equal(state.breaked, name !== "quit", `the ${name} game must ${name === "quit" ? "end" : "stop in the debugger"}`);
      if (name === "thread") {
        // The main thread goes on and sends its log later, with the same error in it.
        await waitUntil(async () => {
          state = await rpc("debug.snapshot", { sinceEventCursor: before.eventCursor, maxEvents: 200 });
          return state.events.some((event) => event.source === "runtime" && event.kind === "message");
        }, START_TIMEOUT_MS, "the log of the thread game");
        state.events.sort((a, b) => a.severity.localeCompare(b.severity));
      }
      const received = state.events.filter((event) => event.source === "runtime");
      assert.deepEqual(received.map((event) => [event.severity, event.kind, event.message, event.file, event.line, event.function]), events, `what is known when the ${name} game stops`);
      await rpc("play.stop");
      await waitUntil(async () => (await rpc("debug.snapshot", { maxEvents: 1 })).stoppedAtMs !== null, 10_000, `the end of the ${name} game`);
    }
  });
}


async function testCoveredPictures() {
  await withScenarioEditor("covered", {
    // The game gets a window of its own, which it minimizes.
    ".godot/editor/project_metadata.cfg": "[game_view]\n\nembed_on_play=false\nmake_floating_on_play=false\n",
    "flat.tscn": '[gd_scene format=3]\n\n[node name="Flat" type="Node2D"]\n\n[node name="Box" type="ColorRect" parent="."]\noffset_right = 100.0\noffset_bottom = 100.0\ncolor = Color(1, 0, 0, 1)\n',
    "deep.tscn": '[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="1"]\n\n[sub_resource type="StandardMaterial3D" id="2"]\nshading_mode = 0\nalbedo_color = Color(1, 0, 0, 1)\n\n[node name="Deep" type="Node3D"]\n\n[node name="Cube" type="MeshInstance3D" parent="."]\nmesh = SubResource("1")\nsurface_material_override/0 = SubResource("2")\n',
    "minimized.gd": "extends Node2D\n\n\nfunc _ready() -> void:\n\tDisplayServer.window_set_mode(DisplayServer.WINDOW_MODE_MINIMIZED)\n\n\nfunc _process(_delta: float) -> void:\n\tposition.x += 1.0\n",
    "minimized.tscn": '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://minimized.gd" id="1"]\n\n[node name="Game" type="Node2D"]\nscript = ExtResource("1")\n\n[node name="Box" type="ColorRect" parent="."]\noffset_right = 100.0\noffset_bottom = 100.0\n',
  }, async ({ rpc, evaluate, output }) => {
    const redPixels = async (method) => evaluate(`var image := Image.load_from_file("${(await rpc(method)).absolutePath}")
var count := 0
for y in image.get_height():
	for x in image.get_width():
		var pixel := image.get_pixel(x, y)
		if pixel.r > 0.6 and pixel.g < 0.4 and pixel.b < 0.4:
			count += 1
return count`);
    const show = (screen) => evaluate(`EditorInterface.set_main_screen_editor("${screen}")`);
    const viewWidth = () => evaluate("return EditorInterface.get_editor_viewport_2d().size.x");
    await waitUntil(async () => !(await rpc("system.health")).filesystemScanning, START_TIMEOUT_MS, "the first scan to finish");

    await show("Script");
    await rpc("scene.open", { path: "res://flat.tscn" });
    assert.ok(await viewWidth() < 64, "the 2D view must not have been shown yet");
    const box = await redPixels("viewport.capture2D");
    assert.ok(box > 0, "a 2D view that was never shown has a picture");
    assert.ok(await viewWidth() < 64, "a capture must leave the size of the view alone");
    await rpc("edit.setProperty", { nodePath: "Box", property: "size", value: [200, 200] });
    assert.equal(await redPixels("viewport.capture2D"), box * 4, "a hidden 2D view shows the latest edit");

    await show("3D");
    await rpc("scene.open", { path: "res://deep.tscn" });
    await delay(500);
    const cube = await redPixels("viewport.capture3D");
    assert.ok(cube > 0);
    await show("Script");
    await rpc("edit.setProperty", { nodePath: "Cube", property: "scale", value: [0.5, 0.5, 0.5] });
    const smaller = await redPixels("viewport.capture3D");
    assert.ok(smaller > 0 && smaller < cube / 2, `a hidden 3D view shows the latest edit: ${cube} -> ${smaller}`);

    await rpc("play.run", { mode: "custom", path: "res://minimized.tscn" });
    let capture;
    await waitUntil(async () => (capture = await rpc("debug.captureFrames", { frames: 3, intervalMs: 100, width: 240 })).state !== "not_running", START_TIMEOUT_MS, "the minimized game");
    const { captureId } = capture;
    await waitUntil(async () => (capture = await rpc("debug.captureFrames", { captureId, sinceIndex: 0 })).state !== "pending", 10_000, "pictures of a minimized game");
    assert.equal(capture.error, null);
    assert.equal(new Set(capture.frames.map((frame) => frame.hash)).size, 3, "a minimized game shows three different moments");
    await rpc("play.stop");
    assert.doesNotMatch(output(), /SCRIPT ERROR/);
  }, { window: true });
}


async function withScenarioEditor(name, files, check, { window = false } = {}) {
  const { root, project } = createProjectScenario(name);
  patchAddon(project, "bridge_router.gd", "\tmatch method:\n", TEST_METHODS);
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), contents);
  }
  if (!window) appendFileSync(path.join(project, "project.godot"), '\n[editor]\n\nrun/main_run_args="--headless"\n');
  const discoveryFile = path.join(project, ".godot", "godot-vibe-os", "bridge.json");
  let run;
  try {
    run = spawnScenarioEditor(project, [], window ? [] : ["--headless"]);
    const target = await waitForDiscoveryPath(run.child, discoveryFile, START_TIMEOUT_MS);
    await check({ project, discoveryFile, target, child: run.child, output: run.output, ...bridgeClient(target) });
  } catch (error) {
    editorOutput = run?.output() ?? editorOutput;
    // A game outlives the editor that started it.
    if (existsSync(discoveryFile)) await bridgeClient(JSON.parse(readFileSync(discoveryFile, "utf8"))).call("play.stop").catch(() => {});
    throw error;
  } finally {
    await terminateChild(run?.child);
    rmSync(root, { recursive: true, force: true });
  }
}


function bridgeClient(target) {
  const call = async (method, params = {}) => {
    const response = await request("POST", "/rpc", { id: `integration-${method}`, version: "1.1", method, params }, target.token, target);
    return response.body;
  };
  const rpc = async (method, params) => {
    const response = await call(method, params);
    assert.equal(response.ok, true, `${method} ${JSON.stringify(params)}: ${JSON.stringify(response.error)}`);
    return response.result;
  };
  const fails = async (method, params, code) => {
    const response = await call(method, params);
    assert.equal(response.error?.code, code, `${method} ${JSON.stringify(params)}: ${JSON.stringify(response).slice(0, 500)}`);
  };
  return { call, rpc, fails, evaluate: (source) => rpc("test.evaluate", { source }) };
}


function openRequest(target, method, params) {
  const body = Buffer.from(JSON.stringify({ id: "integration-open", version: "1.1", method, params }));
  const req = http.request({
    host: target.host,
    port: target.port,
    path: "/rpc",
    method: "POST",
    headers: { "X-Godot-Vibe-Token": target.token, "content-type": "application/json", "content-length": body.length },
  });
  req.on("error", () => {});
  req.end(body);
  return req;
}


function patchAddon(project, file, search, replacement) {
  const target = path.join(project, "addons", "godot_vibe_os", file);
  const source = readFileSync(target, "utf8");
  assert.ok(source.includes(search), `${file} must contain '${search}'`);
  writeFileSync(target, source.replace(search, () => replacement));
}


function createProjectScenario(name) {
  const root = mkdtempSync(path.join(tmpdir(), `godot-vibe-${name}-`));
  const project = path.join(root, "project");
  mkdirSync(path.join(project, "addons"), { recursive: true });
  cpSync(addonSource, path.join(project, "addons", "godot_vibe_os"), { recursive: true });
  cpSync(projectFilePath, path.join(project, "project.godot"));
  cpSync(mainScenePath, path.join(project, "main.tscn"));
  cpSync(path.join(fixture, "debug_runtime.gd"), path.join(project, "debug_runtime.gd"));
  cpSync(path.join(fixture, "template.tscn"), path.join(project, "template.tscn"));
  return { root, project };
}


function spawnScenarioEditor(project, extraArgs = [], display = ["--headless"]) {
  const child = spawn(godot, [...display, "--editor", "--path", project, "--no-header", ...extraArgs], { stdio: ["ignore", "pipe", "pipe"], env: godotEnv });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return { child, output: () => output };
}


async function waitForOutput(run, needle, timeoutMs) {
  await waitUntil(() => {
    if (run.child.exitCode !== null) throw new Error(`Scenario editor exited before '${needle}': ${run.output()}`);
    return run.output().includes(needle);
  }, timeoutMs, needle);
}


async function waitForDiscoveryPath(child, file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Scenario editor exited before discovery (code ${child.exitCode}).`);
    if (existsSync(file)) {
      try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        if (value.port > 0 && value.token) return value;
      } catch {}
    }
    await delay(50);
  }
  throw new Error("Timed out waiting for scenario discovery.");
}


async function waitForDiscoveryOwner(child, file, ownerPid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Godot editor ${ownerPid} exited before owning discovery (code ${child.exitCode}).`);
    if (existsSync(file)) {
      try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        if (value.pid === ownerPid && value.port > 0 && value.token) return value;
      } catch {}
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for editor ${ownerPid} to own discovery.`);
}


async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await waitForExit(child, 10_000);
}


async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = await Promise.race([
    new Promise((resolve) => child.once("exit", () => resolve(true))),
    delay(timeoutMs).then(() => false),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    throw new Error("Scenario editor did not exit in time.");
  }
}


function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
