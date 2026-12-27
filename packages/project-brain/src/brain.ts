import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveProjectPath } from "@gvibe/safety";
import { detectGodotProject, type GodotAutoload, type GodotProjectDetection } from "./detect.js";
import { analyzeScripts, type ScriptHeuristics } from "./heuristics.js";
import { buildKnowledgeBase } from "./knowledge-builder.js";
import {
  atomicWriteFile,
  KNOWLEDGE_SCHEMA_VERSION,
  type KnowledgeBase,
  type KnowledgeManifest,
  markBrainClean,
  withoutDirt,
  readKnowledgeBase,
  withKnowledgeProjectLock,
  writeKnowledgeBase,
} from "./knowledge.js";
import { scanProject, type ProjectScan } from "./scan.js";
import {
  DEFAULT_CONVENTIONS_MD,
  modulesInKnowledgeIndex,
  renderBrainMarkdown,
  renderClaudeContextMarkdown,
  renderKnowledgeIndexMarkdown,
} from "./templates.js";
import { isUid, uidPathsSavedAt } from "./uids.js";

export interface Brain {
  generatedAt: number;
  identity: {
    projectPath: string;
    isGodotProject: boolean;
    projectName?: string;
  };
  engine: {
    configVersion?: number;
    versionHint?: string;
    mainScene?: string;
    features: string[];
    renderer?: string;
    viewport?: { width?: number; height?: number };
    autoloads: GodotAutoload[];
    inputActions: string[];
    usesDotnet: boolean;
  };
  assets: ProjectScan;
  architecture: ScriptHeuristics;
}

export interface BrainGenerationOptions {
  projectPath: string;
  write?: boolean;
  maxFiles?: number;
}

export interface BrainGenerationResult {
  brain: Brain;
  knowledgeBase: KnowledgeBase;
  written: string[];
}

export type BrainFreshnessReason = "current" | "absent" | "dirty" | "changed" | "incomplete";

export interface EnsureBrainCurrentOptions {
  maxFiles?: number;
}

export interface EnsureBrainCurrentResult {
  knowledgeBase: KnowledgeBase;
  written: string[];
  refreshed: boolean;
  reason: BrainFreshnessReason;
}

export interface BrainFreshnessStatus {
  exists: boolean;
  stale: boolean;
  reason: BrainFreshnessReason;
  ageMs?: number;
}

interface BrainFreshnessInspection {
  status: BrainFreshnessStatus;
  knowledgeBase: KnowledgeBase | null;
  maxFiles?: number;
  scan?: ProjectScan;
}

export async function buildBrain(projectPath: string, opts: { maxFiles?: number } = {}): Promise<Brain> {
  const [detection, scan] = await Promise.all([
    detectGodotProject(projectPath),
    scanProject(projectPath, { maxFiles: opts.maxFiles }),
  ]);
  return buildBrainFromScan(projectPath, detection, scan);
}

export async function generateBrain(opts: BrainGenerationOptions): Promise<BrainGenerationResult> {
  if (opts.write === false) return generateBrainUnlocked(opts);
  return withKnowledgeProjectLock(opts.projectPath, () => generateBrainUnlocked(opts));
}

/** Checks that wait for the lock and have not looked at the project yet, so later callers can share them. */
const waitingChecks = new Map<string, Promise<EnsureBrainCurrentResult>>();

/** The result is shared between callers that ask at the same time; treat it as read-only. */
export function ensureBrainCurrent(
  projectPath: string,
  opts: EnsureBrainCurrentOptions = {},
): Promise<EnsureBrainCurrentResult> {
  const key = `${path.resolve(projectPath)}\0${opts.maxFiles ?? ""}`;
  const waiting = waitingChecks.get(key);
  if (waiting) return waiting;
  const check = withKnowledgeProjectLock(projectPath, () => {
    waitingChecks.delete(key);
    return ensureBrainCurrentUnlocked(projectPath, opts);
  }).catch((error: unknown) => {
    if (waitingChecks.get(key) === check) waitingChecks.delete(key);
    throw error;
  });
  waitingChecks.set(key, check);
  return check;
}

export async function inspectBrainFreshness(
  projectPath: string,
  opts: EnsureBrainCurrentOptions = {},
): Promise<BrainFreshnessStatus> {
  return (await inspectBrainFreshnessUnlocked(projectPath, opts)).status;
}

