import type { ReflectionResult, SceneTreeNode, SceneTreeResult, SelectionInspectResult } from "@gvibe/core";

/** Beyond this the agent pays more context for the rest of a list than for reading one branch at a time. */
const MAX_LIST_CHARS = 32 * 1024;
export const DEFAULT_LISTED_NODES = 400;

type GodotNode = SelectionInspectResult["nodes"][number];
type ReflectedClass = ReflectionResult["classes"][number];

/** An entry of Object.get_property_list(), also used for arguments and return values. */
interface PropertyInfo { name: string; type: number; class_name: string; hint: number; hint_string: string; usage: number }
/** An entry of Object.get_method_list(). */
interface MethodInfo { name: string; args: PropertyInfo[]; default_args: unknown[]; flags: number; return: PropertyInfo }

/** The names of Variant.Type by value. */
const TYPES = [
  "Nil", "bool", "int", "float", "String", "Vector2", "Vector2i", "Rect2", "Rect2i", "Vector3", "Vector3i", "Transform2D",
  "Vector4", "Vector4i", "Plane", "Quaternion", "AABB", "Basis", "Transform3D", "Projection", "Color", "StringName",
  "NodePath", "RID", "Object", "Callable", "Signal", "Dictionary", "Array", "PackedByteArray", "PackedInt32Array",
  "PackedInt64Array", "PackedFloat32Array", "PackedFloat64Array", "PackedStringArray", "PackedVector2Array",
  "PackedVector3Array", "PackedColorArray", "PackedVector4Array",
];
const TEXT_TYPES = ["String", "StringName", "NodePath"];
const HINT = { range: 1, enum: 2, enumSuggestion: 3, flags: 6, resourceType: 17, typeString: 23, arrayType: 31, dictionaryType: 38 };
const USAGE_NIL_IS_VARIANT = 1 << 17;
const METHOD_FLAG = { virtual: 8, vararg: 16, static: 32 };

const COMPONENTS: Record<string, string> = {
  Vector2: "xy", Vector2i: "xy", Vector3: "xyz", Vector3i: "xyz", Vector4: "xyzw", Vector4i: "xyzw", Quaternion: "xyzw", Color: "rgba",
};

/** Vectors and colors become the arrays that godot_set_property takes; instance ids go, as no tool takes them. */
export function projectValue(value: unknown): unknown {
  if (typeof value === "number") return shortFloat(value);
  if (Array.isArray(value)) return value.map(projectValue);
  if (value === null || typeof value !== "object") return value;
  const components = vectorComponents(value);
  if (components) return components.map(projectValue);
  const entries = Object.entries(value).filter(([key]) => key !== "instanceId" || !("type" in value));
  return Object.fromEntries(entries.map(([key, entry]) => [key, projectValue(entry)]));
}

export function projectNode(node: GodotNode) {
  const isRoot = node.path === ".";
  return {
    path: node.path,
    type: node.type,
    ...(isRoot ? { name: node.name } : {}),
    ...(node.sceneFilePath && !isRoot ? { scene: node.sceneFilePath } : {}),
    ...(node.ownerPath !== "." && !isRoot ? { owner: node.ownerPath || null } : {}),
    ...(node.childCount ? { childCount: node.childCount } : {}),
    ...(node.properties ? { properties: Object.fromEntries(node.properties.map(({ name, value }) => [name, projectValue(value)])) } : {}),
  };
}

export function projectSelection({ nodes }: SelectionInspectResult) {
  let room = MAX_LIST_CHARS;
  const listed = nodes.map(projectNode).filter((node, index) => (room -= sizeOf(node)) >= 0 || index === 0);
  return {
    nodes: listed,
    ...(listed.length < nodes.length ? { omitted: nodes.length - listed.length } : {}),
    ...propertyHints(nodes.slice(0, listed.length)),
  };
}

/**
 * One entry per node in tree order. Children that are not listed are counted on their parent: the inside of an
 * instanced scene, which can only be edited in that scene, and branches that do not fit. Those nearest the root come
 * first, and a branch is listed with all of its children or none.
 */
