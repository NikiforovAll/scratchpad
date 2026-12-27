// scratch lint: find what is broken in a pad without changing a file. Links and
// headings come from the viewer's own renderer (MD_JS), so the report matches what
// a reader can click.

import { statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { decodeEntities } from "./comments.ts";
import { type Pad, pathKey, resolveEntryPath, toPosix } from "./discovery.ts";
import { hasManifest, MANIFEST_NAME, manifestPath, type RelatedRef, sanitizeRelated } from "./manifest.ts";
import { classify, hrefToAbs, imageSrcToken, inlineAssetPath, MD_JS } from "./ui/render.ts";

export type LintRule =
  | "broken-link"
  | "missing-heading"
  | "missing-file"
  | "unresolved-related";

export interface LintProblem {
  /** Name of the pad, when the report covers several. */
  pad?: string;
  level: "error";
  rule: LintRule;
  /** Pad-relative path; the in-pad label for a linked external file. */
  file: string;
  /** 1-based. */
  line: number;
  message: string;
}

interface WikiFile {
  path: string;
  title?: string;
}

const viewer = new Function(`${MD_JS}
let currentRef = null;
return {
  render(src, files) { currentRef = { pad: { files }, f: {} }; return renderMarkdown(src); },
  linkMatcher,
  headingSlugger,
};`)() as {
  render(src: string, files: WikiFile[]): string;
  linkMatcher(from: string, filePart: string): (path: string) => boolean;
  headingSlugger(): (text: string) => string;
};

interface Target {
  /** Path to show in a message. */
  label: string;
  abs: string;
}

interface Note extends Target {
  /** The path the viewer knows the note by; its links resolve from here. */
  from: string;
}

interface Link {
  kind: "link" | "image" | "wikilink";
  /** Destination as written, or the name of a wikilink that names no file. */
  dest: string;
  line: number;
}

interface ParsedNote {
  links: Link[];
  /** Every id a #fragment can land on. */
  ids: Set<string>;
}

const FENCE_RE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
/** An inline code span, the opening of a link destination, or a wikilink. */
const LINK_RE = /(?<!`)(`+)(?!`).+?(?<!`)\1(?!`)|\]\((?=([^)]+)\))|\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;

/** Tag each possible link with \x01<index>\x01. The renderer passes the tag
 * through, so the output shows which ones are links, and the index gives back the
 * source line that the rendered page does not carry. */
function tagLinks(source: string): { tagged: string; found: Omit<Link, "kind">[] } {
  const found: Omit<Link, "kind">[] = [];
  let fence = "";
  const tagged = source.split(/\r?\n/).map((text, i) => {
    const m = text.match(FENCE_RE);
    if (fence) {
      if (m && m[1]!.startsWith(fence) && !m[2]!.trim()) fence = "";
      return text;
    }
    if (m) {
      fence = m[1]!;
      return text;
    }
    return text.replace(LINK_RE, (whole, _ticks, dest?: string, name?: string) => {
      const target = dest ?? name;
      if (target === undefined) return whole;
      found.push({ dest: target.trim(), line: i + 1 });
      return `${whole}\x01${found.length - 1}\x01`;
    });
  });
  return { tagged: tagged.join("\n"), found };
}

function parseNote(source: string, files: WikiFile[]): ParsedNote {
  const { tagged, found } = tagLinks(source);
  const html = viewer.render(tagged, files);
  const links: Link[] = [];
  for (const m of html.matchAll(/(href="|src="|<\/span>)\x01(\d+)\x01/g)) {
    links.push({ kind: m[1] === 'href="' ? "link" : m[1] === 'src="' ? "image" : "wikilink", ...found[Number(m[2])]! });
  }
  const ids = new Set<string>();
  for (const m of html.matchAll(/ id="(fn[^"]*)"/g)) ids.add(decodeEntities(m[1]!));
  const slug = viewer.headingSlugger();
  for (const m of html.matchAll(/<h([1-6])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>/g)) {
    ids.add(slug(decodeEntities(m[2]!.replace(/\x01\d+\x01|<[^>]*>/g, ""))));
  }
  return { links, ids };
}

const isMarkdown = (path: string) => classify(path) === "markdown";
const isRemote = (dest: string) => /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(dest) && !/^file:/i.test(dest);
/** The destination without a "title" and without <...>. */
const bareDest = (dest: string) => dest.replace(/\s+(?:"[^"]*"|'[^']*')$/, "").replace(/^<(.*)>$/, "$1");

function decodeFragment(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

/** Markdown files under the pad dir. A folder with its own manifest is another pad. */
async function findNotes(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map(async (e) => {
      const abs = join(dir, e.name);
      if (e.isFile()) return isMarkdown(e.name) ? [abs] : [];
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) return [];
      return (await hasManifest(abs)) ? [] : findNotes(abs);
    }),
  );
  return nested.flat();
}

/**
 * Lint one pad. `related` is its resolved `related` list. A link can also open a
 * file registered in another pad of the set, so `set` adds the pads that the
 * caller already loaded.
 */
export async function lintPad(
  pad: Pad,
  related: { ref: RelatedRef; target: Pad | null }[],
  set: Pad[],
): Promise<LintProblem[]> {
  const problems: LintProblem[] = [];
  const entries = pad.manifest.files;

  const stats = new Map<string, "file" | "other" | null>();
  const stat = (abs: string) => {
    let kind = stats.get(abs);
    if (kind === undefined) {
      const s = statSync(abs, { throwIfNoEntry: false });
      kind = s ? (s.isFile() ? "file" : "other") : null;
      stats.set(abs, kind);
    }
    return kind;
  };
  const isFile = (abs: string) => stat(abs) === "file";

  const manifestText = await Bun.file(manifestPath(pad.dir)).text();
  const lineAt = (index: number) => manifestText.slice(0, Math.max(0, index)).split("\n").length;
  const problem = (rule: LintRule, file: string, line: number, message: string): LintProblem => ({ level: "error", rule, file, line, message });
  const inManifest = (rule: LintRule, index: number, message: string) =>
    problems.push(problem(rule, MANIFEST_NAME, lineAt(index), message));

  for (const e of entries) {
    const abs = resolveEntryPath(pad.dir, e);
    if (isFile(abs)) continue;
    const key = JSON.stringify(e.path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const at = manifestText.search(new RegExp(`"path"\\s*:\\s*${key}`));
    inManifest("missing-file", at, `registered file "${e.path}"${e.src ? ` (linked from "${e.src}")` : ""} is missing on disk`);
  }

  const relatedAt = manifestText.search(/"related"\s*:/);
  const rawRelated = (JSON.parse(manifestText) as { related?: unknown }).related;
  if (rawRelated !== undefined && !Array.isArray(rawRelated)) {
    inManifest("unresolved-related", relatedAt, '"related" is not a list');
  } else {
    for (const r of rawRelated ?? []) {
      if (!sanitizeRelated([r])) inManifest("unresolved-related", relatedAt, `related entry ${JSON.stringify(r)} names no pad`);
    }
  }
  for (const { ref, target } of related) {
    if (target) continue;
    const at = manifestText.indexOf(JSON.stringify(ref.pad), relatedAt);
    inManifest("unresolved-related", at < 0 ? relatedAt : at, `related pad "${ref.pad}" not found`);
  }

  const elsewhere = new Set<string>();
  for (const p of [...set, ...related.flatMap((r) => r.target ?? [])]) {
    if (pathKey(p.dir) === pathKey(pad.dir)) continue;
    for (const e of p.manifest.files) elsewhere.add(pathKey(resolveEntryPath(p.dir, e)));
  }
  // The viewer searches the visible files before the hidden ones.
  const linkable = [...entries.filter((e) => !e.hidden), ...entries.filter((e) => e.hidden)];

  const labelOf = (abs: string) => toPosix(relative(pad.dir, abs));
  /** The file the viewer opens for a link: another pad's file, then a file of this
   * pad, then whatever is on disk. */
  const openedBy = (note: Note, filePart: string): Target | null => {
    const abs = hrefToAbs(note.abs, filePart);
    if (!abs || !elsewhere.has(pathKey(abs))) {
      const matches = viewer.linkMatcher(note.from, filePart);
      const entry = linkable.find((e) => matches(e.path));
      if (entry) return { label: entry.path, abs: resolveEntryPath(pad.dir, entry) };
    }
    return abs ? { label: labelOf(abs), abs } : null;
  };

  const parsed = new Map<string, Promise<ParsedNote>>();
  const parse = (abs: string) => {
    const key = pathKey(abs);
    let note = parsed.get(key);
    if (!note) {
      note = Bun.file(abs).text().then((s) => parseNote(s, linkable));
      parsed.set(key, note);
    }
    return note;
  };

  const lintNote = async (note: Note): Promise<LintProblem[]> => {
    const out: LintProblem[] = [];
    const report = (rule: LintRule, line: number, message: string) => out.push(problem(rule, note.label, line, message));
    const { links } = await parse(note.abs);

    for (const { kind, dest, line } of links) {
      if (kind === "wikilink") {
        report("broken-link", line, `wikilink [[${dest}]] matches no registered file`);
        continue;
      }
      const bare = bareDest(dest);
      if (isRemote(bare)) continue;
      if (kind === "image") {
        const tries = [imageSrcToken(dest), bare, bare.replace(/[?#].*$/, "")];
        const found = tries.some((t) => stat(/^file:/i.test(t) ? (hrefToAbs(note.abs, t) ?? "") : inlineAssetPath(t, dirname(note.abs))));
        if (!found) report("broken-link", line, `image "${bare}" does not exist`);
        continue;
      }
      const at = bare.indexOf("#");
      const filePart = at < 0 ? bare : bare.slice(0, at);
      const hash = at < 0 ? "" : decodeFragment(bare.slice(at + 1));
      const opened = filePart ? openedBy(note, filePart) : note;
      if (!opened || !stat(opened.abs)) {
        report("broken-link", line, `link to "${bare}": file does not exist`);
      } else if (hash && isMarkdown(opened.abs) && isFile(opened.abs)) {
        const { ids } = await parse(opened.abs);
        if (!ids.has(hash)) report("missing-heading", line, `no heading "#${hash}" in ${opened.label}`);
      }
    }
    return out.sort((a, b) => a.line - b.line);
  };

  const notes = new Map<string, Note>();
  for (const e of entries) {
    const abs = resolveEntryPath(pad.dir, e);
    if (isMarkdown(e.src ?? e.path) && isFile(abs)) notes.set(pathKey(abs), { label: e.path, from: e.path, abs });
  }
  for (const abs of (await findNotes(pad.dir)).sort()) {
    const label = labelOf(abs);
    // The viewer opens an unregistered file under its bare name (buildLinkedView).
    if (!notes.has(pathKey(abs))) notes.set(pathKey(abs), { label, from: basename(abs), abs });
  }
  return [...problems, ...(await Promise.all([...notes.values()].map(lintNote))).flat()];
}
