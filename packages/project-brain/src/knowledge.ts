import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { acquireFilesystemLock, type ProjectWriteLockOptions, resolveProjectPath } from "@gvibe/safety";

export const KNOWLEDGE_SCHEMA_VERSION = 2 as const;
export const DEFAULT_KNOWLEDGE_SCAN_CAP = 25_000;

export type KnowledgeEntityKind =
  | "project"
  | "addon"
  | "scene"
  | "resource"
  | "script"
  | "class"
  | "module"
  | "shader";

export type KnowledgeRelationKind = "contains" | "declares" | "extends" | "references" | "instantiates";
export type KnowledgeScope = "project" | "first-party" | "addon" | "external";
export type KnowledgeSourceKind =
  | "filesystem"
  | "project-settings"
  | "gdscript-text"
  | "godot-resource"
  | "csharp-text"
  | "derived";
export type KnowledgeFactValue = string | number | boolean | string[];

export interface KnowledgeProvenance {
  source: KnowledgeSourceKind;
  path: string;
  line?: number;
  evidence?: string;
  heuristic?: boolean;
}

export interface KnowledgeFact {
  key: string;
  value: KnowledgeFactValue;
  provenance: KnowledgeProvenance;
  observedAt: number;
  confidence?: number;
}

export interface KnowledgeEntity {
  id: string;
  kind: KnowledgeEntityKind;
  name: string;
  path?: string;
  scope: KnowledgeScope;
  facts: KnowledgeFact[];
}

export interface KnowledgeRelation {
  id: string;
  kind: KnowledgeRelationKind;
  from: string;
  to: string;
  provenance: KnowledgeProvenance;
  observedAt: number;
  confidence?: number;
}

export interface KnowledgeScanError {
  path: string;
  message: string;
}

export interface KnowledgeScopeCoverage {
  root: "res://" | "res://addons";
  discovered: number;
  scanned: number;
  scripts: number;
}

export interface KnowledgeManifest {
  schemaVersion: typeof KNOWLEDGE_SCHEMA_VERSION;
  generatedAt: number;
  project: {
    id: string;
    path: ".";
    name: string;
    isGodotProject: boolean;
  };
  coverage: {
    cap: number;
    discovered: number;
    scanned: number;
    complete: boolean;
    truncated: boolean;
    errors: KnowledgeScanError[];
    counts: {
      files: number;
      firstPartyScripts: number;
      addonScripts: number;
      scenes: number;
      resources: number;
      shaders: number;
      entities: number;
      relations: number;
    };
    scopes: {
      firstParty: KnowledgeScopeCoverage;
      addons: KnowledgeScopeCoverage;
    };
  };
  fingerprint: {
    algorithm: "sha256";
    source: string;
    content: string;
  };
  dirty: {
    value: boolean;
    reasons: KnowledgeDirtyReason[];
  };
}

export interface KnowledgeDirtyReason {
  at: number;
  change: string;
}

export interface KnowledgeBase {
  manifest: KnowledgeManifest;
  entities: KnowledgeEntity[];
  relations: KnowledgeRelation[];
}

export interface BrainQueryOptions {
  query: string;
  kinds?: KnowledgeEntityKind[];
  limit?: number;
}

export interface BrainQueryNeighbor {
  relation: KnowledgeRelation;
  direction: "incoming" | "outgoing";
  entity: KnowledgeEntity;
}

export interface BrainQueryMatch {
  entity: KnowledgeEntity;
  score: number;
  /** The most relevant of its relations, those of a class and of its script taken together. */
  neighbors: BrainQueryNeighbor[];
  neighborCount: number;
}

export interface BrainQueryResult {
  query: string;
  generatedAt: number;
  /** "relations": the graph answered, and nothing else matches. "text": the closest names and declarations. */
  matchedBy: "relations" | "text";
  /** How many entities match without the limit. */
  total: number;
  matches: BrainQueryMatch[];
}

export type KnowledgeLockOptions = Pick<ProjectWriteLockOptions, "timeoutMs" | "staleMs" | "pollMs">;

interface RankedEntity {
  entity: KnowledgeEntity;
  score: number;
  /** The relation that makes the entity an answer. */
  via?: KnowledgeRelation;
}

