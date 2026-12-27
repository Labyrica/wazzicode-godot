import { describe, expect, it } from "vitest";
import {
  attachErrorMessage,
  mapErrorMessage,
  screenshotErrorMessage,
} from "./errorMessages";

describe("mapErrorMessage", () => {
  it("names the CLI and the PATH trap when the binary can't be found", () => {
    for (const raw of [
      "spawn claude ENOENT",
      "No such file or directory (os error 2)",
      "program not found",
      "The system cannot find the path specified. (os error 3)",
    ]) {
      const msg = mapErrorMessage(raw, "claude");
      expect(msg).toContain("Claude Code CLI wasn't found");
      expect(msg).toContain("not visible to desktop apps");
    }
    expect(mapErrorMessage("spawn codex ENOENT", "codex")).toContain(
      "ChatGPT Codex CLI wasn't found",
    );
  });

  it("does not blame the CLI for a full or read-only disk", () => {
    for (const raw of [
      "No space left on device (os error 28)",
      "Read-only file system (os error 30)",
    ]) {
      expect(mapErrorMessage(raw, "claude")).toBeNull();
    }
  });

  it("still reports an expired session as an auth problem", () => {
    expect(mapErrorMessage("401 Unauthorized", "claude")).toContain("Re-pair");
  });
});

describe("attachErrorMessage", () => {
  it("names the file without the folders around it", () => {
    for (const path of ["/Users/me/Art/level.psd", "C:\\Users\\me\\level.psd"]) {
      expect(
        attachErrorMessage(`"${path}" is 312 MB — over the 200 MB limit`),
      ).toBe('Nothing was attached: "level.psd" is 312 MB — over the 200 MB limit');
    }
    expect(attachErrorMessage("paste task failed")).toBe(
      "Nothing was attached: paste task failed",
    );
  });
});

describe("screenshotErrorMessage", () => {
  it("turns Godot capture failures into actionable guidance", () => {
    expect(screenshotErrorMessage("CAPTURE_UNAVAILABLE", "3d")).toBe(
      "Open the 3D workspace in the Godot editor, then try again.",
    );
  });

  it("keeps bridge recovery messages", () => {
    expect(screenshotErrorMessage("GODOT_RELOADING", "2d")).toContain(
      "restarting",
    );
  });
});