/** Reads only the small files of the last saved map, whose graph can be tens of megabytes. Throws without one. */
export async function readKnowledgeOverview(
  projectPath: string,
  moduleLimit: number,
): Promise<{ manifest: KnowledgeManifest; modules: string[] }> {
  const [manifestRaw, index] = await Promise.all(["manifest.json", "index.md"].map(async (name) =>
    fs.readFile((await resolveProjectPath(projectPath, `.godot-vibe/brain/${name}`)).absolute, "utf8")));
  const manifest = JSON.parse(manifestRaw) as KnowledgeManifest;
  if (manifest.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION) throw new Error("the saved project map has another schema version");
  return { manifest, modules: modulesInKnowledgeIndex(index, moduleLimit) };
}

async function generateBrainUnlocked(opts: BrainGenerationOptions): Promise<BrainGenerationResult> {
  const [detection, scan] = await Promise.all([
    detectGodotProject(opts.projectPath),
    scanProject(opts.projectPath, { maxFiles: opts.maxFiles }),
  ]);
  return generateBrainFromScan(opts, detection, scan);
}

async function ensureBrainCurrentUnlocked(
  projectPath: string,
  opts: EnsureBrainCurrentOptions,
): Promise<EnsureBrainCurrentResult> {
  const inspected = await inspectBrainFreshnessUnlocked(projectPath, opts);
  if (!inspected.knowledgeBase) return refresh(projectPath, inspected.maxFiles, "absent");
  if (inspected.status.reason === "dirty" && inspected.scan) {
    // Something changed through our tools, but no source of the map did.
    const knowledgeBase = await markBrainClean(projectPath, inspected.knowledgeBase);
    return { knowledgeBase, written: [], refreshed: false, reason: "current" };
  }
  if (inspected.status.reason === "changed") {
    const detection = await detectGodotProject(projectPath);
    const generated = await generateBrainFromScan(
      { projectPath, write: true, maxFiles: inspected.maxFiles },
      detection,
      inspected.scan!,
    );
    return { ...generated, refreshed: true, reason: "changed" };
  }
  if (inspected.status.reason !== "current") {
    return refresh(projectPath, inspected.maxFiles, inspected.status.reason);
  }
  return {
    knowledgeBase: inspected.knowledgeBase,
    written: [],
    refreshed: false,
    reason: "current",
  };
}

async function inspectBrainFreshnessUnlocked(
  projectPath: string,
  opts: EnsureBrainCurrentOptions,
): Promise<BrainFreshnessInspection> {
  const knowledgeBase = await readKnowledgeBase(projectPath);
  if (!knowledgeBase) {
    return {
      status: { exists: false, stale: false, reason: "absent" },
      knowledgeBase: null,
      maxFiles: opts.maxFiles,
    };
  }
  const maxFiles = opts.maxFiles ?? knowledgeBase.manifest.coverage.cap;
  const ageMs = Date.now() - knowledgeBase.manifest.generatedAt;
  const stale = (reason: Exclude<BrainFreshnessReason, "current" | "absent">): BrainFreshnessInspection => ({
    status: { exists: true, stale: true, reason, ageMs },
    knowledgeBase,
    maxFiles,
  });
  if (!(await generatedFilesAreCurrent(projectPath, knowledgeBase))) return stale("incomplete");
  const scan = await scanProject(projectPath, { maxFiles });
  if (
    scan.coverage.sourceFingerprint !== knowledgeBase.manifest.fingerprint.source
    || (namesUnknownUids(knowledgeBase) && await uidPathsSavedAt(projectPath) > knowledgeBase.manifest.generatedAt)
  ) {
    return { ...stale("changed"), scan };
  }
  if (knowledgeBase.manifest.dirty.value) return { ...stale("dirty"), scan };
  return {
    status: { exists: true, stale: false, reason: "current", ageMs },
    knowledgeBase,
    maxFiles,
    scan,
  };
}