interface QueryScoringContext {
  tokens: string[];
  /** `tokens` without the words for a kind of entity, unless there are no others. */
  subjectTokens: string[];
  rawQuery: string;
  naturalQuestion: boolean;
  addonIntent: boolean;
  editorIntent: boolean;
  runtimeIntent: boolean;
  testIntent: boolean;
  consumerIntent: boolean;
  kindIntents: Set<KnowledgeEntityKind>;
}

const operationQueues = new Map<string, Promise<void>>();

export function knowledgeDirectory(projectPath: string): string {
  return path.join(projectPath, ".godot-vibe", "brain");
}

export async function readKnowledgeBase(projectPath: string): Promise<KnowledgeBase | null> {
  let directory: string;
  try {
    directory = (await resolveProjectPath(projectPath, ".godot-vibe/brain")).absolute;
  } catch {
    return null;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await readKnowledgeBaseOnce(directory);
    if (result) return result;
  }
  return null;
}

export async function queryBrain(projectPath: string, opts: BrainQueryOptions): Promise<BrainQueryResult> {
  const brain = await readKnowledgeBase(projectPath);
  return brain
    ? queryKnowledgeBase(brain, opts)
    : { query: opts.query, generatedAt: 0, matchedBy: "text", total: 0, matches: [] };
}

/** `queryBrain` for a caller that has already loaded the map. */
export function queryKnowledgeBase(brain: KnowledgeBase, opts: BrainQueryOptions): BrainQueryResult {
  const allowedKinds = opts.kinds ? new Set(opts.kinds) : null;
  const byId = new Map(brain.entities.map((entity) => [entity.id, entity]));
  // Scenes refer to a script by its file, other scripts by the class it declares: to a reader they are one thing.
  const counterparts = new Map<string, string[]>();
  for (const { kind, from, to } of brain.relations) {
    if (kind !== "declares") continue;
    addToList(counterparts, from, to);
    addToList(counterparts, to, from);
  }
  const scoring = queryScoringContext(opts.query, allowedKinds);
  const related = relationQueryMatches(brain, opts.query, allowedKinds, byId, counterparts);
  const ranked = related ?? withoutWeakMatches(suppressDuplicateScripts(rankEntities(brain, allowedKinds, scoring)));
  const shown = ranked.slice(0, clampLimit(opts.limit, related ? 20 : 6));

  const ownerIds = new Map(shown.map(({ entity }) => [entity.id, [entity.id]]));
  for (const { entity } of shown) {
    for (const id of counterparts.get(entity.id) ?? []) addToList(ownerIds, id, entity.id);
  }
  const neighborsByEntity = new Map<string, BrainQueryNeighbor[]>();
  for (const relation of brain.relations) {
    if (relation.kind === "declares") continue;
    for (const id of ownerIds.get(relation.from) ?? []) {
      addToList(neighborsByEntity, id, { relation, direction: "outgoing", entity: byId.get(relation.to)! });
    }
    // The folder an entity is in shows in its path.
    if (relation.kind === "contains") continue;
    for (const id of ownerIds.get(relation.to) ?? []) {
      addToList(neighborsByEntity, id, { relation, direction: "incoming", entity: byId.get(relation.from)! });
    }
  }
  return {
    query: opts.query,
    generatedAt: brain.manifest.generatedAt,
    matchedBy: related ? "relations" : "text",
    total: ranked.length,
    matches: shown.map(({ entity, score, via }) => {
      const neighbors = neighborsByEntity.get(entity.id) ?? [];
      return {
        entity,
        score,
        neighbors: neighbors
          .map((neighbor) => ({
            neighbor,
            relevance: neighbor.relation === via ? Infinity : neighborRelevance(neighbor.entity, neighbor.relation, scoring),
          }))
          .sort((left, right) => right.relevance - left.relevance
            || left.neighbor.relation.id.localeCompare(right.neighbor.relation.id))
          .slice(0, 20)
          .map(({ neighbor }) => neighbor),
        neighborCount: neighbors.length,
      };
    }),
  };
}

function rankEntities(
  brain: KnowledgeBase,
  allowedKinds: Set<KnowledgeEntityKind> | null,
  scoring: QueryScoringContext,
): RankedEntity[] {
  const ownership = graphOwnershipScores(brain, scoring);
  return brain.entities
    .filter((entity) => !allowedKinds || allowedKinds.has(entity.kind))
    .map((entity) => ({ entity, score: lexicalScore(entity, scoring) + (ownership.get(entity.id) ?? 0) }))
    .filter((entry) => entry.score > 0)
    .sort(compareRanked);
}

