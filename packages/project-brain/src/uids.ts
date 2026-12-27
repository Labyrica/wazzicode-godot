import { promises as fs } from "node:fs";
import { resolveProjectPath } from "@gvibe/safety";

const UID_CACHE = ".godot/uid_cache.bin";
const UID_DIGITS = "abcdefghijklmnopqrstuvwxy012345678";

export function isUid(resourcePath: string): boolean {
  return resourcePath.startsWith("uid://");
}

/**
 * The path behind every `uid://` id, as the editor last saved it. Empty until Godot has imported the project.
 * The file holds a count, then per resource a 64-bit id, the length of its path and the path (ResourceUID::save_to_cache).
 */
export async function readUidPaths(projectPath: string): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  let cache: Buffer;
  try {
    cache = await fs.readFile((await resolveProjectPath(projectPath, UID_CACHE)).absolute);
  } catch {
    return paths;
  }
  for (let offset = 4; offset + 12 <= cache.length;) {
    const end = offset + 12 + cache.readUInt32LE(offset + 8);
    paths.set(uidText(cache.readBigUInt64LE(offset)), cache.toString("utf8", offset + 12, end));
    offset = end;
  }
  return paths;
}

export async function uidPathsSavedAt(projectPath: string): Promise<number> {
  try {
    return (await fs.stat((await resolveProjectPath(projectPath, UID_CACHE)).absolute)).mtimeMs;
  } catch {
    return 0;
  }
}

function uidText(id: bigint): string {
  let digits = "";
  for (let rest = id; rest > 0n; rest /= 34n) digits = UID_DIGITS[Number(rest % 34n)] + digits;
  return `uid://${digits || UID_DIGITS[0]}`;
}
