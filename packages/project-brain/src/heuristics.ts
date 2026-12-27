import path from "node:path";
import { readProjectFiles } from "./scan.js";
import { isUid, readUidPaths } from "./uids.js";

export interface GDScriptFunction {
  name: string;
  signature: string;
  line: number;
}

export interface GDScriptSignal {
  name: string;
  signature: string;
  line: number;
}

export interface GDScriptExport {
  name: string;
  type?: string;
  annotation: string;
  line: number;
}

export interface GDScriptDependency {
  path: string;
  /** "path" is a resource path that the script mentions without loading it on the spot. */
  loader: "preload" | "load" | "extends" | "path";
  line: number;
}

export interface GDScriptReference {
  name: string;
  line: number;
  evidence: string;
}

export interface GDScriptAnalysis {
  path: string;
  className?: string;
  classNameLine?: number;
  extends?: string;
  extendsPath?: string;
  extendsLine?: number;
  tool: boolean;
  functions: GDScriptFunction[];
  signals: GDScriptSignal[];
  exports: GDScriptExport[];
  dependencies: GDScriptDependency[];
  /** Names that could be a global class or an autoload; analyzeScripts keeps those that are. */
  references: GDScriptReference[];
}

export interface CSharpAnalysis {
  path: string;
  classes: Array<{ name: string; base?: string; line: number }>;
}

export interface ScriptHeuristics {
  totalScripts: number;
  gdScriptCount: number;
  csharpScriptCount: number;
  toolScripts: string[];
  namedClasses: string[];
  baseTypes: string[];
  managers: string[];
  signalCount: number;
  functionCount: number;
  exportCount: number;
  hasNetworking: boolean;
  hasSaveSystem: boolean;
  hasInputHandling: boolean;
  gdScripts: GDScriptAnalysis[];
  csharpScripts: CSharpAnalysis[];
}

export async function analyzeScripts(
  projectPath: string,
  scripts: string[],
  autoloads: string[] = [],
): Promise<ScriptHeuristics> {
  const output: ScriptHeuristics = {
    totalScripts: scripts.length,
    gdScriptCount: 0,
    csharpScriptCount: 0,
    toolScripts: [],
    namedClasses: [],
    baseTypes: [],
    managers: [],
    signalCount: 0,
    functionCount: 0,
    exportCount: 0,
    hasNetworking: false,
    hasSaveSystem: false,
    hasInputHandling: false,
    gdScripts: [],
    csharpScripts: [],
  };

  for await (const { path: resourcePath, text } of readProjectFiles(projectPath, scripts)) {
    if (text === undefined) continue;
    if (resourcePath.endsWith(".gd")) {
      const analysis = parseGDScript(resourcePath, text);
      output.gdScripts.push(analysis);
      if (analysis.tool) output.toolScripts.push(resourcePath);
      if (analysis.className) output.namedClasses.push(analysis.className);
      if (analysis.extends && !analysis.extends.startsWith("res://")) output.baseTypes.push(analysis.extends);
      output.signalCount += analysis.signals.length;
      output.functionCount += analysis.functions.length;
      output.exportCount += analysis.exports.length;
    } else if (resourcePath.endsWith(".cs")) {
      output.csharpScripts.push(parseCSharp(resourcePath, text));
    }
    const name = path.posix.basename(resourcePath, path.posix.extname(resourcePath));
    if (/(?:manager|controller|service|system|coordinator|director)$/i.test(name)) {
      output.managers.push(resourcePath);
    }
    if (!output.hasNetworking && /\b(?:MultiplayerAPI|MultiplayerSpawner|MultiplayerSynchronizer|rpc)\b/.test(text)) {
      output.hasNetworking = true;
    }
    if (!output.hasSaveSystem && /\b(?:FileAccess|ConfigFile|ResourceSaver|save_game|save_data)\b/i.test(text)) {
      output.hasSaveSystem = true;
    }
    if (!output.hasInputHandling && /\b(?:Input\.|InputEvent|_input|_unhandled_input)\b/.test(text)) {
      output.hasInputHandling = true;
    }
  }

  const globalNames = new Set([
    ...autoloads,
    ...output.namedClasses,
    ...output.csharpScripts.flatMap((script) => script.classes.map(({ name }) => name)),
  ]);
  for (const script of output.gdScripts) {
    script.references = script.references.filter(({ name }) => globalNames.has(name) && name !== script.className);
  }
  await resolveUids(projectPath, output.gdScripts);
  output.gdScripts.sort((a, b) => a.path.localeCompare(b.path));
  output.csharpScripts.sort((a, b) => a.path.localeCompare(b.path));
  output.gdScriptCount = output.gdScripts.length;
  output.csharpScriptCount = output.csharpScripts.length;
  output.toolScripts = uniqueSorted(output.toolScripts);
  output.namedClasses = uniqueSorted(output.namedClasses);
  output.baseTypes = uniqueSorted(output.baseTypes);
  output.managers = uniqueSorted(output.managers);
  return output;
}

