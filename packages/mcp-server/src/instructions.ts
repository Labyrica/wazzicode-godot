/**
 * Claude Code truncates MCP server instructions at 2KB, so the primer stays under
 * MAX_INSTRUCTION_BYTES including the generated project map and points at resources
 * and tool descriptions for everything else.
 */
export const MAX_INSTRUCTION_BYTES = 2_000;

export const SERVER_INSTRUCTIONS = `Godot Vibe OS drives the user's OPEN Godot editor. Work from live scenes, NodePaths, ClassDB, and the source-backed project map.

1. Start with godot_orient({task:"the user's request"}): scenes, selection, import, play, git, and project-map matches in one call. Ask godot_query_project_brain what owns or uses something.
2. Never guess Godot APIs. Call godot_reflect with an exact className before writing unfamiliar ones.
3. Inspect before you mutate: godot_get_scene_tree, then the scene tools, which use editor UndoRedo, then godot_save_scene. Do not hand-edit .tscn/.tres. Send known multi-step edits as ONE godot_batch.
4. Read before editing text: godot_read_script returns sha256; pass it to godot_apply_text_edits.
5. Verify, then report the exact verdict. godot_verify is an import + GDScript gate, not a test suite; tests stay not_configured unless godot_test_run really ran res://tests/run_tests.gd.
6. Runtime bugs: godot_debug_run (errors, print() output, performance). Motion in the running game: godot_capture_frames. Editor viewports: godot_capture_2d_view/godot_capture_3d_view.

PARALLEL AGENTS share this ONE editor. Only the lead agent changes scenes, plays, captures, and verifies. Sub-agents research, or edit separate script files; once they return, the lead runs godot_verify once.

PYRITE: with a pyrite MCP server, pyrite_generate_asset (out_dir=<project>/assets/models/pyrite), godot_refresh_filesystem until imported, then godot_instantiate_scene the res:// .glb. +Z front, +Y up, 1 unit=1 m; Godot forward is -Z: turn 180° on Y.

ERRORS: GODOT_NOT_CONNECTED = project not open, or addon off. GODOT_RELOADING = retry. godot_diagnose_connection explains both.

Resources: godot://project-brain, godot://conventions, godot://action-log, godot://scene-tree.`;

/**
 * Join the static primer with the generated project map, dropping map lines that would push
 * the delivered instructions past the client's truncation limit.
 */
export function composeInstructions(projectKnowledgePrimer?: string): string {
  if (!projectKnowledgePrimer) return SERVER_INSTRUCTIONS;
  const lines = projectKnowledgePrimer.split("\n");
  while (lines.length > 0) {
    const candidate = `${SERVER_INSTRUCTIONS}\n\n${lines.join("\n")}`;
    if (Buffer.byteLength(candidate, "utf8") <= MAX_INSTRUCTION_BYTES) return candidate;
    lines.pop();
  }
  return SERVER_INSTRUCTIONS;
}