/** Next to a good answer, entities that share a word with the question by chance only cost the reader time. */
function withoutWeakMatches(ranked: RankedEntity[]): RankedEntity[] {
  return ranked.filter(({ score }) => score * 4 >= ranked[0].score);
}

/** A class carries everything the map knows about its script. */
function suppressDuplicateScripts(ranked: RankedEntity[]): RankedEntity[] {
  const classPaths = new Set(ranked.filter(({ entity }) => entity.kind === "class").map(({ entity }) => entity.path));
  return ranked.filter(({ entity }) => entity.kind !== "script" || !classPaths.has(entity.path));
}

export async function markBrainDirty(projectPath: string, change: string): Promise<KnowledgeManifest | null> {
  return withKnowledgeProjectLock(projectPath, async () => {
    const manifestPath = (await resolveProjectPath(projectPath, ".godot-vibe/brain/manifest.json")).absolute;
    let manifest: KnowledgeManifest;
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as KnowledgeManifest;
    } catch {
      return null;
    }
    manifest.dirty = {
      value: true,
      reasons: [...manifest.dirty.reasons, {
        at: Date.now(),
        change: change.trim() || "unspecified project change",
      }].slice(-100),
    };
    await atomicWriteFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  });
}

/** For a holder of the knowledge lock that has just checked the map against the project's files. */
export async function markBrainClean(projectPath: string, brain: KnowledgeBase): Promise<KnowledgeBase> {
  const clean = withoutDirt(brain);
  const manifestPath = (await resolveProjectPath(projectPath, ".godot-vibe/brain/manifest.json")).absolute;
  await atomicWriteFile(manifestPath, `${JSON.stringify(clean.manifest, null, 2)}\n`);
  return clean;
}

export function withoutDirt(brain: KnowledgeBase): KnowledgeBase {
  return { ...brain, manifest: { ...brain.manifest, dirty: { value: false, reasons: [] } } };
}

export async function withKnowledgeProjectLock<T>(
  projectPath: string,
  operation: () => Promise<T>,
  opts: KnowledgeLockOptions = {},
): Promise<T> {
  const key = path.resolve(projectPath);
  const prior = operationQueues.get(key) ?? Promise.resolve();
  let releaseQueue = (): void => undefined;
  const current = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const queued = prior.catch(() => undefined).then(() => current);
  operationQueues.set(key, queued);
  await prior.catch(() => undefined);
  let releaseFilesystem: (() => Promise<void>) | undefined;
  try {
    releaseFilesystem = await acquireFilesystemLock(key, "brain.lock", { ...opts, operation: "project map" });
    return await operation();
  } finally {
    try {
      await releaseFilesystem?.();
    } finally {
      releaseQueue();
      if (operationQueues.get(key) === queued) operationQueues.delete(key);
    }
  }
}

export async function writeKnowledgeBase(
  projectPath: string,
  brain: KnowledgeBase,
  indexMarkdown: string,
  serialized: SerializedKnowledge = serializeKnowledge(brain.entities, brain.relations),
): Promise<string[]> {
  const [directory, manifestPath, entitiesPath, relationsPath, indexPath] = await Promise.all([
    resolveProjectPath(projectPath, ".godot-vibe/brain").then(({ absolute }) => absolute),
    resolveProjectPath(projectPath, ".godot-vibe/brain/manifest.json").then(({ absolute }) => absolute),
    resolveProjectPath(projectPath, ".godot-vibe/brain/entities.jsonl").then(({ absolute }) => absolute),
    resolveProjectPath(projectPath, ".godot-vibe/brain/relations.jsonl").then(({ absolute }) => absolute),
    resolveProjectPath(projectPath, ".godot-vibe/brain/index.md").then(({ absolute }) => absolute),
  ]);
  await fs.mkdir(directory, { recursive: true });
  await Promise.all([
    atomicWriteFile(entitiesPath, serialized.entities),
    atomicWriteFile(relationsPath, serialized.relations),
    atomicWriteFile(indexPath, indexMarkdown),
  ]);
  await atomicWriteFile(manifestPath, `${JSON.stringify(brain.manifest, null, 2)}\n`);
  return [manifestPath, entitiesPath, relationsPath, indexPath];
}