async function resolveUids(projectPath: string, scripts: GDScriptAnalysis[]): Promise<void> {
  if (!scripts.some((script) => script.dependencies.some(({ path: dependency }) => isUid(dependency)))) return;
  const paths = await readUidPaths(projectPath);
  for (const script of scripts) {
    for (const dependency of script.dependencies) dependency.path = paths.get(dependency.path) ?? dependency.path;
    if (script.extendsPath) script.extends = script.extendsPath = paths.get(script.extendsPath) ?? script.extendsPath;
  }
}

export function parseGDScript(resourcePath: string, source: string): GDScriptAnalysis {
  const analysis: GDScriptAnalysis = {
    path: resourcePath,
    tool: false,
    functions: [],
    signals: [],
    exports: [],
    dependencies: [],
    references: [],
  };
  let pendingExport: { annotation: string; line: number } | null = null;
  const dependencyKeys = new Set<string>();
  const references = new Map<string, GDScriptReference>();
  const ownNames = new Set<string>();
  for (const { text, code, line, indented } of gdscriptStatements(source)) {
    let start = 0;
    for (let match = ANNOTATION.exec(code); match; match = ANNOTATION.exec(code.slice(start))) {
      let end = start + match[0].length;
      if (code[end] === "(") end = closingBracket(code, end) + 1;
      if (match[1] === "tool") analysis.tool = true;
      if (/^export(?!_(?:category|group|subgroup)$)/.test(match[1])) {
        pendingExport = { annotation: normalizeWhitespace(text.slice(start, end)), line };
      }
      start = end + /^\s*/.exec(code.slice(end))![0].length;
    }
    if (start === code.length) continue; // Annotations on a line of their own belong to the next statement.

    if (!indented) {
      const className = /^class_name\s+([A-Za-z_]\w*)\s*/.exec(code.slice(start));
      if (className) {
        analysis.className = className[1];
        analysis.classNameLine = line;
        start += className[0].length;
      }
      const extendsKeyword = /^extends\s+/.exec(code.slice(start));
      if (extendsKeyword) {
        const base = text.slice(start + extendsKeyword[0].length);
        const quoted = /^(["'])(.+?)\1/.exec(base);
        analysis.extendsPath = quoted ? resolveReference(resourcePath, quoted[2]) : undefined;
        analysis.extends = analysis.extendsPath ?? base;
        analysis.extendsLine = line;
        if (analysis.extendsPath) addDependency(analysis, dependencyKeys, analysis.extendsPath, "extends", line);
      }
      if (className || extendsKeyword) continue;
    }

    const declaration = code.slice(start);
    const own = /^(?:static\s+)?(?:class|const|enum|var)\s+([A-Za-z_]\w*)/.exec(declaration);
    if (own) ownNames.add(own[1]);
    const signal = /^signal\s+([A-Za-z_]\w*)\s*(?:\(|$)/.exec(declaration);
    if (signal) analysis.signals.push({ name: signal[1], signature: normalizeSignature(text.slice(start)), line });
    const fn = /^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/.exec(declaration);
    if (fn) {
      const close = closingBracket(code, start + fn[0].length - 1) + 1;
      const end = close + /^\s*(?:->\s*[^:]+)?:?/.exec(code.slice(close))![0].length;
      analysis.functions.push({ name: fn[1], signature: normalizeSignature(text.slice(start, end)), line });
    }
    const variable = /^(?:static\s+)?var\s+([A-Za-z_]\w*)\s*(?::\s*([^=:]+?)\s*)?(?::?=|:|$)/.exec(declaration);
    if (variable && pendingExport) analysis.exports.push({ name: variable[1], type: variable[2], ...pendingExport });
    pendingExport = null;

    for (const [, loader, literal] of text.matchAll(LOADED_STRING)) {
      const value = literal.slice(1, -1);
      if (loader === "preload") {
        addDependency(analysis, dependencyKeys, resolveReference(resourcePath, value), "preload", line);
      } else if (/^(?:res:\/\/.*\.\w+|uid:\/\/\w+)$/.test(value)) {
        addDependency(analysis, dependencyKeys, value, loader ? "load" : "path", line);
      }
    }
    if (declaration.startsWith("enum")) continue; // Its members are names of their own.
    for (const [name] of code.matchAll(GLOBAL_NAME)) {
      if (!references.has(name)) references.set(name, { name, line, evidence: normalizeWhitespace(text.slice(0, 160)) });
    }
  }
  analysis.references = [...references.values()].filter(({ name }) => !ownNames.has(name));
  return analysis;
}

const ANNOTATION = /^@([A-Za-z_]\w*)\s*/;
const LOADED_STRING = /(?:\b(preload|load)\s*\(\s*)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
/** A capitalised name, or whatever a member is read from. Members and node paths such as $Enemy/Gun are not global. */
const GLOBAL_NAME = /(?<![\w.$%/])(?:[A-Z]\w*|[a-z_]\w*(?=\.))/g;
const STATEMENT_TOKEN = /"""|'''|["'#;\n()[\]{}]|\\\r?\n/g;
/** Never starts a line inside brackets, so an unclosed one in a script being edited cannot swallow the rest. */
const TOP_LEVEL_DECLARATION = /(?:static\s+)?(?:func|signal|class_name|extends)\s+["'\w]/y;

interface GDScriptStatement {
  /** Without comments, and on one line even if the source is not. */
  text: string;
  /** `text` with the contents of its strings blanked. */
  code: string;
  line: number;
  indented: boolean;
}

function* gdscriptStatements(source: string): Generator<GDScriptStatement> {
  const tokens = new RegExp(STATEMENT_TOKEN);
  let statement: GDScriptStatement = { text: "", code: "", line: 1, indented: false };
  let position = 0;
  let line = 1;
  let depth = 0;
  let indented = /^[ \t]/.test(source);
  const add = (text: string, code = text): void => {
    if (!statement.text) {
      text = text.trimStart();
      if (!text) return;
      statement = { text, code: code.slice(-text.length), line, indented };
    } else {
      statement.text += text;
      statement.code += code;
    }
  };
  for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
    add(source.slice(position, token.index));
    const symbol = token[0];
    position = tokens.lastIndex;
    if (symbol === "#") {
      const newline = source.indexOf("\n", position);
      position = newline < 0 ? source.length : newline;
    } else if (symbol[0] === '"' || symbol[0] === "'") {
      position = endOfString(source, position, symbol);
      const string = source.slice(token.index, position);
      const newlines = string.split("\n").length - 1;
      if (newlines) add(symbol + symbol);
      else add(string, symbol + " ".repeat(Math.max(0, string.length - 2 * symbol.length)) + symbol);
      line += newlines;
    } else if ("([{".includes(symbol)) {
      depth++;
      add(symbol);
    } else if (")]}".includes(symbol)) {
      depth = Math.max(0, depth - 1);
      add(symbol);
    } else {
      TOP_LEVEL_DECLARATION.lastIndex = position;
      if (symbol[0] === "\\" || (depth > 0 && !(symbol === "\n" && TOP_LEVEL_DECLARATION.test(source)))) {
        add(" ");
      } else {
        if (statement.text) yield trimmed(statement);
        statement = { text: "", code: "", line, indented };
        depth = 0;
      }
      if (symbol !== ";") {
        line++;
        indented = /[ \t]/.test(source[position] ?? "");
      }
    }
    tokens.lastIndex = position;
  }
  add(source.slice(position));
  if (statement.text) yield trimmed(statement);
}

function trimmed(statement: GDScriptStatement): GDScriptStatement {
  return { ...statement, text: statement.text.trimEnd(), code: statement.code.trimEnd() };
}

function endOfString(source: string, from: number, quote: string): number {
  for (let index = from; index < source.length; index++) {
    if (source[index] === "\\") index++;
    else if (source.startsWith(quote, index)) return index + quote.length;
  }
  return source.length;
}

/** The index of the bracket that closes the one at `open`, or the last index if it stays open. */
function closingBracket(code: string, open: number): number {
  let depth = 0;
  for (let index = open; index < code.length; index++) {
    if ("([{".includes(code[index])) depth++;
    else if (")]}".includes(code[index]) && --depth === 0) return index;
  }
  return code.length - 1;
}

/** Godot resolves a relative path in `extends` or `preload` from the script's own folder. */
function resolveReference(scriptPath: string, reference: string): string {
  if (/^\w+:\/\//.test(reference)) return reference;
  const folder = path.posix.dirname(scriptPath.slice("res://".length));
  return `res://${path.posix.join(folder, reference)}`;
}

export function parseCSharp(resourcePath: string, text: string): CSharpAnalysis {
  const classes: CSharpAnalysis["classes"] = [];
  const regex = /\bclass\s+([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_][\w.<>]*))?/g;
  let match: RegExpExecArray | null;
  let line = 1;
  let counted = 0;
  while ((match = regex.exec(text)) !== null) {
    for (; counted < match.index; counted++) if (text[counted] === "\n") line++;
    classes.push({ name: match[1], base: match[2], line });
  }
  return { path: resourcePath, classes };
}

function addDependency(
  analysis: GDScriptAnalysis,
  keys: Set<string>,
  dependencyPath: string,
  loader: GDScriptDependency["loader"],
  line: number,
): void {
  const key = `${loader}\0${dependencyPath}`;
  if (keys.has(key)) return;
  keys.add(key);
  analysis.dependencies.push({ path: dependencyPath, loader, line });
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Also undoes the line breaks of a parameter list written one per line. */
function normalizeSignature(value: string): string {
  return normalizeWhitespace(value).replace(/\( /g, "(").replace(/,? \)/g, ")");
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}
