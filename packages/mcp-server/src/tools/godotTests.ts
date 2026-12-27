import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { TestRunResult } from "@gvibe/core";
import { resolveProjectPath } from "@gvibe/safety";
import type { ToolDef } from "../registry.js";
import { reportProgress } from "../progress.js";
import { err, ok } from "./_helpers.js";
import { resolveGodotBinary } from "../godotBinary.js";
import { MAX_CAPTURED_BYTES, runGodotProcess } from "../godotProcess.js";

const RUNNER_PATH = "res://tests/run_tests.gd";

const TestRunShape = {
  godotBinary: z.string().optional().describe("Godot executable. Defaults to GODOT_BIN, then PATH, then the standard install location for this platform (e.g. /Applications/Godot.app on macOS)."),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
};

export const godotTestRun: ToolDef<typeof TestRunShape, TestRunResult> = {
  name: "godot_test_run",
  description: "Runs a real project-owned GDScript test runner in a bounded headless Godot process and reports its observed exit result.",
  requires: ["filesystem"],
  exclusive: true,
  inputShape: TestRunShape,
  async run(args, ctx) {
    try {
      const projectPath = await fs.realpath(path.resolve(ctx.projectPath));
      const runner = await resolveProjectPath(projectPath, RUNNER_PATH);
      const runnerStat = await fs.stat(runner.absolute);
      if (!runnerStat.isFile()) {
        return err("INVALID_ARGUMENT", "The project test runner must be a regular file.", {
          source: "filesystem",
          projectPath,
        });
      }

      const runnerPath = `res://${runner.relative.split(path.sep).join("/")}`;
      const binary = resolveGodotBinary(args.godotBinary);
      const timeoutMs = args.timeoutMs ?? 120_000;
      const commandArgs = ["--headless", "--path", projectPath, "--script", runner.absolute];
      const startedAt = Date.now();
      reportProgress(ctx, 0, `Running ${runnerPath} in a bounded headless Godot process…`, 1);
      // Godot exits 0 on macOS when it cannot load the script it was asked to run.
      let runnerLoaded = true;
      let scriptErrors = 0;
      const processResult = await runGodotProcess(binary, commandArgs, {
        cwd: projectPath,
        timeoutMs,
        signal: ctx.signal,
        onLine: (line) => {
          if (line.includes(`Failed to load script "${runnerPath}"`)) runnerLoaded = false;
          if (line.startsWith("SCRIPT ERROR: ")) scriptErrors += 1;
        },
      });
      const durationMs = Date.now() - startedAt;
      reportProgress(ctx, 1, "Test runner exited; summarizing its observed result…", 1);
      const verdict = processResult.timedOut
        ? "timeout" as const
        : processResult.exitCode === 0 && runnerLoaded
          ? "pass" as const
          : "fail" as const;
      const result: TestRunResult = {
        verdict,
        runnerPath,
        command: `${binary} --headless --path <project> --script ${runnerPath}`,
        exitCode: processResult.exitCode,
        signal: processResult.signal,
        timedOut: processResult.timedOut,
        durationMs,
        output: processResult.output,
        outputBytes: processResult.outputBytes,
        outputTruncated: processResult.outputTruncated,
      };
      return ok(result, { source: "filesystem", durationMs, projectPath }, [
        ...(verdict === "fail" ? [runnerLoaded
          ? `Project tests failed with exit code ${processResult.exitCode ?? "unknown"}.`
          : `Godot could not load ${runnerPath}, so no test ran.`] : []),
        ...(verdict === "pass" && scriptErrors > 0 ? [`The runner exited 0, but Godot printed ${scriptErrors} script error(s); check that no test was skipped.`] : []),
        ...(verdict === "timeout" ? [`Project tests exceeded the ${timeoutMs} ms timeout and were terminated.`] : []),
        ...(processResult.outputTruncated ? [`Test output was clipped after ${MAX_CAPTURED_BYTES} captured bytes.`] : []),
      ]);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "RESOURCE_NOT_FOUND"
        : "INVALID_ARGUMENT";
      return err(code, error instanceof Error ? error.message : String(error), {
        source: "filesystem",
        projectPath: ctx.projectPath,
      });
    }
  },
};