export function projectSceneTree({ scenePath, root, nodeCount, truncated }: SceneTreeResult, maxNodes = DEFAULT_LISTED_NODES) {
  if (!root) return { scenePath, nodeCount, nodes: [] };
  const owners = new Set([".", "", root.path, root.ownerPath]);
  const children = (node: SceneTreeNode): SceneTreeNode[] =>
    node.children.flatMap((child) => (owners.has(child.ownerPath) ? [child] : children(child)));
  const entry = (node: SceneTreeNode) => {
    const unlisted = node.childCount - node.children.filter((child) => listed.has(child)).length;
    return node.properties ? projectNode(node) : nodeLine(node, unlisted);
  };

  const listed = new Set([root]);
  let room = MAX_LIST_CHARS - sizeOf(entry(root));
  for (const node of listed) {
    const next = children(node);
    const size = next.reduce((sum, child) => sum + sizeOf(entry(child)), 0);
    if (node !== root && (size > room || listed.size + next.length > maxNodes)) continue;
    for (const child of next) {
      room -= sizeOf(entry(child));
      if (room < 0 || listed.size >= maxNodes) break;
      listed.add(child);
    }
  }
  const inTreeOrder = (node: SceneTreeNode): SceneTreeNode[] =>
    [node, ...children(node).filter((child) => listed.has(child)).flatMap(inTreeOrder)];
  const nodes = inTreeOrder(root);
  return {
    scenePath,
    nodeCount,
    ...(truncated ? { truncated } : {}),
    ...(nodes.length < nodeCount ? { listed: nodes.length } : {}),
    nodes: nodes.map(entry),
    ...propertyHints(nodes),
  };
}

function nodeLine(node: SceneTreeNode, unlisted: number): string {
  const isRoot = node.path === ".";
  return [
    `${isRoot ? `. (${node.name})` : node.path}: ${node.type}`,
    node.sceneFilePath && !isRoot ? ` = ${node.sceneFilePath}` : "",
    node.ownerPath === "" && !isRoot ? " (not saved)" : "",
    unlisted > 0 ? ` (+${unlisted})` : "",
  ].join("");
}

/** What a value alone does not say: the choices of an enum or flags, what an empty slot takes, and the unit of an angle. */
function propertyHints(nodes: GodotNode[]): { hints?: Record<string, string> } {
  const hints: Record<string, string> = {};
  for (const node of nodes) {
    for (const { name, hint, hintString, value } of node.properties ?? []) {
      const isChoice = [HINT.enum, HINT.enumSuggestion, HINT.flags].includes(hint) || (hint === HINT.resourceType && value === null);
      const text = isChoice ? hintString : isAngle(hint, hintString) ? "radians" : "";
      if (text) hints[(hints[name] ?? text) === text ? name : `${node.type}.${name}`] = text;
    }
  }
  return Object.keys(hints).length ? { hints } : {};
}

/** Each member as GDScript would declare it. With `words`, only members whose name contains one of them. */
export function projectClasses(chain: ReflectedClass[], words: string[], limit: number) {
  const missing = new Set(words);
  const isWanted = ({ name }: { name: string }) => {
    const text = name.toLowerCase();
    // C# spells move_and_slide as MoveAndSlide.
    const hits = words.filter((word) => (word.includes("_") ? text : text.replaceAll("_", "")).includes(word));
    hits.forEach((word) => missing.delete(word));
    return !words.length || hits.length > 0;
  };
  const lines = <T extends { name: string }>(members: T[] | undefined, signature: (member: T) => string) => {
    const wanted = members?.filter(isWanted);
    return words.length && !wanted?.length ? undefined : wanted?.map(signature);
  };
  const classes = chain.map((entry) => ({
    name: entry.name,
    ...(words.length ? {} : { parent: entry.parent, instantiable: entry.instantiable }),
    properties: lines((entry.properties as PropertyInfo[] | undefined)?.filter(isProperty), propertySignature),
    methods: lines(entry.methods as MethodInfo[] | undefined, methodSignature),
    signals: lines(entry.signals as MethodInfo[] | undefined, signalSignature),
  }));
  const isCut = chain.some(({ properties, methods, signals }) => [properties, methods, signals].some((list) => list && list.length >= limit));
  return {
    classes: classes.filter(({ properties, methods, signals }) => !words.length || properties || methods || signals),
    ...(missing.size ? { notFound: [...missing] } : {}),
    ...(isCut ? { truncated: true } : {}),
    ...(chain.length === 1 && chain[0].parent ? { inheritedMembers: "not listed; find one with query" } : {}),
  };
}

