import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { z } from "zod";
import type { ScriptEditResult, ScriptFindResult, ScriptReadResult, ScriptShaResult, VerifyResult } from "@gvibe/core";
import { resolveProjectPath } from "@gvibe/safety";
import type { ToolDef } from "../registry.js";
import { reportProgress } from "../progress.js";
import { err, ok, timed } from "./_helpers.js";
import { resolveGodotBinary } from "../godotBinary.js";
import { runGodotProcess } from "../godotProcess.js";
import { checkScripts, type ScriptCheckResult } from "../scriptCheck.js";

const TEXT_EXTENSIONS = new Set([".gd", ".gdshader", ".tscn", ".tres", ".cfg", ".json", ".md", ".txt", ".cs"]);
const SCRIPT_EXTENSIONS = new Set([".gd", ".gdshader", ".cs"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MATCH_CHARS = 400;
const SEARCH_TIMEOUT_MS = 2_000;

const PathShape = { path: z.string().describe("Project path (res://... or project-relative).") };

export const godotReadScript: ToolDef<typeof PathShape & { startLine: z.ZodOptional<z.ZodNumber>; endLine: z.ZodOptional<z.ZodNumber> }, ScriptReadResult> = {
  name: "godot_read_script",
  description: "Reads a bounded Godot text resource and returns its sha256. Use the hash as an edit precondition.",
  requires: ["filesystem"],
  inputShape: { ...PathShape, startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() },
  async run(args, ctx) {
    try {
      const file = await resolveTextPath(ctx.projectPath, args.path);
      const raw = await fs.readFile(file);
      if (raw.byteLength > MAX_FILE_BYTES) return err("INVALID_ARGUMENT", `File exceeds ${MAX_FILE_BYTES} bytes.`, { source: "filesystem" });
      const contents = raw.toString("utf8");
      const lines = contents.split(/\r?\n/);
      const start = args.startLine ?? 1;
      const end = args.endLine ?? lines.length;
      return ok({ path: toResPath(ctx.projectPath, file), contents: lines.slice(start - 1, end).join("\n"), sha256: sha(raw), lineCount: lines.length, sizeBytes: raw.byteLength, truncated: start > 1 || end < lines.length }, { source: "filesystem", durationMs: 0, projectPath: ctx.projectPath });
    } catch (error) {
      return fileError(error, ctx.projectPath);
    }
  },
};

export const godotGetScriptSha: ToolDef<typeof PathShape, ScriptShaResult> = {
  name: "godot_get_script_sha",
  description: "Returns the current sha256, byte count, and line count without transferring file contents.",
  requires: ["filesystem"],
  inputShape: PathShape,
  async run(args, ctx) {
    try {
      const file = await resolveTextPath(ctx.projectPath, args.path);
      const raw = await fs.readFile(file);
      return ok({ path: toResPath(ctx.projectPath, file), exists: true, sha256: sha(raw), sizeBytes: raw.byteLength, lineCount: raw.toString("utf8").split(/\r?\n/).length }, { source: "filesystem", durationMs: 0, projectPath: ctx.projectPath });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok({ path: args.path, exists: false, sha256: "", sizeBytes: 0, lineCount: 0 }, { source: "filesystem", durationMs: 0 });
      return fileError(error, ctx.projectPath);
    }
  },
};

const FindShape = { ...PathShape, pattern: z.string(), ignoreCase: z.boolean().optional(), maxResults: z.number().int().min(1).max(500).optional() };
export const godotFindInFile: ToolDef<typeof FindShape, ScriptFindResult> = {
  name: "godot_find_in_file",
  description: "Regex-searches one Godot text resource and returns exact line/column matches.",
  requires: ["filesystem"],
  inputShape: FindShape,
  async run(args, ctx) {
    try {
      const file = await resolveTextPath(ctx.projectPath, args.path);
      const lines = (await fs.readFile(file, "utf8")).split(/\r?\n/);
      const regex = compilePattern(args.pattern, args.ignoreCase ? "gi" : "g");
      const limit = args.maxResults ?? 100;
      const matches: ScriptFindResult["matches"] = [];
      let truncated = false;
      const search = () => {
        for (let i = 0; i < lines.length; i++) {
          for (const match of lines[i].matchAll(regex)) {
            if (matches.length >= limit) { truncated = true; return; }
            matches.push({ line: i + 1, column: match.index + 1, match: excerpt(match[0], 0), lineText: excerpt(lines[i], match.index) });
            if (match[0].length === 0) break;
          }
        }
      };
      // The pattern runs on the thread that serves every agent. Only a vm run can stop one that never ends.
      vm.runInNewContext("search()", { search }, { timeout: SEARCH_TIMEOUT_MS });
      return ok({ path: toResPath(ctx.projectPath, file), pattern: args.pattern, matchCount: matches.length, matches, truncated }, { source: "filesystem", durationMs: 0 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        return err("INVALID_ARGUMENT", `Regex /${args.pattern}/ was stopped after ${SEARCH_TIMEOUT_MS / 1000}s: it backtracks too much. Avoid nested quantifiers such as (a+)+ or anchor it more tightly.`, { source: "filesystem" });
      }
      return fileError(error, ctx.projectPath);
    }
  },
};

const CreateShape = { ...PathShape, contents: z.string(), overwrite: z.boolean().optional(), preview: z.boolean().optional() };
export const godotCreateScript: ToolDef<typeof CreateShape, ScriptEditResult> = {
  name: "godot_create_script",
  description: "Creates a .gd, .gdshader, or .cs script. Preview is supported; existing files require overwrite:true.",
  requires: ["filesystem"],
  write: true,
  writeTarget: "script",
  inputShape: CreateShape,
  async run(args, ctx) {
    try {
      const file = await resolveTextPath(ctx.projectPath, args.path, SCRIPT_EXTENSIONS);
      let before: Buffer | null = null;
      try { before = await fs.readFile(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      if (before && !args.overwrite) return err("INVALID_ARGUMENT", "File exists; pass overwrite:true after reading it.", { source: "filesystem" });
      const next = Buffer.from(args.contents, "utf8");
      if (!args.preview) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const mode = before ? (await fs.stat(file)).mode : undefined;
        await atomicWriteFile(file, next, mode);
      }
      return ok({ applied: !args.preview, changed: !before || !before.equals(next), summary: `${args.preview ? "Previewed" : "Created"} ${toResPath(ctx.projectPath, file)}`, path: toResPath(ctx.projectPath, file), sha256Before: before ? sha(before) : undefined, sha256After: sha(next), createdPath: before ? undefined : toResPath(ctx.projectPath, file), undoable: false }, { source: "filesystem", durationMs: 0 });
    } catch (error) { return fileError(error, ctx.projectPath); }
  },
};

const RangeEdit = z.object({ startLine: z.number().int().min(1), startCol: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional(), endCol: z.number().int().min(1).optional(), newText: z.string() });
const EditShape = { ...PathShape, edits: z.array(RangeEdit).min(1).max(100), preconditionSha256: z.string().optional(), preview: z.boolean().optional() };
export const godotApplyTextEdits: ToolDef<typeof EditShape, ScriptEditResult> = {
  name: "godot_apply_text_edits",
  description: "Atomically applies disjoint 1-based line/column edits to a .gd, .gdshader, or .cs script, guarded by an optional sha256 precondition.",
  requires: ["filesystem"],
  write: true,
  writeTarget: "script",
  inputShape: EditShape,
  async run(args, ctx) {
    try {
      const file = await resolveTextPath(ctx.projectPath, args.path, SCRIPT_EXTENSIONS);
      const before = await fs.readFile(file);
      const beforeSha = sha(before);
      if (args.preconditionSha256 && args.preconditionSha256 !== beforeSha) return err("UNSAVED_CHANGES", "File changed since it was read; refresh and rebase the edits.", { source: "filesystem" }, { expected: args.preconditionSha256, actual: beforeSha });
      const text = before.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(before)) return err("INVALID_ARGUMENT", "The file is not UTF-8, so an edit would destroy its special characters. Convert it to UTF-8 first.", { source: "filesystem" });
      const offsets = lineOffsets(text);
      const edits = args.edits.map((edit) => ({ start: pointOffset(text, offsets, edit.startLine, edit.startCol ?? 1), end: pointOffset(text, offsets, edit.endLine ?? edit.startLine, edit.endCol ?? edit.startCol ?? 1), newText: edit.newText }))
        // Applied from the end. At one position a replacement goes before the inserts, and the last insert first, so that the text reads in the given order.
        .reverse().sort((a, b) => b.start - a.start || b.end - a.end);
      for (let i = 0; i < edits.length; i++) {
        if (edits[i].end < edits[i].start || (i > 0 && edits[i].end > edits[i - 1].start)) throw new Error("Edit ranges overlap or are reversed.");
      }
      let next = text;
      for (const edit of edits) next = next.slice(0, edit.start) + edit.newText + next.slice(edit.end);
      const changed = next !== text;
      if (changed && !args.preview) await atomicWriteFile(file, Buffer.from(next, "utf8"), (await fs.stat(file)).mode);
      return ok({ applied: !args.preview, changed, summary: `${args.preview ? "Previewed" : "Applied"} ${edits.length} edit(s) to ${toResPath(ctx.projectPath, file)}`, path: toResPath(ctx.projectPath, file), sha256Before: beforeSha, sha256After: sha(Buffer.from(next)), editCount: edits.length, undoable: false }, { source: "filesystem", durationMs: 0 });
    } catch (error) { return fileError(error, ctx.projectPath); }
  },
};

const MAX_REPORTED_FAILURES = 50;
/** Editor progress bars, which make up nearly all of an import's output. */
const PROGRESS_LINE = /^\[\s*(?:\d+%|DONE)\s*\]/;

const VerifyShape = { godotBinary: z.string().optional().describe("Godot executable. Defaults to GODOT_BIN, then PATH, then the standard install location for this platform (e.g. /Applications/Godot.app on macOS)."), timeoutMs: z.number().int().min(1_000).max(300_000).optional().describe("Limit for the import and, separately, for the script check (default 120000).") };
export const godotVerify: ToolDef<typeof VerifyShape, VerifyResult> = {
  name: "godot_verify",
  description: "Runs a real headless Godot import gate, then loads every project GDScript and reports its parse and compile errors. It reports project tests and any C#/.NET compilation it did not perform as unverified.",
  requires: ["filesystem"],
  // The verdict describes one state of the project, and two imports must not rewrite its cache at once.
  exclusive: true,
  inputShape: VerifyShape,
  async run(args, ctx) {
    const binary = resolveGodotBinary(args.godotBinary);
    const timeoutMs = args.timeoutMs ?? 120_000;
    const projectPath = path.resolve(ctx.projectPath);
    const { result, durationMs } = await timed(async () => {
      reportProgress(ctx, 0, "Importing the project headlessly…");
      const importLines: string[] = [];
      let importErrors = false;
      const imported = await runGodotProcess(binary, ["--headless", "--path", projectPath, "--import", "--quit"], {
        cwd: projectPath,
        timeoutMs,
        signal: ctx.signal,
        onLine: (line) => {
          if (!line.trim() || PROGRESS_LINE.test(line)) return;
          importErrors ||= /SCRIPT ERROR|Parse Error|ERROR:/i.test(line);
          importLines.push(line);
          if (importLines.length > 500) importLines.shift();
        },
      });
      if (imported.timedOut) importLines.push(`The import did not finish within the ${timeoutMs} ms limit.`);
      const importOk = imported.exitCode === 0 && !importErrors;

      const sources = await listSources(projectPath);
      const total = sources.gdscript.length;
      const couldStart = imported.exitCode !== 127;
      let checks: ScriptCheckResult = { checked: 0, failures: [] };
      if (couldStart) {
        reportProgress(ctx, 1, `Import finished; checking ${total} GDScript file(s)…`, total + 1);
        let reportedAt = Date.now();
        checks = await checkScripts(binary, projectPath, sources.gdscript.map((file) => toResPath(projectPath, file)), {
          timeoutMs,
          signal: ctx.signal,
          onProgress: (checked) => {
            if (Date.now() - reportedAt < 500) return;
            reportedAt = Date.now();
            reportProgress(ctx, checked + 1, `Checked ${checked}/${total} scripts`, total + 1);
          },
        });
      }

      const warnings: string[] = [];
      if (checks.checked < total) warnings.push(`Only ${checks.checked} of ${total} GDScript file(s) were checked.`);
      if (checks.failures.length > MAX_REPORTED_FAILURES) warnings.push(`${checks.failures.length - MAX_REPORTED_FAILURES} more failing script(s) are not listed.`);
      const hasCsharp = sources.csharp > 0 || sources.csproj > 0;
      const csharpMessage = hasCsharp
        ? `C#/.NET verification was not performed: found ${sources.csharp} .cs file(s) and ${sources.csproj} .csproj file(s), but this run did not invoke a .NET-capable Godot build or the dotnet compiler.`
        : "No C# scripts or project files were found.";
      if (hasCsharp) warnings.push(csharpMessage);
      const passed = importOk && checks.failures.length === 0 && checks.checked === total;
      return {
        verdict: !passed ? "fail" as const : hasCsharp ? "unverified" as const : "pass" as const,
        import: { ok: importOk, command: `${binary} --headless --path <project> --import --quit`, exitCode: imported.exitCode ?? 1, output: importLines.join("\n").slice(-12_000) },
        scripts: { checked: checks.checked, failed: checks.failures.length, failures: checks.failures.slice(0, MAX_REPORTED_FAILURES) },
        csharp: { status: hasCsharp ? "unverified" as const : "not_present" as const, scripts: sources.csharp, projects: sources.csproj, message: csharpMessage },
        tests: { status: "not_configured" as const, message: "No project test runner was invoked. Importing and loading scripts validate resources and GDScript; they are not unit tests." },
        warnings,
      };
    });
    return ok(result, { source: "filesystem", durationMs, projectPath }, [
      ...(result.verdict === "fail" ? ["Godot verification failed; inspect import and script failures."] : []),
      ...result.warnings,
    ]);
  },
};

async function atomicWriteFile(file: string, contents: Buffer, mode?: number): Promise<void> {
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  );
  let ownsTemp = false;
  try {
    const handle = await fs.open(temp, "wx", mode ?? 0o666);
    ownsTemp = true;
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== undefined) await fs.chmod(temp, mode);
    await fs.rename(temp, file);
    ownsTemp = false;
  } catch (error) {
    if (ownsTemp) {
      try {
        await fs.rm(temp, { force: true });
      } catch {
        // Preserve the original write error.
      }
    }
    throw error;
  }
}

async function resolveTextPath(projectPath: string, input: string, extensions = TEXT_EXTENSIONS): Promise<string> {
  const resolved = await resolveProjectPath(projectPath, input);
  if (!extensions.has(path.extname(resolved.absolute).toLowerCase())) throw new Error(`Unsupported text resource extension '${path.extname(resolved.absolute)}'.`);
  return resolved.absolute;
}
/** Unicode mode rejects escapes that other regex dialects allow, such as \- and \". */
function compilePattern(pattern: string, flags: string): RegExp {
  try { return new RegExp(pattern, `${flags}u`); } catch { return new RegExp(pattern, flags); }
}
/** The part of a long line around `index`: every match repeats its line, and generated data can be one line. */
function excerpt(text: string, index: number): string {
  if (text.length <= MAX_MATCH_CHARS) return text;
  const start = Math.max(0, Math.min(index - MAX_MATCH_CHARS / 4, text.length - MAX_MATCH_CHARS));
  const end = start + MAX_MATCH_CHARS;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}
function toResPath(projectPath: string, file: string): string { return `res://${path.relative(path.resolve(projectPath), file).split(path.sep).join("/")}`; }
function sha(value: Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function lineOffsets(text: string): number[] { const out = [0]; for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1); return out; }
function pointOffset(text: string, offsets: number[], line: number, column: number): number { if (line < 1 || line > offsets.length) throw new Error(`Line ${line} is outside the file.`); const start = offsets[line - 1]; const end = line < offsets.length ? offsets[line] - 1 : text.length; const result = start + column - 1; if (result < start || result > end) throw new Error(`Column ${column} is outside line ${line}.`); return result; }
/**
 * Finds the project's sources in one walk. GDScript follows Godot's own scan, which skips dot names,
 * .gdignore folders, and nested projects; a .NET build only skips the dot names.
 */
async function listSources(root: string): Promise<{ gdscript: string[]; csharp: number; csproj: number }> {
  const found = { gdscript: [] as string[], csharp: 0, csproj: 0 };
  const seen = new Set<string>();
  const realRoot = await fs.realpath(root);
  const insideRoot = (candidate: string) => candidate === realRoot || candidate.startsWith(realRoot + path.sep);
  async function walk(dir: string, parentIgnored: boolean) {
    const real = await fs.realpath(dir);
    if (!insideRoot(real)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const ignored = parentIgnored
      || (dir !== root && entries.some((entry) => entry.name === ".gdignore" || entry.name === "project.godot"));
    const visit = `${ignored}:${real}`;
    if (seen.has(visit)) return;
    seen.add(visit);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      let kind: { isDirectory(): boolean; isFile(): boolean } = entry;
      if (entry.isSymbolicLink()) {
        try {
          if (!insideRoot(await fs.realpath(full))) continue;
          kind = await fs.stat(full);
        } catch {
          continue;
        }
      }
      if (kind.isDirectory()) {
        await walk(full, ignored);
      } else if (kind.isFile()) {
        const extension = path.extname(entry.name);
        if (extension === ".gd" && !ignored) found.gdscript.push(full);
        else if (extension === ".cs") found.csharp += 1;
        else if (extension === ".csproj") found.csproj += 1;
      }
    }
  }
  await walk(root, false);
  found.gdscript.sort();
  return found;
}
function fileError(error: unknown, projectPath: string) { const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? "RESOURCE_NOT_FOUND" : "INVALID_ARGUMENT"; return err(code, error instanceof Error ? error.message : String(error), { source: "filesystem", projectPath }); }