/** The graph files exactly as written, with their fingerprint. */
export interface SerializedKnowledge {
  entities: string;
  relations: string;
  fingerprint: string;
}

export function serializeKnowledge(
  entities: KnowledgeEntity[],
  relations: KnowledgeRelation[],
): SerializedKnowledge {
  const raw = { entities: toJsonLines(entities), relations: toJsonLines(relations) };
  return { ...raw, fingerprint: contentFingerprint(raw.entities, raw.relations) };
}

function contentFingerprint(entitiesRaw: string, relationsRaw: string): string {
  return createHash("sha256").update(entitiesRaw).update("\0").update(relationsRaw).digest("hex");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function atomicWriteFile(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, contents, "utf8");
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readKnowledgeBaseOnce(directory: string): Promise<KnowledgeBase | null> {
  const manifestPath = path.join(directory, "manifest.json");
  try {
    const before = await fs.readFile(manifestPath, "utf8");
    const [entitiesRaw, relationsRaw] = await Promise.all([
      fs.readFile(path.join(directory, "entities.jsonl"), "utf8"),
      fs.readFile(path.join(directory, "relations.jsonl"), "utf8"),
    ]);
    const after = await fs.readFile(manifestPath, "utf8");
    if (before !== after) return null;
    const manifest = JSON.parse(after) as KnowledgeManifest;
    if (manifest.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION) return null;
    if (manifest.fingerprint.content !== contentFingerprint(entitiesRaw, relationsRaw)) return null;
    const entities = parseJsonLines<KnowledgeEntity>(entitiesRaw);
    const relations = parseJsonLines<KnowledgeRelation>(relationsRaw);
    if (manifest.coverage.counts.entities !== entities.length) return null;
    if (manifest.coverage.counts.relations !== relations.length) return null;
    const entityIds = new Set(entities.map((entity) => entity.id));
    const relationIds = new Set(relations.map((relation) => relation.id));
    if (entityIds.size !== entities.length || relationIds.size !== relations.length) return null;
    if (relations.some((relation) => !entityIds.has(relation.from) || !entityIds.has(relation.to))) return null;
    return { manifest, entities, relations };
  } catch {
    return null;
  }
}

const GRAMMAR_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how", "i",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what", "where", "which", "who",
  "why", "with",
]);

const QUERY_INTENT_STOPWORDS = new Set([
  "find", "handle", "handling", "locate", "responsibility", "responsible", "show", "tell", "use", "used",
]);

const BEHAVIOR_TOKENS = new Set([
  "build", "change", "construct", "consume", "coordinate", "drop", "handle", "load", "open",
  "persist", "read", "respond", "retry", "save", "schedule", "select", "spawn", "unlock", "update", "write",
]);

const OWNER_NAME_TOKENS = new Set([
  "controller", "director", "flow", "hub", "manager", "service", "system", "ui",
]);

function tokenizeQuery(value: string): string[] {
  const tokens = tokenizeText(value).filter((token) => !GRAMMAR_STOPWORDS.has(token));
  const semantic = tokens.filter((token) => !QUERY_INTENT_STOPWORDS.has(token));
  return semantic.length ? semantic : tokens;
}

function tokenizeText(value: string): string[] {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((token) => normalizeQueryToken(token.toLowerCase()));
  return Array.from(new Set(words));
}

function normalizeQueryToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) {
    let base = token.slice(0, -3);
    if (base.length > 2 && base.at(-1) === base.at(-2)) base = base.slice(0, -1);
    if (base.endsWith("v")) base += "e";
    return base;
  }
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 6 && token.endsWith("tion")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) {
    let base = token.slice(0, -2);
    if (base.length > 2 && base.at(-1) === base.at(-2)) base = base.slice(0, -1);
    if (/(?:at|iz|ul)$/.test(base) || /[gsv]$/.test(base)) base += "e";
    return base;
  }
  if (token.length > 5 && token.endsWith("sses")) return token.slice(0, -2);
  if (
    token.length > 4 && token.endsWith("s") &&
    !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")
  ) return token.slice(0, -1);
  return token;
}

