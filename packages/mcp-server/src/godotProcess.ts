import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export const MAX_CAPTURED_BYTES = 96 * 1024;
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = MAX_CAPTURED_BYTES - HEAD_BYTES;
const MAX_LINE_CHARS = 64 * 1024;
const ANSI_SEQUENCE = /\u001b\[[0-9;]*m/g;

export interface GodotProcessOptions {
  cwd: string;
  timeoutMs: number;
  /** Stops the process when the client cancels the call that started it. */
  signal?: AbortSignal;
  /** Receives every output line without color codes, including those the captured output omits. */
  onLine?: (line: string) => void;
}

export interface GodotProcessResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  output: string;
  outputBytes: number;
  outputTruncated: boolean;
}

/** Runs one headless Godot helper process with bounded time and captured output. */
export function runGodotProcess(
  command: string,
  args: string[],
  { cwd, timeoutMs, signal, onLine }: GodotProcessOptions,
): Promise<GodotProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // The addon also loads in a headless import. Without this it could publish its own bridge
      // over the live editor's and answer other agents' calls until the import exits.
      env: { ...process.env, GODOT_VIBE_OS_NO_BRIDGE: "1" },
    });
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let outputBytes = 0;
    let timedOut = false;
    let settled = false;
    let hardKillTimer: NodeJS.Timeout | undefined;

    const append = (chunk: Buffer | string) => {
      let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += bytes.byteLength;
      if (head.byteLength < HEAD_BYTES) {
        const take = Math.min(HEAD_BYTES - head.byteLength, bytes.byteLength);
        head = Buffer.concat([head, bytes.subarray(0, take)]);
        bytes = bytes.subarray(take);
      }
      if (bytes.byteLength > 0) {
        tail = Buffer.concat([tail, bytes]);
        if (tail.byteLength > TAIL_BYTES) tail = tail.subarray(tail.byteLength - TAIL_BYTES);
      }
    };

    const listen = (stream: NodeJS.ReadableStream) => {
      const decoder = new StringDecoder("utf8");
      let partial = "";
      const emit = (text: string) => {
        const lines = (partial + text).split("\n");
        partial = lines.pop() ?? "";
        if (partial.length > MAX_LINE_CHARS) {
          lines.push(partial);
          partial = "";
        }
        for (const line of lines) onLine?.(line.replace(/\r$/, "").replace(ANSI_SEQUENCE, ""));
      };
      stream.on("data", (chunk: Buffer) => {
        append(chunk);
        if (onLine) emit(decoder.write(chunk));
      });
      stream.on("end", () => {
        const rest = partial + decoder.end();
        partial = "";
        if (rest) emit(`${rest}\n`);
      });
    };

    const terminate = () => {
      child.kill("SIGTERM");
      hardKillTimer ??= setTimeout(() => child.kill("SIGKILL"), 1_000);
    };

    const finish = (exitCode: number | null, exitSignal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      signal?.removeEventListener("abort", terminate);
      const storedBytes = head.byteLength + tail.byteLength;
      const outputTruncated = outputBytes > storedBytes;
      const omitted = outputBytes - storedBytes;
      const output = outputTruncated
        ? `${head.toString("utf8")}\n... ${omitted} output bytes omitted ...\n${tail.toString("utf8")}`
        : Buffer.concat([head, tail]).toString("utf8");
      resolve({ exitCode, signal: exitSignal, timedOut, output, outputBytes, outputTruncated });
    };

    listen(child.stdout);
    listen(child.stderr);
    child.once("error", (error) => {
      append(error.message);
      onLine?.(error.message);
      finish(127, null);
    });
    child.once("close", (code, exitSignal) => finish(code, exitSignal));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    signal?.addEventListener("abort", terminate, { once: true });
    if (signal?.aborted) terminate();
  });
}
