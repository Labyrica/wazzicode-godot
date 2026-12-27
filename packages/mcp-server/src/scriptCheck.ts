import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveProjectPath } from "@gvibe/safety";
import { runGodotProcess } from "./godotProcess.js";

const CHECKER_PATH = ".godot/godot-vibe-os/check_scripts.gd";
const MARK = "@@gvibe-check";
const MAX_SECTION_LINES = 200;
const MAX_FAILURE_CHARS = 2_000;

export interface ScriptFailure {
  path: string;
  output: string;
}

export interface ScriptCheckResult {
  /** Scripts Godot actually loaded, or died loading. */
  checked: number;
  failures: ScriptFailure[];
}

/**
 * Loads every script in one Godot process and reports the parse and compile errors it prints.
 *
 * `--check-only` cannot do this: it takes one script per process, exits 0 for a broken script on
 * macOS, and rejects valid scripts that use an autoload, because it never registers their names.
 * A script that crashes or hangs Godot is reported, and the rest continue in a new process.
 */
export async function checkScripts(
  binary: string,
  projectPath: string,
  scripts: string[],
  options: { timeoutMs: number; signal?: AbortSignal; onProgress?: (checked: number) => void },
): Promise<ScriptCheckResult> {
  const failures: ScriptFailure[] = [];
  const deadline = Date.now() + options.timeoutMs;
  let first = 0;
  while (first < scripts.length) {
    const checker = await resolveProjectPath(projectPath, CHECKER_PATH);
    await fs.mkdir(path.dirname(checker.absolute), { recursive: true });
    await fs.writeFile(checker.absolute, checkerSource(scripts.slice(first)), "utf8");

    const autoloads = new Set<string>();
    let current = -1;
    let done = false;
    let section: string[] = [];
    const startup: string[] = [];
    const closeSection = () => {
      const problem = current < 0 ? undefined : describeFailure(section, autoloads);
      if (problem) failures.push({ path: scripts[first + current], output: problem });
      section = [];
    };
    const result = await runGodotProcess(
      binary,
      ["--headless", "--path", projectPath, "--script", checker.absolute],
      {
        cwd: projectPath,
        timeoutMs: Math.max(1, deadline - Date.now()),
        signal: options.signal,
        onLine: (line) => {
          if (!line.startsWith(MARK)) {
            const lines = current < 0 ? startup : section;
            if (line.trim() && lines.length < MAX_SECTION_LINES) lines.push(line);
            return;
          }
          const [kind, value = ""] = line.slice(MARK.length).trim().split(" ");
          if (kind === "autoload") autoloads.add(value);
          else if (kind === "unloadable") section.push(UNLOADABLE);
          else {
            closeSection();
            if (kind === "done") {
              done = true;
            } else {
              current = Number(value);
              options.onProgress?.(first + current);
            }
          }
        },
      },
    );
    await fs.rm(checker.absolute, { force: true });
    if (done) return { checked: scripts.length, failures };

    const reason = options.signal?.aborted
      ? "The check was cancelled"
      : result.timedOut
        ? `Godot did not finish within the ${options.timeoutMs} ms limit`
        : `Godot exited unexpectedly (${result.signal ?? `code ${result.exitCode}`})`;
    if (current < 0) {
      failures.push({ path: "res://project.godot", output: clip([`${reason} before it could check any script.`, ...startup]) });
      return { checked: first, failures };
    }
    failures.push({ path: scripts[first + current], output: clip([`${reason} while loading this script.`, ...section]) });
    first += current + 1;
    if (result.timedOut || options.signal?.aborted) break;
  }
  return { checked: first, failures };
}

const UNLOADABLE = "Godot could not load this file as a script.";
const SCRIPT_ERROR = /\b(?:Parse|Compile) Error: /;

function describeFailure(section: string[], autoloads: ReadonlySet<string>): string | undefined {
  const report: string[] = [];
  let sawScriptError = false;
  for (const [index, line] of section.entries()) {
    if (!SCRIPT_ERROR.test(line)) continue;
    sawScriptError = true;
    // Outside a running game Godot has not registered autoload names, so using one only fails at
    // the compile step. The analyzer has already checked the rest of the script by then.
    const missing = /Compile Error: Identifier not found: (\S+)/.exec(line);
    if (missing ? autoloads.has(missing[1]) : /Compile Error: .*depended scripts/.test(line)) continue;
    report.push(line.trim());
    const location = section[index + 1]?.trim();
    if (location?.startsWith("at: ")) report.push(`   ${location}`);
  }
  if (report.length > 0) return clip(report);
  const unexplained = !sawScriptError && section.some((line) => line === UNLOADABLE || line.includes("Failed to load script"));
  return unexplained ? clip(section) : undefined;
}

function clip(lines: string[]): string {
  const text = lines.join("\n");
  return text.length <= MAX_FAILURE_CHARS ? text : `${text.slice(0, MAX_FAILURE_CHARS)}\n...`;
}

/**
 * A MainLoop rather than a SceneTree, so the project's autoloads are not started. Everything is
 * explicitly typed because a project may turn any GDScript warning into an error.
 */
function checkerSource(scripts: string[]): string {
  return `extends MainLoop

const SCRIPTS: Array[String] = ${JSON.stringify(scripts)}


func _initialize() -> void:
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = str(property["name"])
		if setting.begins_with("autoload") and str(ProjectSettings.get_setting(setting)).begins_with("*"):
			printerr("${MARK} autoload ", setting.get_slice("/", 1))
	for index: int in SCRIPTS.size():
		printerr("${MARK} check ", index)
		if ResourceLoader.load(SCRIPTS[index]) == null:
			printerr("${MARK} unloadable")
	printerr("${MARK} done")


func _process(_delta: float) -> bool:
	return true
`;
}