async function buildBrainFromScan(
  projectPath: string,
  detection: GodotProjectDetection,
  scan: ProjectScan,
): Promise<Brain> {
  const architecture = await analyzeScripts(projectPath, scan.scripts, detection.autoloads.map(({ name }) => name));
  return {
    generatedAt: Date.now(),
    identity: {
      projectPath,
      isGodotProject: detection.isGodotProject,
      projectName: detection.projectName,
    },
    engine: {
      configVersion: detection.configVersion,
      versionHint: detection.features.find((feature) => /^\d+\.\d+/.test(feature)),
      mainScene: detection.mainScene,
      features: detection.features,
      renderer: detection.renderer,
      viewport: detection.viewport,
      autoloads: detection.autoloads,
      inputActions: detection.inputActions,
      usesDotnet: detection.usesDotnet,
    },
    assets: scan,
    architecture,
  };
}

async function generateBrainFromScan(
  opts: BrainGenerationOptions,
  detection: GodotProjectDetection,
  scan: ProjectScan,
): Promise<BrainGenerationResult> {
  const brain = await buildBrainFromScan(opts.projectPath, detection, scan);
  const { knowledgeBase, serialized } = await buildKnowledgeBase(opts.projectPath, brain, scan);
  const written: string[] = [];
  if (opts.write ?? true) {
    const [
      directory,
      projectPath,
      overviewPath,
      contextPath,
      conventionsPath,
    ] = await Promise.all([
      resolveProjectPath(opts.projectPath, ".godot-vibe/brain").then(({ absolute }) => absolute),
      resolveProjectPath(opts.projectPath, ".godot-vibe/brain/project.json").then(({ absolute }) => absolute),
      resolveProjectPath(opts.projectPath, ".godot-vibe/brain/overview.md").then(({ absolute }) => absolute),
      resolveProjectPath(opts.projectPath, ".godot-vibe/brain/agent-context.md").then(({ absolute }) => absolute),
      resolveProjectPath(opts.projectPath, ".godot-vibe/conventions.md").then(({ absolute }) => absolute),
    ]);
    await fs.mkdir(directory, { recursive: true });
    await Promise.all([
      atomicWriteFile(projectPath, `${JSON.stringify(brain)}\n`),
      atomicWriteFile(overviewPath, renderBrainMarkdown(brain, knowledgeBase.manifest)),
      atomicWriteFile(contextPath, renderClaudeContextMarkdown(brain, knowledgeBase.manifest)),
    ]);
    written.push(projectPath, overviewPath, contextPath);
    written.push(...await writeKnowledgeBase(opts.projectPath, knowledgeBase, renderKnowledgeIndexMarkdown(knowledgeBase), serialized));
    if (!(await fileExists(conventionsPath))) {
      await atomicWriteFile(conventionsPath, DEFAULT_CONVENTIONS_MD);
      written.push(conventionsPath);
    }
  }
  return { brain, knowledgeBase, written };
}

async function refresh(
  projectPath: string,
  maxFiles: number | undefined,
  reason: Exclude<BrainFreshnessReason, "current" | "changed">,
): Promise<EnsureBrainCurrentResult> {
  const generated = await generateBrainUnlocked({ projectPath, write: true, maxFiles });
  return { ...generated, refreshed: true, reason };
}

/** Such a map was generated before Godot saved the ids of the project's resources. */
function namesUnknownUids(knowledgeBase: KnowledgeBase): boolean {
  return knowledgeBase.entities.some((entity) => isUid(entity.path ?? "")
    || (entity.kind === "project" && entity.facts.some(({ value }) => typeof value === "string" && isUid(value))));
}

async function generatedFilesAreCurrent(projectPath: string, knowledgeBase: KnowledgeBase): Promise<boolean> {
  try {
    const [indexPath, generatedProjectPath] = await Promise.all([
      resolveProjectPath(projectPath, ".godot-vibe/brain/index.md").then(({ absolute }) => absolute),
      resolveProjectPath(projectPath, ".godot-vibe/brain/project.json").then(({ absolute }) => absolute),
    ]);
    const index = await fs.readFile(indexPath, "utf8");
    await fs.access(generatedProjectPath);
    return index === renderKnowledgeIndexMarkdown(withoutDirt(knowledgeBase));
  } catch {
    return false;
  }
}

async function fileExists(value: string): Promise<boolean> {
  try {
    await fs.access(value);
    return true;
  } catch {
    return false;
  }
}