export function projectClassNames({ classes, truncated }: ReflectionResult) {
  return {
    classes: classes.map(({ name, parent, instantiable }) => `${name}${parent ? ` extends ${parent}` : ""}${instantiable ? "" : " (abstract)"}`),
    ...(truncated ? { truncated } : {}),
  };
}

/** The inspector's group, category and array headings are listed as properties without a type. */
function isProperty({ type, usage }: PropertyInfo): boolean {
  return type !== 0 || (usage & USAGE_NIL_IS_VARIANT) !== 0;
}

function propertySignature(info: PropertyInfo): string {
  const { name, hint, hint_string } = info;
  const note = hint === HINT.enum ? ` (enum ${hint_string})`
    : hint === HINT.flags ? ` (flags ${hint_string})`
    : isAngle(hint, hint_string) ? " (radians)" : "";
  return `${name}: ${typeName(info)}${note}`;
}

function methodSignature({ name, args, default_args, flags, return: result }: MethodInfo): string {
  const firstDefault = args.length - default_args.length;
  const parameters = args.map((arg, index) =>
    index < firstDefault ? parameter(arg) : `${parameter(arg)} = ${defaultValue(default_args[index - firstDefault], arg)}`);
  if (flags & METHOD_FLAG.vararg) parameters.push("...");
  const kind = flags & METHOD_FLAG.static ? "static " : flags & METHOD_FLAG.virtual ? "virtual " : "";
  return `${kind}${name}(${parameters.join(", ")}) -> ${typeName(result, "void")}`;
}

function signalSignature({ name, args }: MethodInfo): string {
  return `${name}(${args.map(parameter).join(", ")})`;
}

function parameter(info: PropertyInfo): string {
  return `${info.name}: ${typeName(info)}`;
}

function typeName({ type, class_name, hint, hint_string, usage }: PropertyInfo, nil = "Variant"): string {
  const name = TYPES[type] ?? "Variant";
  if (type === 0) return usage & USAGE_NIL_IS_VARIANT ? "Variant" : nil;
  if (name === "Object" || class_name) return (class_name || (hint === HINT.resourceType && hint_string) || name).replaceAll(",", " | ");
  const isTyped = [HINT.typeString, HINT.arrayType, HINT.dictionaryType].includes(hint) && hint_string !== "";
  if (!isTyped || (name !== "Array" && name !== "Dictionary")) return name;
  return `${name}[${hint_string.split(";").map(elementType).join(", ")}]`;
}

/** Element types come as a name, or as "type/hint:name" with the name left out for built-in types. */
function elementType(text: string): string {
  const encoded = /^(\d+)(?:\/\d+)?:(.*)$/.exec(text);
  return encoded ? encoded[2] || (TYPES[Number(encoded[1])] ?? text) : text;
}

function defaultValue(value: unknown, { type }: PropertyInfo): string {
  if (typeof value === "string" && !TEXT_TYPES.includes(TYPES[type])) {
    return TYPES[type] === "Callable" || TYPES[type] === "RID" ? `${TYPES[type]}()` : value;
  }
  const components = vectorComponents(value);
  if (components) return `${(value as { type: string }).type}(${components.map(projectValue).join(", ")})`;
  return JSON.stringify(projectValue(value));
}

function isAngle(hint: number, hintString: string): boolean {
  return hint === HINT.range && hintString.includes("radians");
}

function vectorComponents(value: unknown): unknown[] | null {
  if (value === null || typeof value !== "object" || !("type" in value)) return null;
  const keys = COMPONENTS[String(value.type)];
  if (!keys || Object.keys(value).length !== keys.length + 1) return null;
  return [...keys].map((key) => (value as Record<string, unknown>)[key]);
}

/** Godot keeps most numbers as 32-bit floats, so the 0.08 someone typed arrives as 0.0799999982118607. */
function shortFloat(value: number): number {
  const short = Number(value.toPrecision(7));
  return Math.fround(short) === Math.fround(value) ? short : value;
}

function sizeOf(entry: unknown): number {
  return JSON.stringify(entry).length + 1;
}