function queryScoringContext(
  rawQuery: string,
  allowedKinds: Set<KnowledgeEntityKind> | null,
): QueryScoringContext {
  const tokens = tokenizeQuery(rawQuery);
  const kindIntents = new Set<KnowledgeEntityKind>();
  const subjectTokens: string[] = [];
  for (const token of tokens) {
    if (token === "type") kindIntents.add("class");
    else if (token === "plugin") kindIntents.add("addon");
    else if (isKnowledgeEntityKind(token)) kindIntents.add(token);
    else subjectTokens.push(token);
  }
  return {
    tokens,
    subjectTokens: subjectTokens.length ? subjectTokens : tokens,
    rawQuery,
    naturalQuestion: /\b(?:how|what|where|which|who|why)\b/i.test(rawQuery)
      || [...QUERY_INTENT_STOPWORDS].some((word) => new RegExp(`\\b${word}\\w*\\b`, "i").test(rawQuery)),
    addonIntent: kindIntents.has("addon") || (allowedKinds?.has("addon") ?? false),
    editorIntent: /\b(?:editor|inspector|authoring)\b/i.test(rawQuery),
    runtimeIntent: /\b(?:runtime|gameplay|in-game|production)\b/i.test(rawQuery),
    testIntent: /\b(?:test|tests|testing|fixture|fixtures)\b/i.test(rawQuery),
    consumerIntent: /\b(?:consume|consumer|handle|process|read|use|uses|using|reference|references)\w*\b/i.test(rawQuery),
    kindIntents,
  };
}

function lexicalScore(entity: KnowledgeEntity, context: QueryScoringContext): number {
  if (context.tokens.length === 0) return 0;
  const nameTokens = new Set(tokenizeText(entity.name));
  const pathTokens = new Set(tokenizeText(entity.path ?? ""));
  const factTokens = new Set<string>();
  let bestFactOverlap = 0;
  for (const fact of entity.facts) {
    const tokens = tokenizeText(`${fact.key} ${factValueText(fact.value)}`);
    let overlap = 0;
    for (const token of tokens) {
      if (!context.tokens.includes(token)) continue;
      factTokens.add(token);
      overlap += BEHAVIOR_TOKENS.has(token) ? 2 : 1;
    }
    bestFactOverlap = Math.max(bestFactOverlap, overlap);
  }
  // Every scene is a "scene", so that word alone makes none of them an answer.
  if (!context.subjectTokens.some((token) => nameTokens.has(token) || pathTokens.has(token) || factTokens.has(token))) return 0;
  const exact = context.rawQuery.trim().toLowerCase();
  let score = exact && entity.name.toLowerCase() === exact ? 120 : 0;
  for (const token of context.tokens) {
    if (nameTokens.has(token)) score += BEHAVIOR_TOKENS.has(token) ? 40 : 24;
    if (pathTokens.has(token)) score += 8;
    if (factTokens.has(token)) score += 3;
  }
  const matchedNameTokens = [...nameTokens].filter((token) => context.tokens.includes(token));
  if (nameTokens.size > 0 && matchedNameTokens.length === nameTokens.size) score += 18;
  score += bestFactOverlap * 5;
  if (context.kindIntents.has(entity.kind)) score += 16;
  if (context.addonIntent) {
    if (entity.scope === "addon") score += 24;
  } else if (entity.scope === "first-party") {
    score += 18;
  } else if (entity.scope === "external") {
    score -= 6;
  }
  if (context.naturalQuestion && context.kindIntents.size === 0) {
    if (entity.kind === "class") score += 24;
    else if (entity.kind === "script") score += 10;
    else if (entity.kind === "scene" || entity.kind === "resource") score -= 16;
    if (
      (entity.kind === "class" || entity.kind === "script")
      && [...nameTokens].some((token) => OWNER_NAME_TOKENS.has(token))
    ) {
      score += 10;
      const subjectTokens = [...nameTokens].filter((token) => !OWNER_NAME_TOKENS.has(token));
      if (subjectTokens.length > 0 && subjectTokens.every((token) => context.tokens.includes(token))) score += 25;
    }
  }
  const testLike = nameTokens.has("test") || pathTokens.has("test");
  const editorLike = nameTokens.has("editor") || pathTokens.has("editor");
  if (testLike && !context.testIntent) score -= context.runtimeIntent ? 200 : 70;
  if (editorLike && !context.editorIntent) score -= context.runtimeIntent ? 200 : 60;
  return score;
}

