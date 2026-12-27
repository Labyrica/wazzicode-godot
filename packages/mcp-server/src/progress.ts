import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { ProgressReporter, ProgressUpdate, ToolContext } from "./registry.js";

type ToolExtra = Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "_meta" | "sendNotification" | "signal">;

const KEEP_ALIVE_MS = 15_000;

/** The progress channel of one in-flight call. It must be stopped when the call ends. */
export interface CallProgress {
  report: ProgressReporter;
  stop: () => void;
}

/**
 * MCP progress is opt-in: a client that wants updates sends a progressToken with the call.
 * Without one, notifications/progress is not allowed, so this returns undefined and every
 * reportProgress call becomes a no-op.
 *
 * Claude Code aborts a call that stays silent for too long, which a large import or a wait for
 * another writer can do legitimately, so the last update is repeated while nothing new happens.
 */
export function createProgressReporter(extra: ToolExtra): CallProgress | undefined {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let last: ProgressUpdate = { progress: 0 };
  let sent = Number.NEGATIVE_INFINITY;
  const report = (update: ProgressUpdate) => {
    if (extra.signal.aborted) return; // The client has dropped the token and would report an error.
    last = update;
    // The protocol requires every value to be higher than the one before it.
    sent = update.progress > sent ? update.progress : sent + 0.001;
    void extra
      .sendNotification({ method: "notifications/progress", params: { progressToken, ...update, progress: sent } })
      .catch(() => {
        // A dropped progress notification must never fail the tool call it describes.
      });
  };
  const keepAlive = setInterval(() => report(last), KEEP_ALIVE_MS);
  keepAlive.unref();
  return { report, stop: () => clearInterval(keepAlive) };
}

export function reportProgress(
  ctx: ToolContext,
  progress: number,
  message: string,
  total?: number,
): void {
  ctx.progress?.({ progress, message, ...(total === undefined ? {} : { total }) });
}