/** For a question about who uses something: favours the scripts that reference what the query names. */
function graphOwnershipScores(brain: KnowledgeBase, context: QueryScoringContext): Map<string, number> {
  const scores = new Map<string, number>();
  if (!context.consumerIntent) return scores;
  const named = new Set<string>();
  const code = new Set<string>();
  for (const entity of brain.entities) {
    const isCode = entity.kind === "class" || entity.kind === "script";
    if (isCode) code.add(entity.id);
    if (!explicitlyNamedByQuery(entity, context)) continue;
    named.add(entity.id);
    if (isCode) scores.set(entity.id, -60);
  }
  for (const relation of brain.relations) {
    if (relation.kind !== "references" || !named.has(relation.to) || !code.has(relation.from)) continue;
    scores.set(relation.from, Math.min(140, (scores.get(relation.from) ?? 0) + 60));
  }
  return scores;
}

function explicitlyNamedByQuery(entity: KnowledgeEntity, context: QueryScoringContext): boolean {
  const tokens = tokenizeText(entity.name)
    .filter((token) => token.length > 1 && !OWNER_NAME_TOKENS.has(token));
  return tokens.length >= 2 && tokens.every((token) => context.tokens.includes(token));
}

function neighborRelevance(
  entity: KnowledgeEntity,
  relation: KnowledgeRelation,
  context: QueryScoringContext,
): number {
  let score = Math.max(0, lexicalScore(entity, context));
  const relationTokens = new Set(tokenizeText([
    relation.kind,
    relation.provenance.path,
    relation.provenance.evidence ?? "",
  ].join(" ")));
  for (const token of context.tokens) if (relationTokens.has(token)) score += 4;
  return score;
}

/** Answers from the graph alone, or null if the query does not ask for a relation of something in the map. */
function relationQueryMatches(
  brain: KnowledgeBase,
  rawQuery: string,
  allowedKinds: Set<KnowledgeEntityKind> | null,
  byId: Map<string, KnowledgeEntity>,
  counterparts: Map<string, string[]>,
): RankedEntity[] | null {
  const matches: RankedEntity[] = [];
  const match = (id: string, via?: KnowledgeRelation, score = 200): void => {
    const entity = byId.get(id)!;
    if (!allowedKinds || allowedKinds.has(entity.kind)) matches.push({ entity, score, via });
  };

  const baseClass = extendsTargetFromQuery(rawQuery);
  if (baseClass) {
    const reached = namedEntities(brain, baseClass, ["class", "script"]);
    if (reached.size === 0) return null;
    const derived = new Map<string, KnowledgeRelation[]>();
    for (const relation of brain.relations) {
      if (relation.kind === "extends") addToList(derived, relation.to, relation);
    }
    // Direct subclasses first, then theirs.
    for (let level = [...reached], score = 200; level.length; score--) {
      const relations = level.flatMap((base) => derived.get(base) ?? []).filter(({ from }) => !reached.has(from));
      for (const relation of relations) {
        reached.add(relation.from);
        match(relation.from, relation, score);
      }
      level = relations.map(({ from }) => from);
    }
    return uniqueRanked(matches);
  }

  const moduleName = moduleContentsTargetFromQuery(rawQuery);
  if (moduleName) {
    const visited = namedEntities(brain, moduleName, ["module", "addon"]);
    if (visited.size === 0) return null;
    const contents = new Map<string, string[]>();
    for (const relation of brain.relations) {
      if (relation.kind === "contains") addToList(contents, relation.from, relation.to);
    }
    for (const owner of visited) {
      for (const id of contents.get(owner) ?? []) {
        const { kind } = byId.get(id)!;
        if (kind === "module") visited.add(id);
        else if (kind === "script") match(id);
      }
    }
    return uniqueRanked(matches);
  }

  const dependency = dependencyTargetFromQuery(rawQuery);
  if (!dependency) return null;
  const named = namedEntities(brain, dependency.target, ["class", "script", "scene", "resource", "shader"]);
  if (named.size === 0) return null;
  const subjects = new Set([...named].flatMap((id) => [id, ...counterparts.get(id) ?? []]));
  for (const relation of brain.relations) {
    if (relation.kind === "contains" || relation.kind === "declares") continue;
    const [subject, other] = dependency.incoming ? [relation.to, relation.from] : [relation.from, relation.to];
    if (!subjects.has(subject) || subjects.has(other)) continue;
    const declared = byId.get(other)!.kind === "script" ? counterparts.get(other) : undefined;
    match(declared?.length === 1 && (!allowedKinds || allowedKinds.has("class")) ? declared[0] : other, relation);
  }
  return uniqueRanked(matches);
}

function namedEntities(brain: KnowledgeBase, target: string, kinds: KnowledgeEntityKind[]): Set<string> {
  const name = target.toLowerCase().replace(/^res:\/\//, "").replace(/\/$/, "");
  return new Set(brain.entities.filter((entity) => {
    if (!kinds.includes(entity.kind)) return false;
    const file = entity.path?.toLowerCase() ?? "";
    return entity.name.toLowerCase() === name
      || file === `res://${name}`
      || file.endsWith(`/${name}`)
      || entity.facts.some((fact) => fact.key === "autoload" && String(fact.value).toLowerCase() === name);
  }).map((entity) => entity.id));
}

const NAME = String.raw`((?:res:\/\/)?[A-Za-z_][\w./-]*?)`;
const EXTENDS_QUERIES = [
  new RegExp(String.raw`\b(?:class(?:es)?|scripts?|types?|nodes?|what|who)\s+(?:(?:that|which)\s+)?(?:deriv(?:e|es|ed|ing)|inherit(?:s|ed|ing)?|extend(?:s|ed|ing)?)\s+(?:from\s+)?${NAME}(?![\w./-]*\w)`, "i"),
  new RegExp(String.raw`\b(?:subclasses|implementations|derivatives)\s+of\s+${NAME}(?![\w./-]*\w)`, "i"),
];
const DEPENDENCY_QUERY = new RegExp(String.raw`^\s*${NAME}\s+(dependencies|dependents|references)\s*[?!.]*\s*$`, "i");
const USER_QUERY = new RegExp(String.raw`^\s*(?:who|what|which\s+\w+|where\s+is)\s+(?:uses?|references?|instantiates?|instances?|depends?\s+on|(?:pre)?loads?)\s+(?:the\s+)?${NAME}(?:\s+(?:class|script|scene|resource|shader|autoload))?\s*[?!.]*\s*$`, "i");

function extendsTargetFromQuery(query: string): string | null {
  for (const pattern of EXTENDS_QUERIES) {
    const match = pattern.exec(query);
    if (match) return match[1];
  }
  return null;
}

function moduleContentsTargetFromQuery(query: string): string | null {
  const match = /\bscripts?\s+(?:contained\s+)?in\s+(?:the\s+)?(.+?)\s+(?:modules?|folders?|director(?:y|ies)|addons?)\b/i.exec(query);
  return match?.[1].trim() || null;
}

function dependencyTargetFromQuery(query: string): { target: string; incoming: boolean } | null {
  const named = DEPENDENCY_QUERY.exec(query);
  if (named) return { target: named[1], incoming: named[2].toLowerCase() === "dependents" };
  const user = USER_QUERY.exec(query);
  return user ? { target: user[1], incoming: true } : null;
}

function isKnowledgeEntityKind(value: string): value is KnowledgeEntityKind {
  return value === "project" || value === "addon" || value === "scene" || value === "resource"
    || value === "script" || value === "class" || value === "module" || value === "shader";
}

function uniqueRanked(values: RankedEntity[]): RankedEntity[] {
  const output = new Map<string, RankedEntity>();
  for (const value of values) if (!output.has(value.entity.id)) output.set(value.entity.id, value);
  return [...output.values()].sort(compareRanked);
}

function compareRanked(left: RankedEntity, right: RankedEntity): number {
  return right.score - left.score
    || scopePriority(left.entity.scope) - scopePriority(right.entity.scope)
    || left.entity.id.localeCompare(right.entity.id);
}

function scopePriority(scope: KnowledgeScope): number {
  return scope === "first-party" ? 0 : scope === "project" ? 1 : scope === "addon" ? 2 : 3;
}

function addToList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function factValueText(value: KnowledgeFactValue): string {
  return Array.isArray(value) ? value.join(" ") : String(value);
}

function parseJsonLines<T>(raw: string): T[] {
  return raw.trim() ? raw.trim().split(/\r?\n/).map((line) => JSON.parse(line) as T) : [];
}

function toJsonLines<T>(values: T[]): string {
  return values.length ? `${values.map((value) => JSON.stringify(value)).join("\n")}\n` : "";
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(50, Math.max(1, Math.floor(value)));
}
