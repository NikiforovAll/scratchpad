// Build the viewer HTML page. The CLI does all file I/O here and embeds the pad
// data + file contents into one HTML string, so glimpse and the browser fallback
// render identically with no round-trips. highlight.js and mermaid load from a
// pinned CDN, added CONDITIONALLY — hljs only when a pad has code, mermaid only
// when a ```mermaid block is present.

import { stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../../package.json" with { type: "json" };
import { FONT_PRESETS, type FontSlot, MEASURE_DEFAULT, MEASURE_MAX, MEASURE_MIN, READING_FONTS, READING_SIZES, SIDEBAR_SIDES, type ScratchConfig } from "../config.ts";
import { type Pad, type SetRole, exportFileSlug, pathKey, resolveEntryPath, toPosix } from "../discovery.ts";
import { type Comment, DEFAULT_TYPE, type FileEntry, type Layout, MANIFEST_NAME } from "../manifest.ts";
import { type CommentItem, decodeEntities, toCommentItems } from "../comments.ts";
import { UI_FONT_CSS_CDN, subsetsFor, uiFontCss } from "./fonts.ts";
import { KIT_CSS, KIT_SVG_DEFS } from "./kit.ts";
import { COLOR_THEMES, DEFAULT_COLOR_THEME, THEME_CSS } from "./theme.ts";

// Pinned CDN builds (version + SRI) live in vendor-manifest.ts — the single source
// of truth shared with scripts/fetch-vendor.ts (offline cache). The script-global
// builds set window.hljs / window.mermaid / window.katex; if they fail to load
// (online page, offline) the client degrades gracefully (plain code + raw source).
import {
  EXCA_EDITOR_CDN,
  HLJS_CDN,
  HLJS_THEME_DARK,
  HLJS_THEME_LIGHT,
  KATEX_CDN,
  KATEX_CSS,
  MERMAID_CDN,
} from "./vendor-manifest.ts";
// Static import is safe: the module itself is light — the excalidraw dependency
// only loads inside renderExcalidrawSvg, so non-drawing pads never pay for it.
import { EXCALIDRAW_EXT, parseScene, renderExcalidrawSvg } from "../excalidraw.ts";

const MAX_EMBED_BYTES = 5 * 1024 * 1024; // skip embedding text/code content above this
// Images get a far larger budget than text — a single screenshot routinely
// exceeds 512KB, and embedding it is the only way it survives an export over
// file://. Base64 inflates bytes ~33%, so this is the on-disk source ceiling.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"]);
const MD_EXT = new Set([".md", ".markdown", ".mdx"]);
const TEXT_EXT = new Set([
  ".txt", ".log", ".csv", ".tsv", ".env", ".ini", ".cfg", ".conf", ".gitignore",
]);
const CODE_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonc", ".py", ".rb",
  ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".swift",
  ".sh", ".bash", ".zsh", ".ps1", ".sql", ".yaml", ".yml", ".toml", ".xml",
  ".css", ".scss", ".less", ".vue", ".svelte", ".lua", ".r", ".scala", ".dart",
]);
// Rendered in a sandboxed iframe (scripts disabled) rather than as source.
const HTML_EXT = new Set([".html", ".htm"]);
// Scene JSON is the stored source of truth; the page embeds only the SVG
// rendered server-side (src/excalidraw.ts), so exports carry no excalidraw code.
// Rendered SVGs are memoized per file (keyed by mtime+size) — buildView runs on
// every watcher event / reload, and a full excalidraw render (rasterizer + font
// subsetting) per drawing per rebuild would make touching an unrelated note
// re-render every scene in the session.
const EXCA_SVG_CACHE = new Map<string, { key: string; uri: string }>();

// Text-vs-binary sniffing for unknown extensions: how much of the head to read,
// and one shared strict decoder (constructing one per file adds up over a scan).
const SNIFF_BYTES = 8192;
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon",
};

type Kind = "markdown" | "code" | "image" | "text" | "html" | "binary" | "toolarge";

export interface FileView {
  path: string;
  /** Absolute on-disk path (resolves manifest `src`); used for copy-full-path. */
  abs: string;
  registered: boolean;
  /** Linked from outside the pad — content read from the manifest `src`. */
  external?: boolean;
  title?: string;
  description?: string;
  tags?: string[];
  type?: string;
  /** Visual group header the file sits under (absent = ungrouped). */
  group?: string;
  kind: Kind;
  /** language hint for code files (extension without dot). */
  lang?: string;
  /** text content for markdown/code/text; data URI for image; null otherwise. */
  content: string | null;
  /** For markdown: raw inline-image src → embedded data URI, so `![](rel)` refs
   * survive an export over file://. Absent when the doc has no local images. */
  assets?: Record<string, string>;
  /** ISO timestamps from the file on disk (manifest has only pad-level dates). */
  created?: string;
  updated?: string;
  /** Raw .excalidraw scene JSON (content holds the rendered SVG data URI). The
   * live viewer's in-place editor opens from this; exports just carry it inert. */
  source?: string;
  /** .excalidraw scene with no elements — the viewer shows a placeholder notice
   * instead of the invisible blank SVG (content stays null). */
  emptyScene?: boolean;
  /** Inline comments from the manifest (quote-anchored; see manifest.ts). */
  comments?: Comment[];
  /** Comments resolved against the source (file:line, heading, context) at render
   * time — the CLI's `comments --json` shape, embedded so the viewer's Ctrl+Alt+C
   * can copy it synchronously (no host round-trip = clipboard activation survives). */
  commentsExport?: CommentItem[];
  /** Manifest-hidden entry included only via a session reveal (see Reloader.reveal). */
  hidden?: boolean;
}
export interface PadView {
  name: string;
  id?: string;
  dir: string;
  files: FileView[];
  /** Optional group ordering/collapse hint from the manifest (see manifest.ts). */
  layout?: Layout;
  /** Paths of manifest-hidden entries NOT in `files` (paths only — no content, so
   * nothing leaks into exports). Lets the client recognize a link to a hidden file
   * and ask the host to reveal it for the session. */
  hiddenPaths?: string[];
  /** Unregistered files the pad's documents link to, keyed by absolute posix path
   * (see collectLinkedViews). Export-only: a live page asks the host on click. */
  linked?: Record<string, FileView>;
  /** "<file path>::<href as written, sans #fragment>" → key into `linked`, so the
   * client never resolves paths itself (the server did, once, with node:path). */
  linkKeys?: Record<string, string>;
  /** The pad's role when the view is a pad set (see resolvePadSet). */
  set?: SetRole;
  /** "<file path>::<href as written, sans #fragment>" → the registered file
   * another pad of the view holds at that link's target. */
  xrefs?: Record<string, { dir: string; path: string }>;
}

/** Links from each pad's documents to files registered in OTHER pads of the view,
 * resolved here with node:path so the client only looks them up. */
function collectCrossPadLinks(view: PadView[]): void {
  if (view.length < 2) return;
  const owner = new Map<string, { dir: string; path: string }>();
  for (const p of view) for (const f of p.files) owner.set(pathKey(f.abs), { dir: p.dir, path: f.path });
  for (const p of view) {
    const xrefs: Record<string, { dir: string; path: string }> = {};
    for (const { key, abs } of documentLinks(p.files)) {
      const hit = owner.get(pathKey(abs));
      if (hit && hit.dir !== p.dir) xrefs[key] = hit;
    }
    if (Object.keys(xrefs).length) p.xrefs = xrefs;
  }
}

/** Local file links in the files' markdown (`[text](href)`, not images), in HTML
 * files, and in the HTML a markdown file embeds: `key` is
 * "<file path>::<href sans #fragment>", the lookup key the client uses. */
function* documentLinks(files: FileView[]): Generator<{ key: string; abs: string }> {
  for (const f of files) {
    if (!f.content) continue;
    for (const raw of f.kind === "markdown" ? markdownHrefs(f) : f.kind === "html" ? htmlHrefs(f.content) : []) {
      const href = raw.split("#")[0]!;
      const abs = hrefToAbs(f.abs, href);
      if (abs) yield { key: f.path + "::" + href, abs };
    }
  }
}

function* markdownHrefs(f: FileView): Generator<string> {
  for (const m of f.content!.matchAll(/(^|[^!])\[[^\]]*\]\(([^)]+)\)/g)) yield imageSrcToken(m[2]!);
  for (const [src, body] of Object.entries(f.assets ?? {})) {
    if (HTML_EXT.has(extname(src).toLowerCase())) for (const href of htmlHrefs(body)) yield embedHref(src, href);
  }
}

/** A network path is left out: an export reads the files these links name, and reading
 * one sends the user's Windows credentials to the host an untrusted page picked. */
function* htmlHrefs(html: string): Generator<string> {
  for (const m of html.matchAll(/<a\s(?:[^<>]*?\s)?(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const href = decodeEntities(m[1] ?? m[2] ?? m[3]!).trim();
    if (!isNetworkHref(href)) yield href;
  }
}

// These three also run in the client page (CLIENT_TAIL_JS emits their source).
export function decodeFragment(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function isNetworkHref(href: string): boolean {
  try { href = decodeURI(href); } catch {}
  return /^[\s<]*([\\/]{2}|file:(?!\/\/\/[^\\/]))/i.test(href);
}

/** A link in an embedded page, rewritten as if its markdown file held it. */
function embedHref(src: string, href: string): string {
  return /^([\\/]|[a-z][a-z0-9+.-]*:)/i.test(href) ? href : src.replace(/[^\\/]*$/, "") + href;
}

/** Every FileView the page may render — sidebar files plus link-embedded ones. */
function allViews(view: PadView[]): FileView[] {
  return view.flatMap((p) => [...p.files, ...Object.values(p.linked ?? {})]);
}

/** Absolute path a markdown link points at, resolved from the linking doc's
 * on-disk location; null for non-file schemes. The one place this rule lives —
 * the live peek (resolvePeek) and the export embed (collectLinkedViews) must
 * agree or the same link would open in one and toast in the other. */
export function hrefToAbs(fromAbs: string, href: string): string | null {
  let h = href.split("#")[0]!.trim().replace(/^<|>$/g, "");
  if (!h || /^(https?:|mailto:|data:|\/\/)/i.test(h)) return null;
  if (/^file:\/\//i.test(h)) {
    try {
      h = fileURLToPath(h);
    } catch {
      return null;
    }
  }
  try {
    h = decodeURI(h);
  } catch {
    // malformed escape — a stray % is still a legitimate filename char
  }
  return isAbsolute(h) ? h : resolve(dirname(fromAbs), h);
}

/** Base64 data URI for an embedded image's bytes (shared by the registered-file
 * and inline-markdown embed paths). */
function imageDataUri(buf: Buffer, ext: string): string {
  return `data:${MIME[ext] ?? "application/octet-stream"};base64,${buf.toString("base64")}`;
}

/** Extract the bare src token from an ![](...) destination — drops an optional
 * "title" and surrounding <...>. Must mirror the client's extraction so the
 * server-built asset key matches the client lookup. */
export function imageSrcToken(raw: string): string {
  let s = raw.trim();
  const sp = s.search(/\s/);
  if (sp >= 0) s = s.slice(0, sp);
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
  return s;
}

/** Absolute path of an inline `![](src)` asset, relative to the doc's dir. */
export function inlineAssetPath(src: string, baseDir: string): string {
  let rel = src;
  try {
    rel = decodeURIComponent(src); // paths may be percent-encoded (e.g. %20)
  } catch {
    // malformed escape — fall back to the raw token
  }
  return isAbsolute(rel) ? rel : resolve(baseDir, rel);
}

/** Embed each local file referenced by a markdown `![alt](src)` so the page stays
 * self-contained, keyed by raw src. Images become a data URI; a local `.html` ref
 * becomes its raw markup (rendered live in a sandboxed iframe client-side — md stays
 * prose, the diagram is its own loose file, NOT a manifest entry). Remote/scheme refs
 * and other types are left for the browser; missing/oversized files are skipped.
 * Resolves relative to the doc's dir. */
async function embedInlineAssets(markdown: string, baseDir: string): Promise<Record<string, string>> {
  const assets: Record<string, string> = {};
  // ![alt](src) — src is everything up to the first whitespace ("title" follows)
  // or the closing paren. Local regex (not module-level) so the /g lastIndex is
  // never shared across the concurrent scanPadFiles map.
  for (const m of markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    const src = imageSrcToken(m[1]!);
    if (!src || src in assets) continue; // assets dedups by key
    if (/^(https?:|data:|file:|\/\/)/i.test(src)) continue;
    const ext = extname(src).toLowerCase();
    const isImage = IMAGE_EXT.has(ext), isHtml = HTML_EXT.has(ext);
    if (!isImage && !isHtml) continue;
    const file = Bun.file(inlineAssetPath(src, baseDir));
    if (file.size > (isImage ? MAX_IMAGE_BYTES : MAX_EMBED_BYTES)) continue; // 0 for a missing file → falls through to the read
    try {
      assets[src] = isImage
        ? imageDataUri(Buffer.from(await file.arrayBuffer()), ext)
        : await file.text();
    } catch {
      // missing / unreadable (raced delete, perms) — leave the ref untouched
    }
  }
  return assets;
}

function classifyExt(ext: string): Kind | null {
  if (IMAGE_EXT.has(ext)) return "image";
  if (HTML_EXT.has(ext)) return "html";
  if (MD_EXT.has(ext)) return "markdown";
  if (CODE_EXT.has(ext)) return "code";
  if (TEXT_EXT.has(ext)) return "text";
  return null;
}

/** Classify by filename, not just the last extension. extname() misses both
 * dotfiles (extname(".env") is "") and stacked suffixes (".env.sample"), so walk
 * the dotted segments right to left — a real extension still wins ("app.env.json"
 * is code). null = unknown, which the caller settles by sniffing the bytes. */
export function classify(name: string): Kind | null {
  const parts = basename(name).toLowerCase().split(".");
  for (let i = parts.length - 1; i >= 1; i--) {
    const hit = classifyExt("." + parts[i]);
    if (hit) return hit;
  }
  return null;
}

/** A file is text if it decodes as UTF-8 and carries no NUL byte — the cheap
 * heuristic git uses. Lets any unknown extension still preview. */
function looksTextual(head: Buffer): boolean {
  if (head.includes(0)) return false;
  try {
    UTF8_STRICT.decode(head);
    return true;
  } catch {
    return false;
  }
}

/** Session-only reveal state owned by the Reloader: which manifest-hidden files
 * to include anyway. `revealed` keys come from revealKey below. */
export interface RevealState {
  revealed: Set<string>;
  revealAll: boolean;
}
/** The one place the reveal Set key format is defined (NUL cannot appear in a
 * path, so keys never collide) - reload.ts imports this rather than re-encoding. */
export function revealKey(padDir: string, path: string): string {
  return padDir + "\u0000" + path;
}
function isRevealed(reveal: RevealState | undefined, padDir: string, path: string): boolean {
  return !!reveal && (reveal.revealAll || reveal.revealed.has(revealKey(padDir, path)));
}

/** Read the given manifest entries (buildView decides which — hidden filtering
 * happens there), merged with metadata. Unregistered on-disk files are
 * intentionally not shown. */
async function scanPadFiles(padDir: string, metas: FileEntry[]): Promise<FileView[]> {
  // Files are independent, so read them concurrently; Promise.all keeps the
  // result in manifest.files[] order — the author's deliberate reading order.
  const views = metas.map(async (meta): Promise<FileView> => {
    const path = meta.path;
    // Linked entries carry a label in `path`; classify by the real source filename
    // (its extension) so external files preview by kind, not as "binary/missing".
    const name = meta.src ?? path;
    const ext = extname(name).toLowerCase();
    let kind: Kind = classify(name) ?? "binary";
    let content: string | null = null;
    let source: string | undefined;
    let emptyScene = false;
    // Linked entries read from `src` (outside the pad); the rest from path under the pad dir.
    const abs = resolveEntryPath(padDir, meta);
    const file = Bun.file(abs);
    let created: string | undefined;
    let updated: string | undefined;
    if (await file.exists()) {
      try {
        const st = await stat(abs);
        updated = st.mtime.toISOString();
        // birthtime is 0/epoch (or trails mtime) on filesystems that don't track
        // creation — only surface it when it's a real date.
        if (st.birthtimeMs > 0 && st.birthtimeMs <= st.mtimeMs) {
          created = st.birthtime.toISOString();
        }
      } catch {
        // stat raced a delete/rename — dates just stay absent
      }
      const size = file.size;
      const cap = kind === "image" ? MAX_IMAGE_BYTES : MAX_EMBED_BYTES;
      if (size > cap) {
        kind = "toolarge";
      } else if (ext === EXCALIDRAW_EXT) {
        const text = await file.text();
        source = text;
        try {
          const scene = parseScene(text);
          kind = "image"; // scenes render as images; the catch below overrides
          if (scene.elements.length === 0) {
            // Nothing to render — a blank 40×40 SVG stretched full-width is just
            // invisible whitespace. kind stays "image" (with source) so the live
            // viewer's ✏️ edit entry point still appears over the placeholder.
            emptyScene = true;
          } else {
            const cacheKey = updated ? `${updated}:${size}` : null;
            const cached = EXCA_SVG_CACHE.get(abs);
            if (cacheKey && cached?.key === cacheKey) {
              content = cached.uri;
            } else {
              // 2× so a hand-sized sketch doesn't sit tiny in the card; SVG is
              // vector so nothing blurs, and oversize clamps to the card width.
              const svg = await renderExcalidrawSvg(scene, { scale: 2 });
              content = imageDataUri(Buffer.from(svg), ".svg");
              if (cacheKey) EXCA_SVG_CACHE.set(abs, { key: cacheKey, uri: content });
            }
          }
        } catch {
          // unrenderable scene — show the raw JSON source instead of nothing
          kind = "code";
          content = text;
        }
      } else if (kind === "image") {
        content = imageDataUri(Buffer.from(await file.arrayBuffer()), ext);
      } else if (kind === "binary") {
        // Unknown extension — let the bytes decide, so a dotfile or an
        // unfamiliar suffix still previews when it really is text. Only the
        // sniff window is read until it passes.
        const head = Buffer.from(await file.slice(0, SNIFF_BYTES).arrayBuffer());
        if (looksTextual(head)) {
          kind = "text";
          content = await file.text();
        }
      } else {
        content = await file.text();
      }
    } else {
      kind = "binary";
      content = null;
    }
    // Markdown may reference local images / html diagrams by relative path; embed
    // them so the page stays self-contained (esp. an export, where the file isn't
    // on disk).
    let assets: Record<string, string> | undefined;
    if (kind === "markdown" && content) {
      const embedded = await embedInlineAssets(content, dirname(abs));
      if (Object.keys(embedded).length) assets = embedded;
    }
    return {
      path,
      abs,
      registered: true,
      external: !!meta.src,
      title: meta.title,
      description: meta.description,
      tags: meta.tags,
      type: meta.type ?? DEFAULT_TYPE,
      group: meta.group,
      kind,
      lang: kind === "code" ? (ext === EXCALIDRAW_EXT ? "json" : ext.slice(1)) : undefined,
      content,
      source,
      ...(emptyScene ? { emptyScene: true } : {}),
      assets,
      created,
      updated,
      comments: meta.comments,
      // Resolve against the source now (only text content can be located; image
      // data-URIs / binary / oversized are skipped) so the copy shortcut is sync.
      commentsExport:
        meta.comments?.length && content != null && kind !== "image"
          ? toCommentItems(path, content, meta.comments)
          : undefined,
      ...(meta.hidden ? { hidden: true } : {}),
    };
  });
  return Promise.all(views);
}

/** FileView for a file the viewer follows a link to but that no manifest lists —
 * inside the pad or anywhere else on disk. Read through the same pipeline as a
 * linked (`src`) entry, so kinds, size caps and inline-asset embedding match.
 * Null unless `abs` is a regular file. */
export async function buildLinkedView(abs: string): Promise<FileView | null> {
  try {
    if (!(await stat(abs)).isFile()) return null;
  } catch {
    return null;
  }
  const name = basename(abs);
  const [v] = await scanPadFiles(dirname(abs), [{ path: name, src: abs, title: name }]);
  return { ...v!, registered: false };
}

/** Files that the pad's markdown links to (`[text](href)`, local, not an image)
 * but that no manifest lists — in the pad dir or anywhere else on disk. One
 * level deep: a linked doc's own links are not followed, or an export could pull
 * in an unbounded slice of the disk. Targets in `known` (files registered in any
 * pad of the view) are skipped: the click handler finds those first. */
async function collectLinkedViews(
  files: FileView[],
  known: Set<string>,
): Promise<Pick<PadView, "linked" | "linkKeys">> {
  const linkKeys: Record<string, string> = {};
  for (const { key, abs } of documentLinks(files)) if (!known.has(pathKey(abs))) linkKeys[key] = toPosix(abs);
  const linked: Record<string, FileView> = {};
  await Promise.all(
    [...new Set(Object.values(linkKeys))].map(async (key) => {
      const v = await buildLinkedView(key);
      if (v) linked[key] = v;
    }),
  );
  for (const [k, key] of Object.entries(linkKeys)) if (!linked[key]) delete linkKeys[k];
  return Object.keys(linked).length ? { linked, linkKeys } : {};
}

/** `linked`: also embed unregistered files the pad's markdown links to (see
 * collectLinkedViews). Exports need it — no host is there to read them on click;
 * the live viewer asks the host instead (resolvePeek) and keeps the page small. */
export async function buildView(
  pads: Pad[],
  reveal?: RevealState,
  opts: { linked?: boolean } = {},
): Promise<PadView[]> {
  const view: PadView[] = await Promise.all(
    pads.map(async (p) => {
      // One partition decides visibility: `hidden` entries stay registered in the
      // manifest and never reach the viewer, unless a session reveal (RevealState)
      // asked for them — then they're scanned like any other file, just flagged.
      const shown: FileEntry[] = [];
      const hiddenPaths: string[] = [];
      for (const m of p.manifest.files) {
        if (!m.hidden || isRevealed(reveal, p.dir, m.path)) shown.push(m);
        else hiddenPaths.push(m.path);
      }
      const files = await scanPadFiles(p.dir, shown);
      return {
        name: p.manifest.name,
        id: p.manifest.id,
        dir: p.dir,
        files,
        ...(p.manifest.layout ? { layout: p.manifest.layout } : {}),
        ...(hiddenPaths.length ? { hiddenPaths } : {}),
        ...(p.set ? { set: p.set } : {}),
      };
    }),
  );
  collectCrossPadLinks(view);
  if (opts.linked) {
    const known = new Set(view.flatMap((p) => p.files.map((f) => pathKey(f.abs))));
    await Promise.all(view.map(async (p) => Object.assign(p, await collectLinkedViews(p.files, known))));
  }
  return view;
}

const MERMAID_RE = /```[ \t]*mermaid\b/;
// TeX math: $$display$$ (one line or multi-line) OR inline $…$. The inline arm
// requires non-space adjacency to the delimiters and a non-word/non-$ char
// outside them, so prose currency ("$5 and $10") doesn't trip it. Kept in sync
// with the client extractor in mdInline/renderMarkdown; a drift only over- or
// under-loads the bundle (the client still degrades to raw source).
const MATH_RE = /\$\$[\s\S]+?\$\$|(?<![\\\w$])\$(?=\S)(?:\\.|[^$\n\\])+?(?<=\S)\$(?![\w$])/;

/** Opening tag of the pad data island. `scratch import` finds the payload by
 * this exact string; CLIENT_JS re-spells it inline (the export purity test scans
 * the client source for the id= literal). */
export const DATA_ISLAND_OPEN = '<script id="data" type="application/json">';

/** The embedded data island, escaped for inline <script> AND safe as an eval arg. */
export function payloadJson(view: PadView[], rootLabel: string): string {
  return JSON.stringify({ pads: view, rootLabel }).replace(/</g, "\\u003c");
}

/** Which vendor bundles a view requires — used to decide in-place vs full reload. */
export function bundleNeeds(view: PadView[]): { hljs: boolean; mermaid: boolean; math: boolean } {
  const all = allViews(view);
  return { hljs: needsHljs(all), mermaid: needsMermaid(all), math: needsMath(all) };
}

function needsHljs(files: FileView[]): boolean {
  // Any code file, or any markdown (rendered fences AND the raw markdown source
  // view are both syntax-highlighted), needs the hljs bundle inlined.
  return files.some(
    (f) => f.content != null && (f.kind === "code" || f.kind === "markdown" || f.kind === "html"),
  );
}
function needsMermaid(files: FileView[]): boolean {
  return files.some((f) => f.kind === "markdown" && f.content != null && MERMAID_RE.test(f.content));
}
function needsMath(files: FileView[]): boolean {
  return files.some((f) => f.kind === "markdown" && f.content != null && MATH_RE.test(f.content));
}

/** Viewer settings embedded into the page (persisted in the user config file).
 * Derived from ScratchConfig.ui so the shapes can't drift; frameless is a
 * launch-time concern, only the theme pair is required, and everything else is
 * optional here (renderHtml defaults each) so partial call sites keep working —
 * and new ui fields become optional automatically. */
export type UiSettings = Pick<ScratchConfig["ui"], "themeMode" | "colorTheme"> &
  Partial<Omit<ScratchConfig["ui"], "themeMode" | "colorTheme" | "frameless">>;

const FONT_VARS: Record<FontSlot, string> = { prose: "--read", heading: "--serif", mono: "--mono" };

const DEFAULT_UI: UiSettings = {
  themeMode: "system",
  colorTheme: DEFAULT_COLOR_THEME,
  starredThemes: [],
  gridStyle: "dots",
  wideMode: false,
  fontPreset: "system",
  readingFont: "sans",
  readingSize: "m",
  measure: MEASURE_DEFAULT,
  sidebarCollapsed: false,
  sidebarSide: "left",
  topbarCollapsed: false,
  autoReload: true,
};

export async function renderHtml(
  view: PadView[],
  rootLabel: string,
  ui: UiSettings = DEFAULT_UI,
  opts: { exportMode?: boolean; offline?: boolean; pinned?: (keyof UiSettings)[] } = {},
): Promise<string> {
  // The raw .excalidraw scene JSON (`source`) rides along in exports too: the
  // page can't edit it, but `scratch import` needs it to restore the file.
  const data = payloadJson(view, rootLabel);
  const titleName = view.length === 1 ? view[0]!.name : rootLabel;
  // Suggested filename for in-viewer save — the same slug `scratch export` writes.
  const exportName = exportFileSlug(view.length === 1 ? view[0]!.name : null, rootLabel);
  // Zoom is a per-machine reading preference, not a property of the pad, so an
  // export starts at 100% rather than at the exporting machine's factor. The
  // in-page zoom controls still work (and persist to the reader's localStorage).
  const zoom = opts.exportMode ? 1 : (ui.zoom ?? 1);
  const gridStyle = ui.gridStyle ?? "dots";
  const wideMode = ui.wideMode ?? false;
  const fontPreset = ui.fontPreset ?? "system";
  const readingFont = ui.readingFont ?? "sans";
  const readingSize = ui.readingSize ?? "m";
  const measure = ui.measure ?? MEASURE_DEFAULT;
  // Inline style beats every preset and reading-font rule in THEME_CSS.
  const fontStyle = Object.entries(ui.fonts ?? {}).map(([slot, v]) => `${FONT_VARS[slot as FontSlot]}: ${v}`);
  const rootStyle = [zoom === 1 ? "" : `zoom: ${zoom}`, measure === MEASURE_DEFAULT ? "" : `--measure-ch: ${measure}`, ...fontStyle].filter(Boolean).join("; ");
  // Collapsed panes are baked into the boot markup (not applied by the client)
  // so a remembered-collapsed sidebar/topbar never flashes open on first paint.
  const sidebarCollapsed = ui.sidebarCollapsed ?? false;
  const topbarCollapsed = ui.topbarCollapsed ?? false;
  const sidebarSide = ui.sidebarSide ?? "left";
  // Theme axes the exporter chose EXPLICITLY (`scratch export --theme/--mode`), as
  // opposed to inherited from its config: the client skips its localStorage seed for
  // these (see the SETTINGS comment for why that matters on file://). Boot seed only —
  // the in-page picker still works, it just doesn't survive a reload here.
  const pinned = (opts.exportMode ? (opts.pinned ?? []) : []).join(" ");
  // Persisted theme/zoom land on <html> server-side so the first paint is
  // already correct (no flash). "system" stays attribute-less until the client
  // resolves prefers-color-scheme — same dark-first default as today.
  const htmlAttrs =
    ` data-color-theme="${escapeHtml(ui.colorTheme)}"` +
    ` data-grid="${escapeHtml(gridStyle)}"` +
    (fontPreset === "system" ? "" : ` data-fonts="${escapeHtml(fontPreset)}"`) +
    (readingFont === "sans" ? "" : ` data-read="${escapeHtml(readingFont)}"`) +
    (readingSize === "m" ? "" : ` data-read-size="${escapeHtml(readingSize)}"`) +
    (ui.themeMode === "system" ? "" : ` data-theme="${ui.themeMode}"`) +
    (wideMode ? " data-wide" : "") +
    (sidebarSide === "right" ? ' data-sidebar="right"' : "") +
    // Static export: no host listens, so the page file is the comment store.
    // The client keys "save a copy" behavior off this attribute, and it rides
    // along when the page re-saves itself, so saved copies stay exports.
    (opts.exportMode ? " data-export" : "") +
    (pinned ? ` data-theme-pinned="${escapeHtml(pinned)}"` : "") +
    ` data-export-name="${escapeHtml(exportName)}"` +
    (rootStyle ? ` style="${escapeHtml(rootStyle)}"` : "");
  // NOT part of payloadJson: __scratchReload diff-compares the data island to
  // detect "no changes", and settings must not break that.
  const settingsJson = JSON.stringify({
    ...ui,
    starredThemes: ui.starredThemes ?? [],
    gridStyle,
    wideMode,
    fontPreset,
    readingFont,
    readingSize,
    measure,
    sidebarCollapsed,
    sidebarSide,
    topbarCollapsed,
    zoom,
    autoReload: ui.autoReload ?? true,
  }).replace(/</g, "\\u003c");

  let vendor = "";
  let vendorCss = "";
  const needs = bundleNeeds(view);
  if (opts.offline) {
    // Self-contained export: inline the pinned vendor bytes (no CDN, no network).
    // Bytes come from the gitignored build cache module scripts/fetch-vendor.ts
    // generates (run `bun run vendor`/`build`). Imported dynamically so the normal
    // CDN path never needs it and a missing cache only affects --offline.
    //
    // JS libs ride as a gzip+base64 island that VENDOR_BOOT decompresses in-page
    // (mermaid 3.3MB→~1.2MB) — base64 is JSON/JS-string-safe, so no <-escape needed.
    // BOOT injects each via a Blob-URL <script> ASYNCHRONOUSLY, i.e. AFTER CLIENT_JS
    // captures PRISTINE synchronously, so the save snapshot stays clean and re-saved
    // copies keep these compressed islands. CSS stays inline (gzip barely helps once
    // the woff2 fonts are data: URIs); the <style> ids match the CDN <link> ids so the
    // client's per-theme toggle still works ((HTMLStyleElement).disabled is honored),
    // and they sit BEFORE our own <style>.
    const b = await import("./vendor/bundle.ts");
    const gz: Record<string, string> = {};
    if (needs.hljs) gz.hljs = b.HLJS_JS_GZ;
    if (needs.mermaid) gz.mermaid = b.MERMAID_JS_GZ;
    if (needs.math) gz.katex = b.KATEX_JS_GZ;
    if (Object.keys(gz).length) {
      vendor += `<script id="vendor-gz" type="application/json">${JSON.stringify(gz)}</script>\n`;
      vendor += `<script>${VENDOR_BOOT}</script>\n`;
    }
    if (needs.hljs) {
      vendorCss += `<style id="hljs-dark">${b.HLJS_THEME_DARK_CSS}</style>\n`;
      vendorCss += `<style id="hljs-light">${b.HLJS_THEME_LIGHT_CSS}</style>\n`;
    }
    if (needs.math) vendorCss += `<style id="katex-css">${b.KATEX_CSS}</style>\n`;
    // UI fonts as data: URIs, limited to the subsets the pad's text uses (latin is
    // always in). Comments a reader adds later in another script fall back to the
    // system font in the stack. Only the exporter's reading font is embedded; a
    // reader who switches it gets the system sans/serif from the stack. The system
    // preset embeds none, and a reader who switches to bundled gets the fallbacks.
    if (fontPreset === "bundled") {
      const fontCss = uiFontCss({ b64: b.UI_FONT_B64, only: subsetsFor(data), reading: readingFont });
      vendorCss += `<style id="ui-fonts">${fontCss}</style>\n`;
    }
  } else {
    // CDN tags are blocking (no defer) so window.hljs/window.mermaid are ready
    // before the client script runs. SRI + crossorigin guard integrity; on load
    // failure the client degrades gracefully.
    const cdnTag = (c: { url: string; sri: string }) =>
      `<script src="${c.url}" integrity="${c.sri}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>\n`;
    if (needs.hljs) vendor += cdnTag(HLJS_CDN);
    if (needs.mermaid) vendor += cdnTag(MERMAID_CDN);
    if (needs.math) vendor += cdnTag(KATEX_CDN);

    // hljs theme stylesheets, placed BEFORE our <style> so equal-specificity
    // overrides (e.g. transparent .hljs background) win without !important. Both
    // present with an id; the client enables exactly one per the active theme.
    const cssLink = (id: string, c: { url: string; sri: string }) =>
      `<link id="${id}" rel="stylesheet" href="${c.url}" integrity="${c.sri}" crossorigin="anonymous" referrerpolicy="no-referrer" />\n`;
    if (needs.hljs) {
      vendorCss += cssLink("hljs-dark", HLJS_THEME_DARK);
      vendorCss += cssLink("hljs-light", HLJS_THEME_LIGHT);
    }
    // KaTeX CSS is theme-agnostic (math inherits the page `color`), so a single
    // link — no light/dark pair like hljs.
    if (needs.math) vendorCss += cssLink("katex-css", KATEX_CSS);
    vendorCss += `<style id="ui-fonts">${UI_FONT_CSS_CDN}</style>\n`;
  }
  // In-place Excalidraw editor CDN roots — injected ONLY into the live viewer.
  // Exports carry zero excalidraw references (code AND urls; the offline test
  // asserts no CDN hostname appears), and the client gates the edit button on
  // this island's presence, so its absence is what disables editing.
  if (!opts.exportMode) {
    vendor += `<script id="exca-cdn" type="application/json">${JSON.stringify(EXCA_EDITOR_CDN)}</script>\n`;
  }

  // The Save-a-copy button ships in BOTH modes (Ctrl+S in the client script
  // mirrors it). In an export, saving is what persists comments (no write-back
  // channel); in a live viewer it exports a standalone copy of the page — the
  // saved file gets data-export injected so it opens as a real export. The
  // saveDot (unsaved-comments hint) only ever fires in export mode.
  const saveTitle = opts.exportMode
    ? "Save a copy of this page — comments live in the saved file (Shift: this file only)"
    : "Export a copy of this page to a file (Ctrl+S; Shift: this file only)";
  const saveBtn = `<button class="icon-btn" id="saveCopy" title="${saveTitle}" aria-label="Save a copy">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
        <span class="save-dot" id="saveDot" hidden></span>
      </button>
      `;

  return `<!doctype html>
<html lang="en"${htmlAttrs}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>scratch · ${escapeHtml(titleName)}</title>
${vendorCss}<style>${PAGE_CSS}</style>
</head>
<body>
<div class="app">
  <header class="topbar${topbarCollapsed ? " collapsed" : ""}" id="topbar">
    <div class="brand">
      <button class="icon-btn" id="drawerBtn" title="Files ([)" aria-label="Show files">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
      </button>
      <span class="wordmark">scratch<span class="dot">.</span></span>
      <span class="padname" id="padname"></span>
    </div>
    <div class="view-actions">
      <button class="icon-btn" id="reloadBtn" title="Reload from disk (R)" aria-label="Reload">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
      </button>
      <button class="icon-btn" id="themeToggle" title="Toggle theme (T)" aria-label="Toggle theme">
        <svg class="i-dark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/></svg>
        <svg class="i-light" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>
      </button>
      <button class="icon-btn" id="settingsBtn" title="Settings (S)" aria-label="Settings">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
      <div class="more">
        <button class="icon-btn" id="moreBtn" title="More" aria-label="More" aria-haspopup="menu" aria-expanded="false">
          <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
        </button>
        <div class="menu" id="moreMenu" role="menu" hidden>
          <button class="menu-item narrow-only" data-proxy="reloadBtn" role="menuitem">Reload<kbd>R</kbd></button>
          <button class="menu-item narrow-only" data-proxy="themeToggle" role="menuitem">Toggle theme<kbd>T</kbd></button>
          <button class="menu-item narrow-only" data-proxy="settingsBtn" role="menuitem">Settings<kbd>S</kbd></button>
          <button class="menu-item" id="helpBtn" role="menuitem">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><circle cx="12" cy="17" r="0.5" fill="currentColor"/></svg>
            Keyboard shortcuts<kbd>?</kbd>
          </button>
          <a class="menu-item" id="repoLink" role="menuitem" href="https://github.com/nikiforovall/scratchpad" target="_blank">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>
            View on GitHub
          </a>
        </div>
      </div>
      <span class="tb-div" aria-hidden="true"></span>
      ${saveBtn}<button class="icon-btn" id="commentsToggle" title="Comments summary (toggle visibility with C)" aria-label="Comments summary">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <span class="cmt-count" id="cmtCount" hidden></span>
      </button>
      <button class="icon-btn" id="closeBtn" title="Close (q)" aria-label="Close" style="display:none">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
  </header>
  <div class="body">
    <div class="sidebar${sidebarCollapsed ? " collapsed" : ""}" id="sidebar">
      <button class="icon-btn" id="sidebarToggle" title="Collapse sidebar ([)" aria-label="Collapse sidebar">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>
      </button>
      <nav class="tree" id="tree"></nav>
      <div class="appver" title="scratch version">v${escapeHtml(pkg.version)}</div>
    </div>
    <div class="resizer" id="resizer" role="separator" aria-orientation="vertical" title="Drag to resize"></div>
    <div class="stage">
      <main class="preview" id="preview" tabindex="0"></main>
      <aside class="toc" id="toc" aria-label="On this page"></aside>
    </div>
    <div class="drawer-scrim" id="drawerScrim"></div>
    <button class="icon-btn" id="sidebarOpen" title="Show sidebar ([)" aria-label="Show sidebar">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/></svg>
    </button>
  </div>
  ${HELP_MODAL_HTML}
  ${SETTINGS_MODAL_HTML}
  ${GALLERY_MODAL_HTML}
  <div class="modal-scrim picker-scrim" id="pickerModal" style="display:none">
    <div class="modal picker" role="dialog" aria-label="Jump to file">
      <input type="text" id="pickerInput" class="picker-input" placeholder="Jump to file…" autocomplete="off" spellcheck="false">
      <div id="pickerList" class="picker-list" role="listbox"></div>
      <div class="picker-hint"><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close</div>
    </div>
  </div>
  <div class="modal-scrim" id="diagramModal" style="display:none">
    <button class="icon-btn diagram-close" id="diagramClose" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
    <div class="diagram-stage" id="diagramStage"></div>
  </div>
  <button class="icon-btn focus-close" id="focusClose" title="Exit full window (Esc)" aria-label="Exit full window"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
${DATA_ISLAND_OPEN}${data}</script>
<script id="settings" type="application/json">${settingsJson}</script>
<script id="themes" type="application/json">${THEMES_JSON}</script>
<script id="kit" type="application/json">${KIT_JSON}</script>
${vendor}<script>${CLIENT_JS}</script>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

// Theme registry slimmed for the page: id/label + the 4 swatch-dot colors per
// mode. Cards (settings strip AND gallery) are rendered client-side from this
// island — the starred strip changes as stars toggle, so static server markup
// can't carry it. Static registry → build once at module load.
const THEMES_JSON = JSON.stringify(
  COLOR_THEMES.map((t) => ({
    id: t.id,
    label: t.label,
    dark: [t.dark.field, t.dark.surface, t.dark.ember, t.dark.ink1],
    light: [t.light.field, t.light.surface, t.light.ember, t.light.ink1],
  })),
).replace(/</g, "\\u003c");

function settingsModalHtml(): string {
  return `<div class="modal-scrim" id="settingsModal" style="display:none">
    <div class="modal">
      <div class="modal-head"><span>Settings</span><button class="icon-btn" id="settingsClose" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
      <div class="settings-body">
        <div class="settings-section">
          <div class="settings-label">Mode</div>
          <div class="seg" id="modeSeg">
            <button data-mode="light">Light</button>
            <button data-mode="dark">Dark</button>
            <button data-mode="system">System</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Theme</div>
          <div class="theme-grid">
            <div class="starred-cards" id="starredGrid"></div>
            <button class="pbtn browse-themes" id="browseThemes">Browse all themes…</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Background</div>
          <div class="seg" id="gridSeg">
            <button data-grid="off">Off</button>
            <button data-grid="dots">Dots</button>
            <button data-grid="lines">Lines</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Width</div>
          <div class="seg" id="widthSeg">
            <button data-wide="off">Normal</button>
            <button data-wide="on">Wide</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Sidebar</div>
          <div class="seg" id="sideSeg">
            <button data-side="left">Left</button>
            <button data-side="right">Right</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Fonts</div>
          <div class="seg" id="fontsSeg">
            <button data-fonts="system">System</button>
            <button data-fonts="bundled">Bundled</button>
          </div>
        </div>
        <div class="settings-section" id="readSection">
          <div class="settings-label">Reading font</div>
          <div class="seg" id="readSeg">
            <button data-read="sans">Sans</button>
            <button data-read="serif">Serif</button>
            <button data-read="mono">Mono</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Text size</div>
          <div class="seg" id="readSizeSeg">
            <button data-size="s">S</button>
            <button data-size="m">M</button>
            <button data-size="l">L</button>
            <button data-size="xl">XL</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label" title="Refresh the viewer when files change on disk (applies on next launch)">Auto reload</div>
          <div class="seg" id="autoReloadSeg">
            <button data-auto="on">On</button>
            <button data-auto="off">Off</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Contents (O)</div>
          <div class="seg" id="tocSeg">
            <button data-toc="on">On</button>
            <button data-toc="off">Off</button>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-label">Zoom</div>
          <div class="seg" id="zoomSeg">
            <button id="zoomOut" aria-label="Zoom out" title="Zoom out (Ctrl+-)">&minus;</button>
            <button id="zoomReset" title="Reset zoom (Ctrl+0)">100%</button>
            <button id="zoomIn" aria-label="Zoom in" title="Zoom in (Ctrl+=)">+</button>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

/** One help-modal shortcut row: keycaps + label. `combo` joins the keys with a
 * plus (a chord) instead of listing them as alternatives; `live` marks rows
 * that only work against a live host (hidden in file:// exports via .sc-live);
 * `native` marks rows bound only inside the WebView2 host — in a browser those
 * keys ARE the browser's own accelerators and we leave them alone (.sc-native). */
type ShortcutRow = { keys: string[]; label: string; combo?: boolean; live?: boolean; native?: boolean };
type ShortcutGroup = { title: string; rows: ShortcutRow[] };

// The help modal's content, in reading order. Each entry pairs a left and a
// right group onto the same grid rows, so their headings sit level and the
// shorter group of a pair just leaves empty rows.
const SHORTCUT_PAIRS: [ShortcutGroup, ShortcutGroup][] = [
  [
    {
      title: "Navigate",
      rows: [
        { keys: ["↑", "↓"], label: "Next / previous file" },
        { keys: ["←", "→"], label: "Collapse / expand group" },
        { keys: ["Ctrl", "Tab"], combo: true, native: true, label: "Next file, wrapping (Shift: previous)" },
        { keys: ["Ctrl", "K"], combo: true, label: "Jump to file (also Shift+P)" },
      ],
    },
    {
      title: "Zoom",
      rows: [
        { keys: ["Ctrl", "+"], combo: true, label: "Zoom in" },
        { keys: ["Ctrl", "−"], combo: true, label: "Zoom out" },
        { keys: ["Ctrl", "0"], combo: true, label: "Reset zoom" },
      ],
    },
  ],
  [
    {
      title: "Scroll",
      rows: [
        { keys: ["j", "k"], label: "Down / up" },
        { keys: ["d", "u"], label: "Half page down / up" },
        { keys: ["g", "G"], label: "Top / bottom" },
      ],
    },
    {
      title: "Copy",
      rows: [
        { keys: ["Ctrl", "Alt", "C"], combo: true, label: "This page's comments (JSON)" },
        { keys: ["Ctrl", "Shift", "Alt", "C"], combo: true, label: "All comments (JSON)" },
        { keys: ["Shift", "C"], combo: true, live: true, label: "Active file path" },
        { keys: ["Ctrl", "Alt", "P"], combo: true, live: true, label: "Manifest path" },
      ],
    },
  ],
  [
    {
      title: "View",
      rows: [
        { keys: ["v"], label: "Toggle raw / rendered markdown" },
        { keys: ["f"], label: "Expand embed or image under cursor" },
        { keys: ["+", "−", "0"], label: "Scale that embed in / out / fit" },
        { keys: ["o"], label: "Toggle table of contents" },
        { keys: ["c"], label: "Toggle comments" },
        { keys: ["t"], label: "Toggle theme" },
        { keys: ["["], label: "Toggle sidebar" },
        { keys: ["]"], label: "Toggle top bar" },
      ],
    },
    {
      title: "General",
      rows: [
        { keys: ["Ctrl", "S"], combo: true, label: "Save / export a copy" },
        { keys: ["Ctrl", "Shift", "S"], combo: true, label: "Save this file only (no sidebar)" },
        { keys: ["Ctrl", "Alt", "H"], combo: true, live: true, label: "Hide file / unhide a revealed one" },
        { keys: ["h"], live: true, label: "Reveal / re-hide hidden files" },
        { keys: ["r"], live: true, label: "Reload from disk" },
        { keys: ["s"], label: "Settings" },
        { keys: ["?"], label: "Show this help" },
        { keys: ["q"], live: true, label: "Quit (close window)" },
        { keys: ["Esc"], label: "Close dialogs" },
      ],
    },
  ],
];

// Interleaves each pair's rows left-then-right so CSS grid auto-placement lands
// them on shared row tracks (see .shortcuts in theme.ts).
function helpModalHtml(): string {
  const kbd = (k: string) => `<kbd>${k}</kbd>`;
  const keysHtml = (r: ShortcutRow) =>
    r.keys.map(kbd).join(r.combo ? '<span class="sc-plus">+</span>' : "");
  const cells: string[] = [];
  SHORTCUT_PAIRS.forEach(([left, right], pair) => {
    const first = pair === 0 ? " sc-first" : "";
    cells.push(
      `<div class="sc-group sc-l${first}">${left.title}</div><div class="sc-group sc-r${first}">${right.title}</div>`,
    );
    for (let i = 0; i < Math.max(left.rows.length, right.rows.length); i++) {
      for (const [group, side] of [
        [left, "sc-l"],
        [right, "sc-r"],
      ] as const) {
        const row = group.rows[i];
        if (!row) continue;
        const cls = side + (row.live ? " sc-live" : "") + (row.native ? " sc-native" : "");
        cells.push(`<dt class="${cls}">${keysHtml(row)}</dt><dd class="${cls}">${row.label}</dd>`);
      }
    }
  });
  return `<div class="modal-scrim" id="helpModal" style="display:none">
    <div class="modal modal-help">
      <div class="modal-head"><span>Keyboard shortcuts</span><button class="icon-btn" id="helpClose" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
      <dl class="shortcuts">
        ${cells.join("\n        ")}
      </dl>
    </div>
  </div>`;
}

// Both depend only on static data, so build them once at module load instead
// of on every render.
const HELP_MODAL_HTML = helpModalHtml();
const SETTINGS_MODAL_HTML = settingsModalHtml();

// Theme gallery: every theme, each card with a star toggle (max 3 starred —
// those are the cards the settings panel shows). Grid filled client-side from
// the #themes island; scrim sits above the settings scrim so settings stays open.
const GALLERY_MODAL_HTML = `<div class="modal-scrim gallery-scrim" id="galleryModal" style="display:none">
    <div class="modal modal-wide">
      <div class="modal-head"><span>Themes</span><button class="icon-btn" id="galleryClose" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
      <div class="gallery-body"><div class="theme-grid" id="galleryGrid"></div></div>
    </div>
  </div>`;

// Offline (--offline) vendor bootstrap. The JS libs ship gzip+base64 in the
// #vendor-gz island (mermaid 3.3MB→~1.2MB on disk); this decompresses each with
// DecompressionStream and injects it as a Blob-URL <script> so window.hljs/mermaid/
// katex are set in global scope exactly as a real <script src> would. It runs BEFORE
// CLIENT_JS but the actual injection is async (after PRISTINE is captured), so the
// save snapshot never sees the blob scripts. __vendorPending tells enhance() to defer
// mermaid's destructive raw-source fallback until libs land (or fail). On a browser
// without DecompressionStream the promise rejects → CLIENT_JS clears pending and the
// page degrades gracefully (raw code / mermaid source), same as an offline CDN miss.
const VENDOR_BOOT = String.raw`
window.__vendorPending = true;
window.__vendorReady = (function () {
  if (typeof DecompressionStream === 'undefined') return Promise.reject();
  var V; try { V = JSON.parse(document.getElementById('vendor-gz').textContent); } catch (e) { return Promise.resolve(); }
  function gunzip(b64) {
    var bin = atob(b64), n = bin.length, a = new Uint8Array(n);
    for (var i = 0; i < n; i++) a[i] = bin.charCodeAt(i);
    return new Response(new Blob([a]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  function addScript(buf) {
    return new Promise(function (res) {
      var u = URL.createObjectURL(new Blob([buf], { type: 'text/javascript' }));
      var s = document.createElement('script');
      s.onload = s.onerror = function () { URL.revokeObjectURL(u); res(); };
      s.src = u; document.head.appendChild(s);
    });
  }
  return Object.keys(V).reduce(function (p, k) {
    return p.then(function () { return gunzip(V[k]).then(addScript); });
  }, Promise.resolve());
})();
`;

// Comments stay in this file and out of every page. Only whole-line ones: a "//" later in
// a line can be part of a string or a URL.
const stripLineComments = (js: string) => js.replace(/^[ \t]*\/\/.*\n/gm, "");
const stripCssComments = (css: string) => css.replace(/\s*\/\*[\s\S]*?\*\//g, "");

// Comment-anchor matcher. Split out of CLIENT_JS because it has to run in TWO
// documents: the host page (markdown previews) and, for a standalone .html
// preview, inside the sandboxed frame — where an opaque origin means the host
// cannot reach the text at all. CLIENT_JS interpolates this to define the
// functions; CMT_FRAME_SCRIPT ships the same source into the frame as a string,
// so the two documents can never drift into resolving different occurrences.
const CMT_MATCH_JS = stripLineComments(String.raw`
// Closing the browser's find bar selects the match with no mouse event. The page has no
// focus while the bar is open, and the selection can arrive before or after focus returns.
function onFoundSelection(offer) {
  let focusedAt = -Infinity, pressed = false;
  document.addEventListener('mousedown', () => { pressed = true; }, true);
  document.addEventListener('mouseup', () => { pressed = false; }, true);
  window.addEventListener('blur', () => { pressed = false; });
  window.addEventListener('focus', () => { focusedAt = performance.now(); });
  document.addEventListener('selectionchange', () => {
    if (!pressed && (!document.hasFocus() || performance.now() - focusedAt < 500)) offer();
  });
}
// All text nodes under root, excluding SVG (mermaid output) subtrees — anchoring
// inside a diagram is too brittle, so those comments render as orphaned instead.
// script/style source is skipped for a different reason: it is not displayed, so a
// quote can never legitimately come from it, and buildHtmlIndex (src/comments.ts)
// blanks it too — matching it here would resolve to text the CLI cannot see.
function cmtTextNodes(root) {
  const out = [];
  (function walk(n) {
    if (n.nodeType === 3) { out.push(n); return; }
    if (n.nodeType !== 1) return;
    const tag = n.tagName ? n.tagName.toLowerCase() : '';
    if (tag === 'script' || tag === 'style') return;
    if (tag === 'svg' || (n.classList && n.classList.contains('mermaid'))) return;
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
  })(root);
  return out;
}

// Re-find a comment's quote in the container. Multiple occurrences are
// disambiguated by how many chars of prefix/suffix match contiguously from the
// quote's boundary outward; ties keep the first match (deterministic).
function cmtFindAnchor(container, anchor) {
  if (!anchor || !anchor.quote) return null;
  const nodes = cmtTextNodes(container);
  let text = '';
  const starts = nodes.map(n => { const s = text.length; text += n.nodeValue; return s; });
  const q = anchor.quote;
  const hits = [];
  let i = text.indexOf(q);
  while (i !== -1) { hits.push(i); i = text.indexOf(q, i + 1); }
  if (!hits.length) return null;
  let best = hits[0];
  if (hits.length > 1) {
    const p = anchor.prefix || '', s = anchor.suffix || '';
    let bestScore = -1;
    hits.forEach(h => {
      const before = text.slice(Math.max(0, h - p.length), h);
      const after = text.slice(h + q.length, h + q.length + s.length);
      let score = 0;
      for (let k = 1; k <= before.length; k++) { if (p[p.length - k] === before[before.length - k]) score++; else break; }
      for (let k = 0; k < after.length; k++) { if (s[k] === after[k]) score++; else break; }
      if (score > bestScore) { bestScore = score; best = h; }
    });
  }
  return { nodes, starts, start: best, end: best + q.length };
}

// Wrap the matched flat-text range in highlight spans. Markdown nests elements,
// so the range may cross several text nodes — split each at the boundaries and
// wrap the inner piece (find-and-highlight style). Returns the created spans.
function cmtWrap(found, cid) {
  const spans = [];
  for (let ni = 0; ni < found.nodes.length; ni++) {
    const node = found.nodes[ni];
    const ns = found.starts[ni], ne = ns + node.nodeValue.length;
    if (ne <= found.start || ns >= found.end) continue;
    const from = Math.max(found.start, ns) - ns;
    const to = Math.min(found.end, ne) - ns;
    let target = node;
    if (from > 0) target = target.splitText(from);
    if (to - from < target.nodeValue.length) target.splitText(to - from);
    const span = document.createElement('span');
    span.className = 'cmt-hl';
    span.dataset.cid = cid;
    target.parentNode.replaceChild(span, target);
    span.appendChild(target);
    spans.push(span);
  }
  return spans;
}

// Undo cmtWrap: lift each mark's children back out and re-join the split text nodes.
// cid null unwraps every mark. Shared because both documents wrap the same way, so
// they must unwrap the same way — the host adds its own .cmt-note cleanup on top.
function cmtUnwrapIn(root, cid) {
  root.querySelectorAll('.cmt-hl').forEach(sp => {
    if (cid != null && sp.dataset.cid !== cid) return;
    const p = sp.parentNode;
    while (sp.firstChild) p.insertBefore(sp.firstChild, sp);
    p.removeChild(sp);
    if (p.normalize) p.normalize();
  });
}

// Selection → anchor, against a container's flat text. Shared for the same reason
// as the matcher: the frame captures its own selection, the host captures the
// markdown pane's, and both must produce the prefix/suffix the matcher expects.
function cmtAnchorFromRange(container, range) {
  const quote = range.toString();
  if (!quote || !quote.trim()) return null;
  let prefix = '', suffix = '';
  try {
    const pre = container.ownerDocument.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    prefix = pre.toString().slice(-32);
    const post = container.ownerDocument.createRange();
    post.selectNodeContents(container);
    post.setStart(range.endContainer, range.endOffset);
    suffix = post.toString().slice(0, 32);
  } catch (_) {}
  return { quote, prefix, suffix };
}
`);

// Client-side: tree nav, preview switching, minimal markdown renderer, raw/
// rendered toggle, syntax highlighting (if hljs present), mermaid (if present),
// and auto-detected theme. Kept dependency-free; vendored libs are optional.
const CLIENT_HEAD_JS = String.raw`
let DATA = JSON.parse(document.getElementById('data').textContent);
const FONT_PRESETS = ${JSON.stringify(FONT_PRESETS)};
const READING_FONTS = ${JSON.stringify(READING_FONTS)};
const READING_SIZES = ${JSON.stringify(READING_SIZES)};
const SIDEBAR_SIDES = ${JSON.stringify(SIDEBAR_SIDES)};
const MEASURE_MIN = ${MEASURE_MIN}, MEASURE_DEFAULT = ${MEASURE_DEFAULT}, MEASURE_MAX = ${MEASURE_MAX};
const validMeasure = (v) => Number.isInteger(v) && v >= MEASURE_MIN && v <= MEASURE_MAX;
// Static export (scratch export bakes data-export onto <html>): no host listens,
// so the page file itself is where comments persist. Capture the pristine source
// now, before any rendering mutates the DOM — saveCopy() splices the live DATA
// back into this string instead of re-serializing the mutated document. Captured
// in every mode: a live viewer's Ctrl+S exports a copy off this same snapshot.
const EXPORT_MODE = document.documentElement.hasAttribute('data-export');
// Stamped by a one-file save (Ctrl+Shift+S, see saveCopy): this page holds a
// single file and hides the tree in CSS.
const SOLO = document.documentElement.hasAttribute('data-solo');
const PRISTINE = '<!doctype html>\n' + document.documentElement.outerHTML;
// Whether a host is listening for write-backs — the single answer every
// persistence path consults (postToHost, and the settings seed below). Keyed off
// EXPORT_MODE and not the protocol alone: an export is equally hostless over
// file:// and over http (embedded in a page, on a static host), where it would
// otherwise have a live viewer's protocol but no route behind it.
const HAS_HOST = !EXPORT_MODE && ((window.chrome && window.chrome.webview) || /^https?:$/.test(location.protocol));
// The browser server rejects any request without the token it put in the page URL.
const HOST_TOKEN = (() => { try { return new URLSearchParams(location.search).get('t'); } catch (_) { return null; } })();
const hostUrl = (p) => HOST_TOKEN ? p + (p.indexOf('?') < 0 ? '?' : '&') + 't=' + encodeURIComponent(HOST_TOKEN) : p;

// Wrap an author HTML doc/fragment as srcdoc for a sandboxed iframe (used by
// ![](file.html) embeds). color-scheme follows the host theme; a ResizeObserver
// posts content height up so the parent can size the frame to its content (see the
// message listener in enhance). Runs in an opaque-origin iframe — no host access.
// Static embed kit (tokens + classes + #arrow marker), read once from the #kit
// island. See kit.ts.
const KIT = (function () {
  try { return JSON.parse(document.getElementById('kit').textContent); }
  catch (_) { return { css: '', defs: '' }; }
})();
// Static frame script: posts content height up (ResizeObserver) so the parent can
// size the frame, and forwards keystrokes up so the host's shortcuts (t/s/?/…) still
// fire when focus is inside the frame (an iframe otherwise swallows them; keys typed
// into the frame's own inputs are left alone). A key the page handled stays there, except
// Esc, which must always leave full window. Fully static — built once, not per
// embed. srcdoc auto-wraps content in a document, so no doctype/html/head/body
// scaffolding. The script tags are built as '<' + 'script>' so no literal script-tag
// (least of all a closing one) appears in this source — this whole block is itself
// emitted inside the host page's own script element, where a closing tag would end it.
const KEY_RELAY = 'addEventListener("keydown",function(e){var x=e.target;if(x&&(x.tagName==="INPUT"||x.tagName==="TEXTAREA"||x.isContentEditable))return;if(e.defaultPrevented&&e.key!=="Escape")return;parent.postMessage({__scratchKey:1,key:e.key,code:e.code,used:e.defaultPrevented,ctrlKey:e.ctrlKey,metaKey:e.metaKey,altKey:e.altKey,shiftKey:e.shiftKey},"*");});';
const LINK_RELAY = 'function H(id){var t=id&&(document.getElementById(id)||document.getElementsByName(id)[0]);'
  + 'if(t)t.scrollIntoView();else if(!id||id==="top")scrollTo(0,0);}'
  + 'function L(e){if(e.defaultPrevented||e.button>1)return;'
  + 'var a=e.composedPath().find(function(n){return/^(a|area)$/.test(n.localName);}),h=a&&(a.getAttribute("href")||a.getAttribute("xlink:href"));'
  + 'if(h==null)return;h=h.trim();if(/^[a-z][a-z0-9+.-]+:/i.test(h)&&!/^(https?|mailto|file):/i.test(h))return;e.preventDefault();'
  + 'if(h&&h[0]!=="#")parent.postMessage({__scratchLink:1,href:h},"*");'
  + 'else{h=h.slice(1);try{h=decodeURIComponent(h);}catch(_){}H(h);}}'
  + 'addEventListener("click",L);addEventListener("auxclick",L);';
// Scale (fit-to-width / +/-) inside a frame. The HOST decides the factor — only it
// knows the frame's box — and the frame applies it and reports its NATURAL size back.
// transform:scale, not CSS zoom: zoom reflows, so fitting a wide table would re-wrap
// it into a tall one instead of shrinking it, and layout metrics stay natural under a
// transform, so one measurement serves every factor. M() is that one measurement, and
// P() posts it: the overflow decision below and the height the host sizes the frame to
// must never disagree about how tall this document is.
// Overflow is then pinned per axis, and the two axes know different things:
//   x — only when the SCALED width really fits, so the 1px of rounding slack can't
//       leave a scrollbar behind. A factor that hit the host's floor (a table many
//       times wider than the box) keeps its scrollbar rather than hide what it can't
//       show.
//   y — whenever the frame is NOT boxed, at every factor: the host sizes it from the
//       reported height, so the page fits by construction. Unpinned, a transient
//       scrollbar re-wrapped text at a line breakpoint and the resize loop flickered
//       forever; under a transform the shorter frame also scrolled its full-size
//       document. A boxed frame (full window, standalone preview, embed-boxed) is
//       sized by CSS, where tall content really is cut off, so it keeps its
//       scrollbar. An inline embed starts pinned: the first zoom message may never
//       come.
const FRAME_ZOOM = 'var Z=1;'
  + 'function M(){var d=document.documentElement,b=document.body;return{'
  + 'h:Math.max(d.scrollHeight,b?b.scrollHeight:0,b?b.offsetHeight:0),'
  + 'w:Math.max(d.scrollWidth,b?b.scrollWidth:0)};}'
  // z tags the report with the factor it was measured at — the host needs it to spot a
  // report that is already stale (see the size handler).
  + 'function P(){var m=M();parent.postMessage({__scratchFrame:1,h:Math.ceil(m.h*Z),w:m.w,z:Z},"*");}'
  + 'addEventListener("message",function(e){var d=e.data;if(!d||d.__scratchZoom!==1)return;'
  + 'Z=d.z;var r=document.documentElement,b=document.body;'
  + 'var fit=document.getElementById("__scratchFit");if(fit)fit.disabled=!!d.boxed;'
  + 'if(b){b.style.transformOrigin="0 0";b.style.transform=Z===1?"":"scale("+Z+")";}'
  + 'r.style.overflow="";'
  // Both reads before either write: pinning an axis removes its scrollbar and so widens
  // the box the other axis would be compared against — one forced layout, and the
  // narrower (pre-pin) box is the conservative side to round on.
  + 'var fx=Z<1&&Math.ceil(M().w*Z)<=r.clientWidth;'
  + 'if(!d.boxed)r.style.overflowY="hidden";'
  + 'if(fx)r.style.overflowX="hidden";P();});'
  // Ctrl+wheel inside the frame, relayed like a keystroke: unhandled, it reached the
  // browser's OWN page zoom (and, full window, that zoom applied to the host page
  // hiding behind the frame — invisible until you left it). Scaling the embed is what
  // the gesture means when the embed is what you are looking at.
  + 'addEventListener("wheel",function(e){if(!e.ctrlKey&&!e.metaKey)return;e.preventDefault();'
  + 'parent.postMessage({__scratchWheel:1,down:e.deltaY>0},"*");},{passive:false});';
// observe: keep reporting the content height so the host can size the frame to it.
// FIT_CSS: in a frame sized to its content, the viewport IS that size, so a page-level
// height:100% or min-height:100vh (common on standalone pages) measures the frame and
// reports it back plus the kit's html padding — the frame grew by 32px a tick, forever.
// Dropped in full window (boxed), where the author's full-viewport layout is right.
// Shipped in htmlFrameDoc; FRAME_ZOOM toggles it by id.
const FIT_CSS = '<style id="__scratchFit">html,body{min-height:0!important;height:auto!important}</style>';
// For a STANDALONE .html preview: that frame is the author's own document (no kit, no
// auto-sizing — the host sizes it from CSS and ignores the height it reports), but it
// must not trap the keyboard — without this, clicking into a full-window page leaves
// Esc with nowhere to go — and it gets the same fit/zoom as an embed. No
// ResizeObserver here: one report at load is all the host needs to fit it.
// anchor: the #id a link asked for. This script can run before the browser gives the frame
// its size, and images that load late move the target, so it lands again on resize and load
// until the reader scrolls.
const frameScript = (observe, anchor) => '<' + 'script>(function(){' + FRAME_ZOOM
  + (observe ? 'document.documentElement.style.overflowY="hidden";var o=new ResizeObserver(P);o.observe(document.documentElement);if(document.body)o.observe(document.body);' : '')
  + 'addEventListener("load",P);P();' + KEY_RELAY + LINK_RELAY + FRAME_STEP + (observe ? '' : FRAME_SCROLL)
  + (anchor ? 'var A=' + JSON.stringify(anchor).replace(/</g, '\\u003c') + ',S=scrollY,G=function(){if(scrollY===S){H(A);S=scrollY;}};G();addEventListener("load",G);addEventListener("resize",G);' : '')
  + '})();' + '<' + '/script>';
// A render replaces the frame, and the host cannot read its scroll, so the frame reports it.
const FRAME_SCROLL = 'var T;addEventListener("scroll",function(){clearTimeout(T);T=setTimeout(function(){parent.postMessage({__scratchScroll:1,y:scrollY},"*");},150);},{passive:true});'
  + 'addEventListener("message",function(e){var d=e.data;if(e.source===parent&&d&&d.__scratchScrollTo===1)scrollTo(0,d.y);});';
// The viewer's scroll keys, passed on by the host: they move the page, or the scroll box at the
// center of a page that does not scroll itself.
const FRAME_STEP = 'addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||d.__scratchStep!==1)return;'
  + 'var r=document.documentElement,b=document.scrollingElement||r,n=document.elementFromPoint(innerWidth/2,innerHeight/2);'
  + 'var no=[r,document.body].some(function(x){return x&&/hidden|clip/.test(getComputedStyle(x).overflowY);});'
  + 'if(no||b.scrollHeight<=b.clientHeight)for(;n&&n!==r&&n!==document.body;n=n.parentElement)'
  + 'if(n.scrollHeight>n.clientHeight&&/auto|scroll/.test(getComputedStyle(n).overflowY)){b=n;break;}'
  + 'b.scrollBy({top:d.px+d.pages*b.clientHeight+d.ends*b.scrollHeight,behavior:"instant"});});';
const FRAME_SCRIPT = frameScript(true);
// Prepended, so an author's own scrollbar rule wins — a default, not an override (the
// properties inherit, so this reaches their inner scrollers too). Theme-neutral gray
// because, unlike htmlFrameDoc, we must not force color-scheme here: that would repaint
// an author page that never opted into dark, and light-dark() would resolve light-only.
// No overscroll containment (see the kit's html rule for the reasoning): it only
// dead-ended the wheel at the frame's end instead of letting the article carry on.
const FRAME_SCROLLBAR = '<style>html{scrollbar-width:thin;scrollbar-color:rgba(136,136,136,0.55) transparent}</style>';
// A frame's prefers-color-scheme tracks the OS, not the viewer theme: Chromium (and so
// WebView2) ignores the iframe element's color-scheme for it. A page that opts into
// both schemes gets its scheme queries pinned to the resolved theme, in CSS source and
// in matchMedia; applyTheme re-renders the preview on a flip, which re-pins. A page
// with no scheme handling is left as is (see FRAME_SCROLLBAR on why not to force it).
const SCHEME_Q = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi;
const SCHEME_OPT_IN = /prefers-color-scheme|light-dark\(|color-scheme\s*:\s*(light\s+dark|dark\s+light)/i;
// Color tokens such a page takes from the viewer. No info color, chart palette or font:
// the page's own defaults stay for those.
const FRAME_TOKENS = {
  '--color-bg': '--surface', '--color-bg-subtle': '--field', '--color-text': '--ink-1', '--color-text-muted': '--ink-3',
  '--color-border': '--border', '--color-accent': '--accent-text', '--color-success': '--ok', '--color-warning': '--warn', '--color-danger': '--danger',
};
const ROOT_RULE = /(?:^|[^(\w-])(?::root|html)[\s\w,:.*-]{0,200}\{([^{}]*)/g;
// Set on html: that beats a page's :where(:root) defaults and loses to its :root rule. A
// token the page sets on its root is left out too, because a rule inside @layer would lose.
function frameTokens(html) {
  if (EXPORT_MODE || !html.includes('--color-') || !SCHEME_OPT_IN.test(html)) return {};
  const own = Array.from(html.matchAll(ROOT_RULE), (m) => m[1]).join(';');
  const cs = getComputedStyle(document.documentElement);
  return Object.fromEntries(Object.keys(FRAME_TOKENS)
    .filter((t) => new RegExp(t + '(?![\\w-])').test(html) && !new RegExp(t + '\\s*:').test(own))
    .map((t) => [t, cs.getPropertyValue(FRAME_TOKENS[t]).trim()]));
}
// frameDoc builds the frame's document around the page. The frame element's own background
// shows in the scroll gutter and while the page loads.
function htmlFrame(html, frameDoc, attrs) {
  const tokens = frameTokens(html);
  return '<iframe class="htmlframe"' + ('--color-bg' in tokens ? ' style="background:var(--surface)"' : '')
    + ' sandbox="allow-scripts"' + (attrs || '') + ' srcdoc="' + esc(frameDoc(followTheme(html, tokens))) + '"></iframe>';
}
function followTheme(html, tokens) {
  if (!SCHEME_OPT_IN.test(html)) return html;
  const dark = resolvedMode() === 'dark';
  const on = '(min-width:0)', off = '(not (min-width:0))';
  const pins = dark ? { dark: on, light: off } : { dark: off, light: on };
  return '<style>:root{color-scheme:' + (dark ? 'dark' : 'light') + '!important}html{' + Object.entries(tokens).map((t) => t.join(':')).join(';') + '}</style>'
    + '<' + 'script>(function(){var m=window.matchMedia.bind(window),P=' + JSON.stringify(pins) + ';'
    + 'window.matchMedia=function(q){return m(String(q).replace(' + SCHEME_Q + ',function(_,v){return P[v.toLowerCase()];}));};})();<' + '/script>'
    + html.replace(SCHEME_Q, (_, v) => pins[v.toLowerCase()]);
}
// Comments inside a STANDALONE .html preview. The host cannot read that frame's
// selection or text (opaque origin), so the frame does its own capture, matching
// and marking, and talks to the host over postMessage — the same relay the key
// and resize scripts already use. Only the frame's own document is touched: the
// author's FILE is never rewritten, marks live in the DOM for the session.
// The matcher arrives as source text so the host and the frame share one copy.
const CMT_MATCH_SRC = ${JSON.stringify(CMT_MATCH_JS)};
// currentColor at 22% so the highlight reads on whatever the author's background
// is — we cannot know their palette, and must not repaint their page to find out.
const CMT_FRAME_CSS = '<style>.cmt-hl{background:color-mix(in srgb, currentColor 22%, transparent);border-bottom:2px solid color-mix(in srgb, currentColor 55%, transparent);cursor:pointer}</style>';
const CMT_FRAME_BODY = CMT_MATCH_SRC + ';(function(){' +
  'function post(m){parent.postMessage(m,"*");}' +
  // A dragged selection is reported on mouseup only (not selectionchange): the host shows
  // a click-to-comment button, so a half-dragged selection must not arm it.
  'addEventListener("mouseup",function(){sendSel(0);});onFoundSelection(function(){sendSel(1);});' +
  'function sendSel(found){' +
    'var s=null;try{s=getSelection();}catch(_){}' +
    'if(!s||s.isCollapsed||!s.rangeCount){post({__scratchSel:1,found:found,quote:""});return;}' +
    'var r=s.getRangeAt(0),a=cmtAnchorFromRange(document.body,r);' +
    'if(!a){post({__scratchSel:1,found:found,quote:""});return;}' +
    'var b=r.getBoundingClientRect();' +
    'post({__scratchSel:1,found:found,quote:a.quote,prefix:a.prefix,suffix:a.suffix,' +
      'left:b.left,top:b.top,bottom:b.bottom,width:b.width,height:b.height});' +
  '}' +
  'function mark(cid){var t=null;[].forEach.call(document.querySelectorAll(".cmt-hl"),' +
    'function(sp){if(!t&&sp.dataset.cid===cid)t=sp;});return t;}' +
  // The host owns the popover (it has the pad data and the edit/delete actions), so
  // a mark only reports which comment and where. Same payload whether the reader
  // clicked it or the host asked us to reveal it.
  'function postMark(t){var b=t.getBoundingClientRect();post({__scratchCmtClick:1,cid:t.dataset.cid,' +
    'left:b.left,top:b.top,bottom:b.bottom,width:b.width,height:b.height});}' +
  'addEventListener("click",function(e){' +
    'var t=e.target&&e.target.closest?e.target.closest(".cmt-hl"):null;' +
    // A click off any mark is the host's dismiss gesture — its own document-level
    // mousedown handler never sees clicks landing in here.
    'if(!t){post({__scratchCmtBlur:1});return;}' +
    'postMark(t);' +
  '});' +
  // Re-mark from scratch on every push: add/edit/delete all send the full list,
  // so unwinding individual spans (the host page path) buys nothing here.
  'addEventListener("message",function(e){' +
    'if(!e.data||e.data.__scratchCmt!==1)return;cmtUnwrapIn(document,null);' +
    'var miss=[];(e.data.comments||[]).forEach(function(c){' +
      'var f=cmtFindAnchor(document.body,c.anchor);' +
      'if(!f){miss.push(c.id);return;}' +
      'var sp=cmtWrap(f,c.id);' +
      'if(sp.length)sp.forEach(function(s){s.title=c.body;});else miss.push(c.id);' +
    '});' +
    // The host keeps the orphan bookkeeping — it owns the pill and the summary.
    'post({__scratchCmtMiss:1,ids:miss});' +
  '});' +
  // Jump to a comment from the host's summary list. The host can't scroll to a mark
  // it cannot see, so it names the id and we reveal it, then report the landed rect
  // through the click path so the popover opens where the mark ended up.
  'var muteScroll=0;' +
  'addEventListener("message",function(e){' +
    'if(!e.data||e.data.__scratchCmtGoto!==1)return;' +
    'var t=mark(e.data.cid);if(!t)return;' +
    // Our own scrollIntoView would otherwise fire the scroll report below and
    // dismiss the popover we are about to ask for.
    'muteScroll=Date.now()+400;' +
    'try{t.scrollIntoView({block:"center"});}catch(_){}' +
    'postMark(t);' +
  '});' +
  // The host's popover/add-button are position:fixed, and this frame has a fixed
  // height — so its scrolling never reaches previewEl's scroll handler. Report it
  // so the host can dismiss them instead of leaving them stranded mid-page.
  'addEventListener("scroll",function(){' +
    'if(Date.now()<muteScroll)return;post({__scratchCmtScroll:1});' +
  '},{passive:true});' +
  'post({__scratchCmtReady:1});' +
'})();';
const CMT_FRAME_SCRIPT = CMT_FRAME_CSS + '<' + 'script>' + CMT_FRAME_BODY + '<' + '/script>';
function htmlFrameDoc(page) {
  // Force color-scheme to the RESOLVED viewer theme (not the OS) so the kit's
  // light-dark() tokens track the toggle.
  const dark = resolvedMode() === 'dark';
  // body:flow-root (in the kit) contains child margins so the last child's bottom
  // margin is counted in scrollHeight — otherwise a collapsed margin under-reports
  // and the frame shows a phantom scrollbar (FRAME_SCRIPT measures the max metric).
  return '<style>:root{color-scheme:' + (dark ? 'dark' : 'light') + '}' + KIT.css + '</style>'
    + FIT_CSS
    + KIT.defs
    + page
    + FRAME_SCRIPT;
}

`;

// Split out of the client script because `scratch lint` evaluates it too (see
// src/lint.ts), so a link or heading resolves the same way in both. Must not touch
// the DOM. A caller has to declare `currentRef`, and also `htmlFrame`, `htmlFrameDoc`
// and `EMBED_CHIP` if it passes a file with embedded `.html` assets.
export const MD_JS = String.raw`
const esc = (s) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// A pad path stripped to its basename without extension — how a wikilink [[name]]
// refers to a file (matched case-insensitively in mdInline).
const baseNoExt = (p) => p.replace(/^.*\//, '').replace(/\.[^./]+$/, '');

// Footnote registry for the current renderMarkdown pass (Pandoc/GFM [^id] refs +
// [^id]: defs). Set/reset by renderMarkdown; null outside a render so mdInline
// leaves stray [^x] literal. { defs: id→text, order: [id…] in ref order, seen: id→n }.
let FN = null;

function mdInline(s) {
  // Stash inline code spans and math BEFORE escaping/emphasis run — their bodies
  // hold chars ($ _ * \\ <) those passes would corrupt, and a $…$ inside \`code\`
  // must stay literal (not become math). Restored at the very end.
  const stash = [];
  const hold = (html) => { stash.push(html); return '\x00S' + (stash.length - 1) + '\x00'; };
  s = s.replace(/\`([^\`]+)\`/g, (_, c) => hold('<code>' + esc(c) + '</code>'));
  // $$display$$ or inline $…$ (single line). data-tex carries the source; KaTeX
  // renders it in enhance(). Offline (no katex) the raw source stays as the span's
  // text, so math degrades to readable source. Kept in sync with MATH_RE.
  s = s.replace(/\$\$([^$\n]+?)\$\$|(?<![\\\w$])\$(?=\S)((?:\\.|[^$\n\\])+?)(?<=\S)\$(?![\w$])/g, (raw, disp, inl) => {
    const display = disp != null, tex = display ? disp : inl;
    return hold('<span class="math' + (display ? ' math-display' : '') + '" data-tex="' + esc(tex) + '">' + esc(raw) + '</span>');
  });
  // Backslash escapes (GFM): \\<punct> → the literal punctuation. Stashed here —
  // AFTER code/math extraction so a real $…$ span keeps its own backslashes — so
  // the emphasis/link/footnote passes never see the escaped char and \\$ renders
  // as a plain $ (consistent with a bare $). Backtick is omitted: code spans own
  // it, and it'd clash with this raw-template delimiter.
  s = s.replace(/\\([\\$*_~\[\]()#+\-.!<>{}|])/g, (_, ch) => hold(esc(ch)));
  // HTML comments (<!-- … -->) stay VISIBLE — in a pad they're authoring notes
  // worth reading, not markup to drop — but stashed here so the emphasis/link
  // passes never chew on their body, and painted muted by .md-comment. Code
  // spans are already stashed above, so \`<!-- x -->\` stays literal code.
  // [\\s\\S] (not [^\\n]) is load-bearing: renderBlocks hands the multi-line form
  // here as one glued string. Note buildHtmlIndex (src/comments.ts) blanks
  // comments instead — that projection serves .html files, where the browser
  // really does hide them; markdown here deliberately does not.
  s = s.replace(/<!--[\s\S]*?-->/g, (raw) => hold('<span class="md-comment">' + esc(raw) + '</span>'));
  // Angle-bracket autolinks (CommonMark): <https://…>, <mailto:…>, or a bare
  // <user@host>. Stashed BEFORE esc — otherwise the < > get HTML-escaped and the
  // whole thing renders as literal text (the footnote-URL bug this fixes). The
  // inner string is the link text verbatim; a bare email gets a mailto: href.
  s = s.replace(/<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^<>\s]+|[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>/g, (_, url) => {
    const href = !url.includes(':') ? 'mailto:' + url : url;
    return hold('<a href="' + esc(href) + '">' + esc(url) + '</a>');
  });
  // <br> is the one raw tag let through: GFM has no line break inside a table
  // cell, and GitHub/GitLab/VS Code all honor inline <br> for it. \\<br> and
  // \`<br>\` are already stashed above, so both stay literal.
  s = s.replace(/<br\s*\/?>/gi, () => hold('<br>'));
  s = esc(s);
  // Triple-star first: the nested-aware bold rule below would otherwise eat
  // one edge star of a ***bold italic*** run and strand the leftover.
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  // Bold may nest italics (GFM: bold with *italic* inside) — allow lone stars
  // in the body, just never ** (that closes). The italic pass right after
  // converts the nested single-star run inside the strong body.
  s = s.replace(/\*\*((?:[^*]|\*(?!\*))+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  // Underscore emphasis (__bold__ / _italic_). Per GFM, underscores inside a
  // word don't open/close emphasis (snake_case stays literal), so require a
  // non-word char on the outer side of each delimiter. Same nesting rule as
  // the star form: lone underscores may appear in the bold body.
  s = s.replace(/(^|[^\w])__((?:[^_]|_(?!_))+)__(?!\w)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^\w])_([^_]+)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // Images BEFORE links — else the link rule eats the [alt](src) tail. Local
  // refs resolve to the embedded data URI (currentRef.f.assets, built server-
  // side so exports stay self-contained); URLs/unknown refs pass through.
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, dst) => {
    let src = dst.trim();
    const sp = src.search(/\s/); if (sp >= 0) src = src.slice(0, sp);
    if (src.startsWith('<') && src.endsWith('>')) src = src.slice(1, -1);
    const a = currentRef && currentRef.f && currentRef.f.assets;
    // A local .html ref embeds as raw markup (server-side) → render it live in a
    // sandboxed iframe. Keeps the md as prose; the diagram is its own loose file.
    // Wrapped so the expand-to-full-window chip has a positioning context; the
    // chip is wired in enhance (the html here is a string, not live nodes yet).
    if (/\.html?$/i.test(src) && a && a[src] != null)
      return hold('<span class="htmlembed">' + htmlFrame(a[src], htmlFrameDoc, ' data-src="' + esc(src) + '" title="' + alt + '"') +
        EMBED_CHIP + '</span>');
    // Eager (not lazy): this is a local, self-contained viewer, so lazy buys
    // almost nothing — and a lazy image that loads mid-scroll reflows the doc and
    // drifts an anchor/TOC jump off its target. Loading up front fixes heights early.
    return hold('<img class="mdimg" src="' + ((a && a[src]) || src) + '" alt="' + alt + '"/>');
  });
  // Wikilinks [[name]] / [[name|Display]] (Obsidian/Logseq-style). Stashed BEFORE
  // the plain-link rule below — that rule's [text](url) only matches when a (
  // immediately follows the closing ], which a bare [[name]] never has, but
  // resolving here first keeps the two forms from ever being able to interact.
  // name is looked up against the current pad's file list — basename (no ext,
  // case-insensitive) first, then title — the same two ways a person would refer
  // to a note. currentRef is already escaped text at this point (esc() ran above),
  // same as the plain-link text/href handled next.
  s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, name, alias) => {
    name = name.trim();
    const files = currentRef && currentRef.pad && currentRef.pad.files;
    const key = name.toLowerCase();
    // Basename wins over title: ANY basename hit beats every title hit, so the two
    // scans stay separate (a single ||-predicate pass would let an earlier file's
    // title outrank a later file's basename).
    const f = files && (files.find(x => baseNoExt(x.path).toLowerCase() === key)
      || files.find(x => (x.title || '').toLowerCase() === key));
    const disp = alias != null ? alias.trim() : (f && f.title || name);
    if (!f) return hold('<span class="wikilink-broken">' + disp + '</span>');
    // Leading '/' makes resolveRel treat this as pad-root-absolute (see its
    // startsWith('/') branch) — the wikilink target is already the exact pad
    // path, not something relative to the current file's directory.
    return hold('<a href="/' + esc(f.path) + '">' + disp + '</a>');
  });
  // Links are stashed, not left inline: their generated markup (and any URL in an
  // href or an embedded iframe srcdoc above) must be invisible to the bare-URL
  // pass below, so it only ever linkifies URLs in real prose.
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, h) => hold('<a href="' + h + '">' + t + '</a>'));
  // Bare-URL linkification (GFM autolink extension): http(s):// or www. runs in
  // plain prose. Trailing sentence punctuation and an unbalanced closing ) are
  // pushed back outside the link.
  s = s.replace(/(?:https?:\/\/|www\.)[^\s<]+/g, (url) => {
    let tail = '';
    const tm = url.match(/[.,;:!?'"]+$/);
    if (tm) { tail = tm[0]; url = url.slice(0, -tail.length); }
    if (url.endsWith(')') && !url.includes('(')) { tail = ')' + tail; url = url.slice(0, -1); }
    const href = url.startsWith('www.') ? 'http://' + url : url;
    return hold('<a href="' + href + '">' + url + '</a>') + tail;
  });
  // Footnote references [^id]: numbered by first-appearance order, linked to the
  // definitions list renderMarkdown appends. Only refs with a matching definition
  // are transformed; an unknown [^x] is left literal. ([^id] has no (…) tail, so
  // the link rule above never touches it.)
  if (FN) s = s.replace(/\[\^([^\]\s]+)\]/g, (whole, id) => {
    if (FN.defs[id] == null) return whole;
    let n = FN.seen[id];
    if (!n) { FN.order.push(id); n = FN.order.length; FN.seen[id] = n; }
    return '<sup class="fnref" id="fnref-' + esc(id) + '"><a href="#fn-' + esc(id) + '">' + n + '</a></sup>';
  });
  // Loop until stable: a stashed construct can nest inside another (a code span
  // as link text → the link stashes a token containing the code-span token). A
  // single pass leaves the inner token un-restored, and its NUL sentinels render
  // invisibly — surfacing the bare "S0"/"S1" placeholder body.
  if (stash.length) {
    let prev;
    do { prev = s; s = s.replace(/\x00S(\d+)\x00/g, (_, n) => stash[+n]); } while (s !== prev);
  }
  return s;
}
// Map a fence/extension language token to highlight.js's canonical grammar name.
// Two reasons this is needed: (1) hljs parses the language out of the
// "language-X" class with [\\w-]+, so a class like "language-c#" yields just "c"
// (highlighted as C, not C#) — normalizing to "csharp" fixes that; (2) some file
// extensions (hpp, cxx, h) aren't hljs aliases. Anything not in the map passes
// through unchanged, so hljs's built-in aliases (cs, rs, py, ...) still work.
const LANG_ALIAS = {
  'c#': 'csharp', 'cs': 'csharp',
  'c++': 'cpp', 'cxx': 'cpp', 'cc': 'cpp', 'hpp': 'cpp', 'hxx': 'cpp', 'h': 'c',
  'f#': 'fsharp', 'fs': 'fsharp',
  'objective-c': 'objectivec', 'objc': 'objectivec', 'obj-c': 'objectivec',
  'ps1': 'powershell', 'ps': 'powershell', 'pwsh': 'powershell',
};
function normLang(lang) {
  if (!lang) return lang;
  const k = lang.toLowerCase();
  return LANG_ALIAS[k] || k;
}
// Hand-drawn box-drawing trees, painted ONLY when the author tags the fence
// \`\`\`callstack — never sniffed from shape, so the author decides. The tag stays
// portable: no other renderer knows it, so in an MR or in another agent's context
// the block degrades to the plain fence it already is. Painting is lossy in the
// safe direction — whatever isn't confidently classified is left exactly as
// typed, and no line is ever reflowed.
const CS_GUIDE = '─│┌┐└┘├┤┬┴┼►';
// Spaces and guides, greedy but forced to END on a guide — so it backtracks to
// exactly the last guide char, leaving the spaces after it outside the span.
const CS_LEAD_RE = new RegExp('^[ \\t' + CS_GUIDE + ']*[' + CS_GUIDE + ']');
const CS_RUN_RE = new RegExp('[' + CS_GUIDE + ']{2,}', 'g');
const CS_ARROW_RE = /(^|\s)([→►])(?=\s|$)/g;
// The change marker: the LAST ← on the line — [^←] is what forces that, since a
// match starting at an earlier arrow cannot span a later one. Any whitespace ahead
// of it is enough; alignment is the author's business, not a condition of being
// painted. Trailing spaces are a separate group so they can be emitted OUTSIDE the
// badge; inside, they would render as a run of coloured padding whose width is an
// accident of the author's alignment.
const CS_MARK_RE = /(\s+)(←\s*)([^←]*?)(\s*)$/;
// The one rule keyed on language rather than on box-drawing structure, and a
// deliberate terminal stop: these three are the branch OUTCOMES a call stack
// draws, not the start of a grammar. Nothing else gets highlighted here — the
// block opted out of hljs precisely so it would not be syntax-coloured.
// Lookaround, not consuming groups: this pass runs LAST, so a literal can sit
// flush against markup already injected ("← ~was true</span>"). ">" and "<" are
// therefore boundaries, and "," is one too — without it the second half of
// "(true, false)" never painted.
const CS_LIT_RE = /(?<=^|[\s(\[,>])(?:null|true|false)(?=[\s,)\]<]|$)/g;
// The one tag that opts a fence in. Deliberately no aliases ("call-stack",
// "stack"): a second spelling is a second thing to document and to get wrong,
// and it buys nothing the first spelling doesn't already do.
const CS_TAG = 'callstack';
function csDim(s) { return '<span class="cs-g">' + s + '</span>'; }
// The badge keeps the source arrow and its gap in the DOM, collapsed to zero
// width by .cs-x, so textContent still reproduces the file byte for byte — the
// copy button and the line gutter both read it.
// The sigil is the whole classification rule: one character the author types,
// rather than a word list guessing at intent. Colour therefore means something —
// an unsigilled marker makes no claim about change and stays neutral. The sigil
// joins the arrow inside .cs-x, so it is authored, copied, and invisible.
const CS_SIGIL = { '+': 'cs-new', '-': 'cs-del', '~': 'cs-mod' };
// A trailing aside needs two things: a space-preceded ( — which is what keeps
// From(order, quote, items) from reading as a note — and more than one word
// inside, which keeps a lone argument (switch (tier)) out of it. ONE function,
// applied to the label and to the marker text alike, so an aside is the same
// rule wherever it sits on the line.
const CS_ASIDE_RE = /(\s)(\([^()]*\s[^()]*\))(\s*)$/;
function csAside(s) {
  return s.replace(CS_ASIDE_RE, '$1<span class="cs-note">$2</span>$3');
}
function csWrap(cls, s) { return '<span class="' + cls + '">' + s + '</span>'; }
// Identifier shape, not language: a dotted prefix is a qualifier, the name after
// it (or the name glued to an opening paren) is the call, and the paren group is
// its arguments — true in C#, TS, Java or Python alike, with no word list and no
// language detection. The arg rule is the exact complement of csAside: no space
// before "(" means arguments, a space before it means prose. The three run in
// order and see each other's output, which is why ">" appears in the second and
// third lookarounds: a name this function already wrapped has a tag between it
// and its parens, and the boundaries have to account for that.
const CS_QUAL_RE = /((?:[A-Za-z_$][\w$]*\.)+)([A-Za-z_$][\w$]*)/g;
const CS_CALL_RE = /(?<![\w$.>])[A-Za-z_$][\w$]*(?=\()/g;
const CS_ARGS_RE = /(?<=[\w$>])\([^()]*\)/g;
function csIdent(s) {
  return s
    // A dotted prefix and the name it qualifies, taken as one pair so the split
    // point is unambiguous: everything up to the last dot is the qualifier.
    .replace(CS_QUAL_RE, function (_m, q, name) { return csWrap('cs-q', q) + csWrap('cs-m', name); })
    // An unqualified call: a name glued to its opening paren.
    .replace(CS_CALL_RE, function (name) { return csWrap('cs-m', name); })
    .replace(CS_ARGS_RE, function (a) { return a.length > 2 ? csWrap('cs-arg', a) : a; });
}
// Apply fn only to the text this function has not already wrapped. The spans in
// play here (guides, aside) are flat, so a non-greedy tag match is enough to skip
// each one whole rather than re-painting inside it.
const CS_SPAN_RE = /<span\b[^>]*>[\s\S]*?<\/span>/g;
function csOutside(s, fn) {
  let out = '', last = 0, m;
  CS_SPAN_RE.lastIndex = 0;
  while ((m = CS_SPAN_RE.exec(s))) {
    out += fn(s.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + fn(s.slice(last));
}
function csLabel(s) { return csOutside(csAside(s), csIdent); }
const CS_SIGIL_RE = /^([+\-~])\s*/;
function csBadge(gap, text) {
  const sig = CS_SIGIL_RE.exec(text) || ['', ''];
  return csWrap('cs-b ' + (CS_SIGIL[sig[1]] || 'cs-neu'),
    csWrap('cs-x', gap + sig[0]) + csAside(text.slice(sig[0].length)));
}
function paintStack(body) {
  return body.split('\n').map(function (raw) {
    // esc first, then paint: none of the patterns below can match inside an
    // entity (&amp; &lt; &gt; &quot; &#39;), so the order is safe and saves
    // having to escape each fragment separately.
    const line = esc(raw);
    const cut = (CS_LEAD_RE.exec(line) || [''])[0].length;
    const head = line.slice(0, cut);
    let tail = line.slice(cut);
    // Interior guide runs (the ─┐ / ─┴─► joins that trail a label, and the long
    // ───► flow arrows) plus standalone arrows.
    tail = tail.replace(CS_RUN_RE, csDim)
      .replace(CS_ARROW_RE, function (_m, p, a) { return p + csDim(a); });
    const m = CS_MARK_RE.exec(tail);
    // An already-dimmed guide run means this arrow heads a flow line ("← ──►"), so
    // it is art, not a marker. Tested on the injected span rather than a bare "<":
    // after esc() a source "<" is "&lt;", so this can only ever be ours.
    const marked = !!(m && m[3] && !m[3].startsWith('<span'));
    // Splitting label from marker is what lets ONE aside rule serve both.
    tail = marked
      ? csLabel(tail.slice(0, m.index)) + m[1] + csBadge(m[2], m[3]) + m[4]
      : csLabel(tail);
    tail = tail.replace(CS_LIT_RE, function (w) { return csWrap('cs-lit', w); });
    return (head ? csDim(head) : '') + tail;
  }).join('\n');
}
// A GFM task marker: "[ ] text" / "[x] text", returned as {done, body} with the
// body already inline-rendered. allowCode also accepts the whole title wrapped in
// ONE code span ("\`[ ] text\`") — the shape task HEADINGS are commonly written in;
// list items stay strict GFM. A title with an inner backtick ("\`[ ] a\`, \`[ ] b\`")
// is rejected: two markers, no single one for the checkbox to own.
function matchTask(text, allowCode) {
  let m = text.match(/^\[([ xX])\]\s+(.*)$/);
  if (m) return { done: m[1] !== ' ', body: mdInline(m[2]) };
  if (!allowCode) return null;
  m = text.match(/^\`\[([ xX])\]\s+([^\`]*)\`\s*$/);
  return m ? { done: m[1] !== ' ', body: '<code>' + esc(m[2]) + '</code>' } : null;
}
// Wrap a matched task as <tag> with the hanging checkbox (shared by list items and
// task headings — one markup contract for the CSS and the click handler).
// data-line carries the 0-based source line index so a checkbox click can toggle
// the exact "[ ]"/"[x]" marker back in the file (see the checkbox click handler —
// the one place the read-only viewer writes file content).
// GFM alert icons: the matching GitHub octicons (info, light-bulb, report,
// alert, stop), inlined as bare path data so alerts add no vendor dependency.
// alertIcon() applies the shared wrapper once, filled with currentColor so the
// title tint applies — same map+wrapper pattern as fileIcon below.
const ALERT_ICON_PATHS = {
  note: 'M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z',
  tip: 'M8 1.5c-2.363 0-4 1.69-4 3.75 0 .984.424 1.625.984 2.304l.214.253c.223.264.47.556.673.848.284.411.537.896.621 1.49a.75.75 0 0 1-1.484.211c-.04-.282-.163-.547-.37-.847a8.456 8.456 0 0 0-.542-.68c-.084-.1-.173-.205-.268-.32C3.201 7.75 2.5 6.766 2.5 5.25 2.5 2.31 4.863 0 8 0s5.5 2.31 5.5 5.25c0 1.516-.701 2.5-1.328 3.259-.095.115-.184.22-.268.319-.207.245-.383.453-.541.681-.208.3-.33.565-.37.847a.751.751 0 0 1-1.485-.212c.084-.593.337-1.078.621-1.489.203-.292.45-.584.673-.848.075-.088.147-.173.213-.253.561-.679.985-1.32.985-2.304 0-2.06-1.637-3.75-4-3.75ZM5.75 12h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5ZM6 15.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1-.75-.75Z',
  important: 'M0 1.75C0 .784.784 0 1.75 0h12.5C15.216 0 16 .784 16 1.75v9.5A1.75 1.75 0 0 1 14.25 13H8.06l-2.573 2.573A1.458 1.458 0 0 1 3 14.543V13H1.75A1.75 1.75 0 0 1 0 11.25Zm1.75-.25a.25.25 0 0 0-.25.25v9.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h6.5a.25.25 0 0 0 .25-.25v-9.5a.25.25 0 0 0-.25-.25Zm7 2.25v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
  warning: 'M6.457 1.047c.659-1.234 2.427-1.234 3.086 0l6.082 11.378A1.75 1.75 0 0 1 14.082 15H1.918a1.75 1.75 0 0 1-1.543-2.575Zm1.763.707a.25.25 0 0 0-.44 0L1.698 13.132a.25.25 0 0 0 .22.368h12.164a.25.25 0 0 0 .22-.368Zm.53 3.996v2.5a.75.75 0 0 1-1.5 0v-2.5a.75.75 0 0 1 1.5 0ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
  caution: 'M4.47.22A.749.749 0 0 1 5 0h6c.199 0 .389.079.53.22l4.25 4.25c.141.14.22.33.22.53v6a.749.749 0 0 1-.22.53l-4.25 4.25A.749.749 0 0 1 11 16H5a.749.749 0 0 1-.53-.22L.22 11.53A.749.749 0 0 1 0 11V5c0-.199.079-.389.22-.53Zm.84 1.28L1.5 5.31v5.38l3.81 3.81h5.38l3.81-3.81V5.31L10.69 1.5ZM8 4a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 8 4Zm0 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z',
};
function alertIcon(type) {
  return '<svg class="alert-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="' +
    ALERT_ICON_PATHS[type] + '"/></svg>';
}
function taskEl(tag, t, line) {
  return '<' + tag + ' class="task' + (t.done ? ' done' : '') + '" data-line="' + line +
    '"><span class="chk" role="checkbox" tabindex="0" aria-checked="' + t.done + '">' +
    (t.done ? '✓' : '') + '</span>' + t.body + '</' + tag + '>';
}
// The block-level pass. Recursive (a blockquote body is rendered as blocks), so
// it deliberately owns NO per-render state: the footnote registry belongs to the
// one outermost renderMarkdown call, which frames this.
// base is the source-line index of lines[0], keeping task-checkbox data-line
// absolute. A scalar offset works only because stripping "> " leaves one output
// line per source line — a nested construct that drops or adds lines would need
// a per-line index map instead.
function renderBlocks(lines, base) {
  let html = '', i = 0, inUl = false, inOl = false;
  const closeLists = () => { if (inUl) { html += '</ul>'; inUl = false; } if (inOl) { html += '</ol>'; inOl = false; } };
  while (i < lines.length) {
    let line = lines[i];
    if (/^\[\^[^\]\s]+\]:/.test(line)) { i++; continue; } // a footnote def — collected above
    let fence = line.match(/^\s*\`\`\`\s*([^\s\`]*)\s*$/);
    if (fence) {
      closeLists(); const lang = normLang(fence[1] || ''); i++; let buf = [];
      while (i < lines.length && !/^\s*\`\`\`\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      const body = buf.join('\n');
      if (lang === 'mermaid') html += '<div class="mermaid">' + esc(body) + '</div>';
      // hl-done keeps highlightElement off the painted block — it rewrites
      // innerHTML and would drop the spans. textContent is untouched, so the
      // copy button and line gutter still see the exact source.
      else if (lang === CS_TAG) {
        // The tag is kept verbatim in the class, so the block's chip reads
        // "callstack". hljs never sees it — the block carries hl-done.
        html += '<pre><code class="hljs hl-done cs language-' + CS_TAG + '">' +
          paintStack(body) + '</code></pre>';
      }
      else html += '<pre><code' + (lang ? ' class="language-' + lang + '"' : '') + '>' + esc(body) + '</code></pre>';
      continue;
    }
    // Display math block: a line that STARTS with $$. Scan forward to the matching
    // closing $$ — which may be on a later line and/or followed by trailing prose —
    // so a block can be lone-delimiter ($$ on its own lines), a full single line
    // ($$x$$), or span lines with text after the close ($$…$$ where …). The closing
    // line's trailing text is re-emitted as a paragraph. Scanning to the FIRST $$
    // (not a lone-$$ line) is what stops a stray $$ from swallowing later
    // headings/tables. Kept in sync with MATH_RE / the inline extractor.
    if (/^\s*\$\$/.test(line)) {
      closeLists();
      let rest = line.slice(line.indexOf('$$') + 2);
      const parts = []; let closed = false, tail = '';
      for (;;) {
        const ci = rest.indexOf('$$');
        if (ci >= 0) { parts.push(rest.slice(0, ci)); tail = rest.slice(ci + 2); closed = true; break; }
        parts.push(rest); i++;
        if (i >= lines.length) break;
        rest = lines[i];
      }
      i++; // past the closing line (or off the end if unclosed)
      const tex = parts.join('\n').trim();
      html += '<div class="math math-display" data-tex="' + esc(tex) + '">' + esc('$$' + tex + '$$') + '</div>';
      if (closed && tail.trim()) html += '<p>' + mdInline(tail) + '</p>';
      continue;
    }
    // GFM pipe table: a header row followed by a |---|:--:|---| separator row.
    // A one-column separator must be fenced (|---|): a bare --- is a setext underline or rule.
    if (line.indexOf('|') !== -1 && i + 1 < lines.length &&
        /^\s*(\|\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\||\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?)\s*$/.test(lines[i + 1])) {
      closeLists();
      const cells = (r) => { let s = r.trim(); if (s.startsWith('|')) s = s.slice(1); if (s.endsWith('|')) s = s.slice(0, -1); return s.split('|').map(c => c.trim()); };
      const heads = cells(line);
      const aligns = cells(lines[i + 1]).map(c => { const l = c.startsWith(':'), r = c.endsWith(':'); return l && r ? 'center' : r ? 'right' : l ? 'left' : ''; });
      const sty = (ci) => aligns[ci] ? ' style="text-align:' + aligns[ci] + '"' : '';
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].indexOf('|') !== -1 && !/^\s*$/.test(lines[i])) { rows.push(cells(lines[i])); i++; }
      // Short cells (ids, dates, sizes) keep one line; a table that then cannot fit scrolls.
      const cell = (tag, ci, src) => '<' + tag + (src.length <= 24 ? ' class="nw"' : '') + sty(ci) + '>' + mdInline(src) + '</' + tag + '>';
      let t = '<table><thead><tr>';
      heads.forEach((h, ci) => { t += cell('th', ci, h); });
      t += '</tr></thead><tbody>';
      rows.forEach(rc => { t += '<tr>'; heads.forEach((_, ci) => { t += cell('td', ci, rc[ci] || ''); }); t += '</tr>'; });
      html += t + '</tbody></table>';
      continue;
    }
    // A MULTI-LINE HTML comment. mdInline already paints comments (and anything
    // trailing the close) — it just never sees a --> that landed on a later line,
    // since the block loop feeds it one line at a time. So this path only glues
    // the run together; the single-line form needs no case at all.
    if (/^\s*<!--/.test(line) && line.indexOf('-->') === -1) {
      closeLists();
      const buf = [];
      while (i < lines.length) { buf.push(lines[i]); const closed = lines[i].indexOf('-->') >= 0; i++; if (closed) break; }
      html += '<p>' + mdInline(buf.join('\n')) + '</p>';
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      closeLists();
      const lvl = m[1].length;
      // A heading can itself be a GFM task ("## [ ] todo") — same clickable
      // checkbox as a list task, same data-line contract.
      const t = matchTask(m[2], true);
      html += t ? taskEl('h' + lvl, t, base + i) : '<h' + lvl + '>' + mdInline(m[2]) + '</h' + lvl + '>';
      i++; continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { closeLists(); html += '<hr/>'; i++; continue; }
    // Blockquote: take the whole run of "> " lines, strip one marker level, and
    // re-render the body as blocks — headings, tables, lists, fences and nested
    // quotes all work inside a quote. Rendering line-by-line inline (the old
    // behaviour) left a quoted table as literal "| --- | --- |" text.
    if ((m = line.match(/^\s*>\s?(.*)$/))) {
      closeLists();
      const start = i, buf = [];
      do { buf.push(m[1]); i++; } while (i < lines.length && (m = lines[i].match(/^\s*>\s?(.*)$/)));
      // GFM alert: the quote's FIRST line is exactly [!TYPE] (uppercase, matching
      // GitHub). The marker line becomes a styled title row; the rest is the body,
      // re-rendered as blocks with base skipping the consumed marker line.
      const al = buf[0] && buf[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/);
      const type = al && al[1].toLowerCase();
      html += '<blockquote' + (al ? ' class="alert alert-' + type + '"' : '') + '>' +
        (al ? '<p class="alert-title">' + alertIcon(type) + al[1].charAt(0) + type.slice(1) + '</p>' : '') +
        renderBlocks(al ? buf.slice(1) : buf, base + start + (al ? 1 : 0)) + '</blockquote>';
      continue;
    }
    if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
      if (!inUl) { closeLists(); html += '<ul>'; inUl = true; }
      // GFM task list item: "- [ ] todo" / "- [x] done". Checked → green box.
      const task = matchTask(m[1], false);
      if (task) { html += taskEl('li', task, base + i); }
      else { html += '<li>' + mdInline(m[1]) + '</li>'; }
      i++; continue;
    }
    if ((m = line.match(/^\s*\d+\.\s+(.*)$/))) { if (!inOl) { closeLists(); html += '<ol>'; inOl = true; } html += '<li>' + mdInline(m[1]) + '</li>'; i++; continue; }
    if (/^\s*$/.test(line)) { closeLists(); i++; continue; }
    closeLists(); html += '<p>' + mdInline(line) + '</p>'; i++;
  }
  closeLists();
  return html;
}
function renderMarkdown(src) {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  // Pre-pass: collect footnote definitions ([^id]: text) so inline refs can be
  // numbered and a definitions list rendered at the end. Lines are NOT removed —
  // task-checkbox data-line uses the source index — the block loop skips them.
  FN = { defs: {}, order: [], seen: {} };
  for (const ln of lines) { const d = ln.match(/^\[\^([^\]\s]+)\]:\s*(.*)$/); if (d) FN.defs[d[1]] = d[2]; }
  let html = renderBlocks(lines, 0);
  // Footnote definitions list, in reference order, each with a ↩ back-link.
  if (FN.order.length) {
    const ids = FN.order.slice(); // snapshot — a def may itself reference a footnote
    html += '<hr class="fn-sep"/><section class="footnotes"><ol>';
    for (const id of ids) {
      html += '<li id="fn-' + esc(id) + '">' + mdInline(FN.defs[id]) +
        ' <a href="#fnref-' + esc(id) + '" class="fn-back" aria-label="Back to reference">↩</a></li>';
    }
    html += '</ol></section>';
  }
  FN = null; // outside a render, leave stray [^x] literal
  return html;
}

// Resolve a relative link target against the current file's directory → a pad
// path. Pads are usually flat, but handle ./ and ../ segments anyway.
function resolveRel(from, rel) {
  // Leading '/' = pad-root-absolute (skip relative resolution). Author-written
  // /links use it; mdInline's wikilinks also rely on it — they emit href="/<path>"
  // to hand the click handler an already-exact pad path.
  if (rel.startsWith('/')) return rel.replace(/^\/+/, '');
  const base = from.split('/').slice(0, -1);
  rel.split('/').forEach(p => { if (p === '..') base.pop(); else if (p !== '.' && p !== '') base.push(p); });
  return base.join('/');
}

// Tests whether a pad path is the one a link in the file at from points to.
function linkMatcher(from, filePart) {
  const target = resolveRel(from, filePart);
  return p => p === target || p === filePart || p.endsWith('/' + target);
}
// One slugger per document: a repeated heading gets a -1, -2 suffix.
function headingSlugger() {
  const used = {};
  return (t) => {
    // GFM slug: drop all but letters, digits, _, space and hyphen, then map each
    // space to ONE hyphen. Must NOT collapse runs — "A — B" loses the em-dash to
    // two spaces → "a--b" (double hyphen), which is the id GitHub/the author links to.
    let base = (t || '').trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]+/gu, '').replace(/ /g, '-') || 'section';
    if (used[base] == null) { used[base] = 0; return base; }
    return base + '-' + (++used[base]);
  };
}
`;

const CLIENT_TAIL_JS = String.raw`
// Highlight a code string with hljs for a given language; falls back to escaped
// plain text when hljs or the grammar is unavailable.
function hlCode(code, lang) {
  if (window.hljs && lang && window.hljs.getLanguage && window.hljs.getLanguage(lang)) {
    try { return window.hljs.highlight(code, { language: lang }).value; } catch (e) {}
  }
  return esc(code);
}
// Raw markdown view: hljs's markdown grammar does NOT recurse into fenced blocks
// (a \`\`\`json block stays plain), so we split the source ourselves — markdown
// runs highlighted as markdown, each fence's body highlighted as ITS language —
// and stitch them back with the fence delimiter lines preserved.
function highlightRawMarkdown(src) {
  if (!window.hljs) return esc(src);
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const parts = []; let mdbuf = [], i = 0;
  const flush = () => { if (mdbuf.length) { parts.push(hlCode(mdbuf.join('\n'), 'markdown')); mdbuf = []; } };
  while (i < lines.length) {
    const open = lines[i].match(/^\s*\`\`\`+\s*([^\s\`]*)\s*$/);
    if (open) {
      const lang = normLang(open[1] || '');
      const openLine = lines[i]; i++;
      const code = [];
      while (i < lines.length && !/^\s*\`\`\`+\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
      const hasClose = i < lines.length; const closeLine = hasClose ? lines[i] : '';
      if (hasClose) i++;
      flush();
      let block = '<span class="hljs-code">' + esc(openLine) + '</span>';
      if (code.length) block += '\n' + hlCode(code.join('\n'), lang);
      if (hasClose) block += '\n<span class="hljs-code">' + esc(closeLine) + '</span>';
      parts.push(block);
      continue;
    }
    mdbuf.push(lines[i]); i++;
  }
  flush();
  return parts.join('\n');
}

let current = null;       // key of selected file
let currentRef = null;    // { pad, f }
const scrollMem = {};     // fileKey -> last scrollTop (session-only)
let rawMode = false;      // markdown: show source instead of rendered
// Remember the raw/rendered preference across files AND sessions (localStorage
// works in the browser fallback; the native data-URL origin may not persist it,
// so it's wrapped in try/catch). The choice is sticky — switching files keeps it.
try { rawMode = localStorage.getItem('scratch.raw') === '1'; } catch (_) {}
function setRaw(v) {
  rawMode = v;
  try { localStorage.setItem('scratch.raw', v ? '1' : '0'); } catch (_) {}
}
let ITEMS = [];           // flat [{pad,f}] in tree order — for j/k navigation
let curIdx = -1;          // index of selected file within ITEMS
let lastTreeHtml = null;  // last tree markup rendered — skip DOM swap when unchanged

// mermaid derives its shades with its own color parser, which reads hex but not
// color-mix(), so the blends are done here from the palette's hex values.
function mixHex(a, b, t) {
  let out = '#';
  for (let i = 1; i < 7; i += 2) {
    const v = Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t);
    out += v.toString(16).padStart(2, '0');
  }
  return out;
}
function mermaidConfig() {
  const root = document.documentElement, cs = getComputedStyle(root);
  const v = name => cs.getPropertyValue(name).trim();
  const dark = root.dataset.theme !== 'light';
  const c = { ember: v('--ember'), surface: v('--surface'), elevated: v('--elevated'), border: v('--border'),
    ink1: v('--ink-1'), ink2: v('--ink-2'), ink3: v('--ink-3') };
  return {
    theme: 'base',
    themeVariables: {
      darkMode: dark,
      fontFamily: v('--sans'),
      fontSize: '14px',
      background: c.surface,
      primaryColor: mixHex(c.elevated, c.ember, dark ? 0.16 : 0.1),
      primaryBorderColor: mixHex(c.border, c.ember, 0.6),
      primaryTextColor: c.ink1,
      secondaryColor: mixHex(c.elevated, c.ink3, 0.12),
      secondaryBorderColor: c.border,
      secondaryTextColor: c.ink1,
      tertiaryColor: mixHex(c.surface, c.ink3, 0.06),
      tertiaryBorderColor: c.border,
      tertiaryTextColor: c.ink2,
      lineColor: c.ink3,
      textColor: c.ink2,
      edgeLabelBackground: c.surface,
      noteBkgColor: mixHex(c.elevated, c.ember, 0.06),
      noteBorderColor: c.border,
      noteTextColor: c.ink2,
    },
  };
}

// Size each rendered html-frame to its content. Added once; matches the posting
// frame by contentWindow so multiple frames on a page resize independently.
function armHtmlFrames() {
  // Guard on the DOCUMENT, not window: these listeners live exactly as long as the
  // document does, and a window-scoped flag outlives it under the DOM test harness
  // (globalThis survives happy-dom's unregister) — the second page then wires none.
  if (document.__scratchFrameListener) return;
  document.__scratchFrameListener = true;
  addEventListener('message', (e) => {
    if (!e.data) return;
    // Keystroke forwarded out of an embed iframe (which would otherwise swallow
    // it) — replay it on the host document so the global shortcut handler runs.
    if (e.data.__scratchKey === 1) {
      // Remember which frame the key came out of: the synthetic event below can't
      // carry e.source, and 'f' needs to know WHICH embed to expand.
      keySource = e.source;
      const key = new KeyboardEvent('keydown', {
        key: e.data.key, code: e.data.code || '', ctrlKey: e.data.ctrlKey, metaKey: e.data.metaKey,
        altKey: e.data.altKey, shiftKey: e.data.shiftKey, bubbles: true,
      });
      key.usedByPage = e.data.used;
      document.dispatchEvent(key);
      return;
    }
    // Comment traffic out of a standalone .html preview frame. Rects arrive in the
    // FRAME's viewport coords, so they are offset by the iframe's own box before
    // any host UI is placed against them (see cmtRectFromFrame).
    if (e.data.__scratchLink === 1) { onFrameLink(frameOf(e.source), e.data.href); return; }
    if (e.data.__scratchWheel === 1) { wheelScale(frameOf(e.source), e.data.down); return; }
    if (e.data.__scratchSel === 1) { onFrameSelection(e.source, e.data); return; }
    if (e.data.__scratchCmtClick === 1) {
      const c = findComment(e.data.cid);
      if (c && commentsVisible) cmtViewPop(c, cmtRectFromFrame(e.source, e.data));
      return;
    }
    if (e.data.__scratchScroll === 1) {
      const page = previewFrame();
      if (page && page.contentWindow === e.source) scrollMem[current] = e.data.y;
      return;
    }
    if (e.data.__scratchCmtScroll === 1) { closeCmtPop(); hideCmtAdd(); return; }
    if (e.data.__scratchCmtBlur === 1) { closeCmtPop(); return; }
    if (e.data.__scratchCmtMiss === 1) { onFrameMisses(e.source, e.data.ids || []); return; }
    if (e.data.__scratchCmtReady === 1) { onFrameReady(e.source); return; }
    if (e.data.__scratchFrame !== 1) return;
    const f = frameOf(e.source);
    if (!f) return;
    noteNatW(f, e.data.w);
    // A zero is never a measurement: Chromium throttles rendering for an iframe that is
    // still far off-screen, so the first report from an embed low in a long article can
    // land before its document has laid out at all. Sizing from it collapsed the embed
    // to 1px, and nothing re-reported until the reader happened to scroll it into view.
    // Holding the CSS default until a real height arrives keeps the placeholder honest.
    // (Cheapest test first, and it holds for a width the frame did manage to measure.)
    if (!e.data.h) return;
    if (frameIsBoxed(f)) return;
    // Reports measured at a factor we have since left are stale, and one always is:
    // leaving full window shrinks the frame back into the column, and that resize is
    // reported at the OLD (magnified) factor, landing after exitFocus cleared
    // focusedFrame. Sizing the inline embed from it left a tall blank box.
    if (embedZoomOf(f) !== (e.data.z || 1)) return;
    // Writing the height resizes the frame's document, which reports again — so an
    // unchanged value would dirty the article's layout on every steady-state tick.
    // Exactly h, no slack: scrollHeight never reads below the frame's own viewport, so
    // any added slack is reported back and grows the frame a little every tick.
    const px = e.data.h + 'px';
    if (f.style.height === px) return;
    if (viewportCoupled(f, e.data.h)) { boxEmbed(f); return; }
    f.style.height = px;
  });
  // Delegated (frames are re-created on every render): track the frame under the
  // pointer so a bare 'f' knows which embed you mean, and wire the expand chips.
  // Once the pointer is INSIDE a frame the parent sees no more mouse events, so the
  // crossing-the-boundary mouseover (target = the iframe element) is the signal.
  document.addEventListener('mouseover', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    // A mouseover anywhere OFF an embed clears it: 'f' must expand only what the
    // pointer is on right now, and a hoverTarget that was only ever set (never
    // cleared) kept re-opening the last diagram from anywhere on the page. Match the
    // wrapper, not just the svg — the chip is a sibling inside it. The full-file html
    // preview is a bare frame with no wrapper, so it is its own host.
    const bare = t.matches('iframe.htmlframe, img.mdimg');
    const host = bare ? t : t.closest('.htmlembed, .mermaid');
    if (!host) { hoverHost = hoverTarget = null; return; }
    // mouseover bubbles at every child boundary the pointer crosses and a mermaid svg
    // has hundreds of children — while the pointer stays inside one host, bail before
    // re-walking the tree for an answer that cannot have changed.
    if (host === hoverHost) return;
    hoverHost = host;
    hoverTarget = bare ? host : host.querySelector('iframe.htmlframe, svg');
  });
  // Leaving the window fires no further mouseover, so clear on the way out (a null
  // relatedTarget is the pointer exiting the document, not moving between elements).
  document.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget) hoverHost = hoverTarget = null;
  });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.embed-full') : null;
    if (!btn) return;
    e.preventDefault();
    const host = btn.closest('.htmlembed, .mermaid');
    expandEmbed(host && host.querySelector('iframe.htmlframe, svg'));
  });
}

// --- Full-window mode for html embeds ('f') ------------------------------------
// Transient by design (no config key): a viewer that reopened with all its chrome
// gone would be alarming. Purely additive CSS on <html> + the frame — the iframe
// node is never touched, so the author page keeps its scroll and in-page state.
let keySource = null;      // contentWindow of the frame that forwarded the last key
let hoverTarget = null;    // embed under the pointer (html frame, mermaid svg or md image)
let hoverHost = null;      // its wrapper — the mouseover fast path compares against this
let focusedFrame = null;
let focusHinted = false;   // the Esc hint is once per session, not once per open

// 'f' expands any embed. The PRESENTATION differs on purpose: an SVG or image has
// no state to lose and wants pan/zoom, so it clones into the lightbox; an iframe must
// never be reparented (that reloads the author page), so it goes full-window in place.
const EMBED_SEL = 'iframe.htmlframe, .mermaid svg, img.mdimg';
// Both embed kinds get the SAME chip: the md path emits it as markup, mermaid injects
// it after run() settles. Authored once so relabeling stays one edit.
const EMBED_CHIP = '<button class="embed-full" title="Full window (f)">⛶</button>';
// Hosted, that page gets the keys, so PgUp, PgDn and Space scroll it.
function focusPreview() {
  const page = HOSTED && previewFrame();
  // Chrome drops the focus of a frame that still loads; its load event asks again.
  if (page && !page.dataset.loaded) return;
  // Not page.focus(): Chrome then gives the viewer the focus again when the host takes it.
  if (page) page.contentWindow.focus();
  else previewEl.focus({ preventScroll: true });
}
// Focus outside the viewer, or in one of its fields or dialogs, stays there.
function claimPreviewFocus() {
  const a = document.activeElement;
  if (document.hasFocus() && (!a || a === document.body || a.id === 'preview' || a === previewFrame())) focusPreview();
}
function frameByWindow(w) {
  if (!w) return null;
  return [...document.querySelectorAll('iframe.htmlframe')].find(f => f.contentWindow === w) || null;
}
// Same answer as frameByWindow, without the document-wide query for the frame we
// already hold. The per-tick resize reports and a held wheel gesture both come from
// the focused frame far more often than not, and both arrive while its document is
// reflowing — exactly where a full selector match is wasted work.
function frameOf(w) {
  if (focusedFrame && focusedFrame.contentWindow === w) return focusedFrame;
  return frameByWindow(w);
}
// Which embed does a bare 'f' mean? The frame you were typing inside, else the one
// under the pointer. No "it's the only one on the page" fallback: that fired with the
// pointer nowhere near it, so 'f' anywhere in a doc with one diagram opened it.
function pickTarget() {
  const typed = frameByWindow(keySource);
  if (typed) return typed;
  // contains(), not a fresh querySelectorAll of every embed: hoverTarget can only ever
  // have come from EMBED_SEL, so the only thing left to check is that a re-render
  // hasn't detached it since.
  return hoverTarget && document.contains(hoverTarget) ? hoverTarget : null;
}
function enterFocus(frame) {
  if (!frame || focusedFrame) return;
  // Nothing else may be layered over a full-window frame.
  showDiagram(false); showGallery(false); showSettings(false); showHelp(false); showPicker(false); showMoreMenu(false);
  focusedFrame = frame;
  frame.setAttribute('data-focused', '');
  document.documentElement.setAttribute('data-focus', '');
  applyZoom();   // reads data-focus: full window is unzoomed, see applyZoom
  resendEmbedZoom(frame);
  if (!focusHinted) { focusHinted = true; showToast('Esc to exit full window', 'info'); }
}
function exitFocus() {
  if (!focusedFrame) return;
  const frame = focusedFrame;
  frame.removeAttribute('data-focused');
  frame.style.height = '';  // let the ResizeObserver re-size the md embed
  focusedFrame = null;
  // A scale chosen for the whole viewport is meaningless back in the column, and left
  // in place it shrank the inline embed for the rest of the session. Sent after
  // clearing focusedFrame so the frame hears it is no longer boxed.
  resendEmbedZoom(frame, 1);
  document.documentElement.removeAttribute('data-focus');
  applyZoom();   // restores the reader zoom
  keySource = null;
  focusPreview();
}
// --- Embed scale ('+' / '-' / '0') ---------------------------------------------
// An embed wider than its box used to show only its left third with nothing in the UI
// able to scale it down. Fitting is ON DEMAND ('0'), never on load: auto-fitting
// everything that overflowed at all shrank near-fitting pages too (a 286-wide page in
// a 238 box opened at 83%, text and all), which reads worse than the scrollbar it
// removed. Nothing here goes to config.json — like full-window mode above, a scale is
// a transient look at one embed, not a viewer preference.
// One step for every gesture (keys, host wheel, relayed frame wheel) — they used to
// carry the pair as three literal expressions with three direction conventions.
const EMBED_MIN = 0.2, EMBED_MAX = 2, EMBED_STEP = 1.25;
// Which sizing contract a frame is under — the one question two places must answer the
// same way: a focused frame is sized by CSS, and so is a standalone .html preview
// (75vh), while an md embed is sized from the height it reports. So the size handler
// must not fight either with content height, and the frame must not pin its vertical
// overflow in either (see FRAME_ZOOM). (Direct-child test, not closest(): the CSS
// contract is .md .htmlembed > .htmlframe, and this runs per resize tick.)
function frameIsBoxed(f) {
  const c = f.parentElement.classList;
  return focusedFrame === f || !c.contains('htmlembed') || c.contains('embed-boxed');
}
// A frame whose content follows its viewport (100vh/100dvh sections, a slide deck)
// reports its own height plus a fixed extra every time it is resized, so sizing it to
// content grows it forever. Legit growth (images, fonts, mermaid) does not repeat the
// same step, so a run of equal steps is the signal: box the frame instead. Steps under
// GROW_MIN are rounding (ceil of a fractional height), not coupling; the same slack
// decides whether two steps are equal.
const GROW_STREAK = 3, GROW_MIN = 3;
function viewportCoupled(f, px) {
  const prev = parseFloat(f.style.height) || 0;
  const step = px - prev;
  if (!prev || step < GROW_MIN) { f.__step = 0; f.__streak = 0; return false; }
  f.__streak = Math.abs(step - f.__step) < GROW_MIN ? f.__streak + 1 : 0;
  f.__step = step;
  return f.__streak >= GROW_STREAK;
}
function boxEmbed(f) {
  f.parentElement.classList.add('embed-boxed');
  f.style.height = '';
  resendEmbedZoom(f);
}
// Ask the frame to scale. dataset.ez is the applied factor: it makes the no-op case
// free (the frame's own ResizeObserver reports after every scale, so without this the
// answer would be posted straight back into the report that prompted it).
// boxed rides along because only the host knows it, and a frame that inferred it from
// its own box would be reading a measurement the host is about to invalidate.
function setEmbedZoom(frame, z) {
  z = Math.round(Math.min(EMBED_MAX, Math.max(EMBED_MIN, z)) * 100) / 100;
  if (frame.dataset.ez === String(z)) return z;
  frame.dataset.ez = String(z);
  const msg = { __scratchZoom: 1, z: z, boxed: frameIsBoxed(frame) };
  try { frame.contentWindow.postMessage(msg, '*'); } catch (_) {}
  return z;
}
function embedZoomOf(frame) { return parseFloat(frame.dataset.ez) || 1; }
// Send even at an unchanged factor: after the boxed contract flips, the frame must
// hear it to lift (or restore) its vertical pin and fit CSS.
function resendEmbedZoom(frame, z = embedZoomOf(frame)) {
  delete frame.dataset.ez;
  return setEmbedZoom(frame, z);
}
// Remember what '0' should fit to. The LARGEST width the frame ever reported, not the
// latest: the first report can land before webfonts/images settle, and a scaled-down
// frame loses its scrollbar and then measures narrower still.
function noteNatW(frame, natW) {
  if (natW && !(frame.__natW > natW)) frame.__natW = natW;
}
// The factor that makes the whole page fit its box — never above 100%: '0' is "reset",
// and blowing a narrow page up to fill the column is not what it asks for.
function embedFit(frame) {
  return frame.__natW ? Math.min(1, frame.clientWidth / frame.__natW) : 1;
}
// mult scales relatively; 0 means "fit to the box". Reports the result, since an embed
// carries no zoom readout of its own — but only when it moved, or holding the wheel at
// the floor would keep re-arming the readout over a picture that isn't changing.
function scaleEmbed(f, mult) {
  if (!f || f.tagName !== 'IFRAME') return false;
  const cur = embedZoomOf(f);
  const z = setEmbedZoom(f, mult ? cur * mult : embedFit(f));
  if (z !== cur) showToast(Math.round(z * 100) + '%', 'info');
  return true;
}
function wheelScale(f, down) { return scaleEmbed(f, down ? 1 / EMBED_STEP : EMBED_STEP); }
// One binding for both embed kinds, so the muscle memory transfers: it scales
// whichever preview is in front — the diagram lightbox if it's open, else the embed
// under the pointer. Bare keys; Ctrl+= / Ctrl+- / Ctrl+0 stay the reader's page zoom.
function scaleKey(key) {
  if (key !== '+' && key !== '=' && key !== '-' && key !== '0') return false;
  const mult = key === '-' ? 1 / EMBED_STEP : (key === '0' ? 0 : EMBED_STEP);
  if (diagramModal.style.display !== 'none') {
    if (dgSvg) { if (mult) dgZoom(mult); else dgReset(); }
    return true;
  }
  // The embed under the pointer — or the focused one, which owns the whole viewport
  // and so is unambiguously what the reader means.
  return scaleEmbed(focusedFrame || pickTarget(), mult);
}

// The one entry point for 'f' / the ⛶ chips, over both embed kinds.
// (No focusedFrame branch: while focused, the keydown handler intercepts every key
// and the chrome that could call this is hidden behind the frame.)
function expandEmbed(target) {
  if (diagramModal.style.display !== 'none') { showDiagram(false); return; }
  const t = target || pickTarget();
  if (!t) {
    // Ambiguous ('f' with several embeds and no pointer/focus hint) reads as a broken
    // key otherwise — say what would disambiguate it.
    if (document.querySelector(EMBED_SEL)) showToast('Hover an embed, then press f', 'info');
    return;
  }
  if (t.tagName === 'IFRAME') enterFocus(t); else openDiagram(t);
}

function enhance(container) {
  armHtmlFrames();
  if (window.hljs) {
    container.querySelectorAll('pre code:not(.hl-done)').forEach(el => { try { window.hljs.highlightElement(el); } catch (e) {} });
  }
  if (window.mermaid) {
    const nodes = container.querySelectorAll('.mermaid');
    if (nodes.length) {
      try {
        // htmlLabels: false makes mermaid size each box from the SVG glyphs it
        // actually paints, instead of an HTML foreignObject measured under this
        // page's own font/zoom — any mismatch there (the zoom setting, the article
        // font-size, an inherited rule) left boxes too small, and a foreignObject
        // clips to its box whatever overflow says. <br/> still works.
        // Both keys are required: mermaid 11.15 silently ignores
        // flowchart.htmlLabels alone (measured — foreignObject either way); only
        // the top-level flag flips the renderer to SVG <text>.
        window.mermaid.initialize({
          startOnLoad: false,
          ...mermaidConfig(),
          securityLevel: 'strict',
          htmlLabels: false,
          flowchart: { htmlLabels: false },
        });
        // Same expand affordance as an html embed — one hover chip, one 'f' key for
        // both. run() is ASYNC and replaces the div's content, so the chips can only
        // go on after its promise settles (settled, not resolved: a diagram that
        // fails to parse still leaves the others rendered). Both handlers, not
        // finally(): finally re-throws, and a parse error is already reported by
        // mermaid's own error node — it must not also surface as an unhandled reject.
        const chips = () => nodes.forEach(el => {
          if (!el.querySelector('svg') || el.querySelector('.embed-full')) return;
          el.insertAdjacentHTML('beforeend', EMBED_CHIP);
        });
        Promise.resolve(window.mermaid.run({ nodes })).then(chips, chips);
      } catch (e) {}
    }
  } else if (!window.__vendorPending) {
    // mermaid unavailable (offline CDN miss, or no DecompressionStream for an inlined
    // export): show the diagram SOURCE as a readable code block instead of a div with
    // whitespace-collapsed text. Skipped while __vendorPending — the offline bootstrap
    // is still decompressing mermaid; replacing the .mermaid div now would be
    // destructive (nothing left to render). The post-boot re-render handles it.
    container.querySelectorAll('.mermaid').forEach(el => {
      const pre = document.createElement('pre'); pre.className = 'code';
      const code = document.createElement('code'); code.textContent = el.textContent;
      pre.appendChild(code); el.replaceWith(pre);
    });
  }
  // KaTeX: render each .math node in place. data-tex holds the source (the DOM
  // decodes the attribute on read). If katex is absent (offline) the raw $…$ left
  // in the node stays visible — graceful degradation, like mermaid above.
  if (window.katex) {
    container.querySelectorAll('.math').forEach(el => {
      const tex = el.getAttribute('data-tex');
      if (tex == null) return;
      try { window.katex.render(tex, el, { displayMode: el.classList.contains('math-display'), throwOnError: false }); }
      catch (e) {}
    });
  }
  // Runs LAST so it also catches the pre.code the mermaid fallback just created.
  decorateCodeBlocks(container);
}

// Code-block chrome: wrap each <pre><code> in a figure with a header (language
// badge + hover-reveal Copy button) and, for real code (a language- class, not
// the raw-markdown source view / plain text / untagged fences), a line-number
// gutter. The gutter lives INSIDE the <pre> so it inherits that context's exact
// font metrics (.md fenced blocks are 14px/1.55, full-file pre.code is 13px/1.55)
// and aligns for free; the <code> becomes the horizontal scroll box so the gutter
// stays put while long lines scroll under it. Copy reuses copyText — the same
// execCommand fallback the rest of the page relies on under file://.
function decorateCodeBlocks(container) {
  container.querySelectorAll('pre > code').forEach(code => {
    const pre = code.parentElement;
    if (!pre || pre.closest('.cb')) return; // already wrapped
    const m = (code.className || '').match(/language-([\w-]+)/);
    const lang = m ? m[1] : '';
    const isMdSrc = code.classList.contains('mdsrc');
    // Shared by gutter + copy — and a load-bearing fidelity contract: a painted
    // stack (paintStack) hides its source arrows with font-size:0 rather than
    // dropping them precisely so this stays byte-exact. Keep it textContent.
    const text = code.textContent.replace(/\n$/, '');

    const fig = document.createElement('figure');
    fig.className = 'cb';
    const head = document.createElement('div');
    head.className = 'cb-head';
    head.innerHTML = (pre.dataset.name ? '<span class="cb-name">' + esc(pre.dataset.name) + '</span>' : '') +
      '<span class="cb-lang">' + esc(lang) + '</span>';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cb-copy';
    btn.setAttribute('aria-label', 'Copy code');
    btn.title = 'Copy';
    btn.innerHTML = PICONS.copy;
    head.appendChild(btn);

    pre.replaceWith(fig);
    fig.appendChild(head);
    fig.appendChild(pre);

    if (lang && !isMdSrc) {
      const lines = text.split('\n');
      if (lines.length > 1) {
        const g = document.createElement('span');
        g.className = 'cb-nos';
        g.setAttribute('aria-hidden', 'true');
        g.textContent = lines.map((_, i) => i + 1).join('\n');
        pre.insertBefore(g, code);
        pre.classList.add('has-nos');
      }
    }

    btn.addEventListener('click', () => {
      copyText(text).then(() => {
        btn.innerHTML = PICONS.check;
        btn.classList.add('copied');
        setTimeout(() => { btn.innerHTML = PICONS.copy; btn.classList.remove('copied'); }, 1200);
      }).catch(() => showToast('Copy failed'));
    });
  });
}

// Compact "when": relative while it reads naturally (today), then a short date,
// with the year only when it isn't this year. Hover shows the full timestamp.
function fmtWhen(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const now = new Date(), diff = now - d;
  if (diff >= 0 && diff < 60e3) return 'just now';
  if (diff >= 0 && diff < 3600e3) return Math.round(diff / 60e3) + 'm ago';
  if (diff >= 0 && diff < 86400e3 && now.toDateString() === d.toDateString()) return Math.round(diff / 3600e3) + 'h ago';
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}
function fmtFull(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString();
}

// Clipboard: navigator.clipboard needs a secure context, but glimpse delivers
// the page via NavigateToString / file:// — an opaque origin where it's absent
// or rejects (the copy silently no-ops). Fall back to a hidden-textarea
// execCommand('copy'), which works in that context (and in the browser).
function execCopy(text) {
  return new Promise((resolve, reject) => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      ok ? resolve() : reject(new Error('execCommand copy failed'));
    } catch (e) { reject(e); }
  });
}
function copyText(text) {
  return navigator.clipboard && navigator.clipboard.writeText
    ? navigator.clipboard.writeText(text).catch(() => execCopy(text))
    : execCopy(text);
}
// Copy the active file's path (Shift+C). Mirrors the 🔗 path button, including
// its absence in exports (the path only means something on the exporter's machine).
function copyActivePath() {
  const f = currentRef && currentRef.f;
  if (!f || EXPORT_MODE) return;
  copyText(f.abs || f.path)
    .then(() => showToast('Path copied', 'success'))
    .catch(() => showToast('Copy failed'));
}

// Copy the active pad's manifest path (Ctrl+Alt+P). Like copyActivePath, the
// path is only meaningful on the exporter's machine, so it's absent in exports.
function copyManifestPath() {
  const pad = currentRef && currentRef.pad;
  if (!pad || EXPORT_MODE) return;
  const path = pad.dir.replace(/\\/g, '/') + '/${MANIFEST_NAME}';
  copyText(path)
    .then(() => showToast('Manifest path copied', 'success'))
    .catch(() => showToast('Copy failed'));
}

// Copy the active file's comments as JSON (Ctrl+Alt+C) — the same shape
// 'scratch comments <file> --json' emits, for handing off to an agent. The
// resolved locate fields (file:line, heading, context) are precomputed on the
// host and embedded as f.commentsExport, so this copies synchronously inside the
// keydown handler (an async host round-trip would lose the clipboard's user
// activation). Works in exports too: comments are content, not a machine-specific
// path. The LIVE f.comments array is the source of truth (it's what add/edit/
// delete mutate); commentsExport is a render-time snapshot we only borrow the
// resolved fields from, by id. So a comment deleted this session is gone here,
// and one added/edited live falls back to the minimal shape until a reload.
function commentItems(f) {
  const resolved = {};
  (f.commentsExport || []).forEach((it) => { resolved[it.id] = it; });
  return (f.comments || []).map((c) => {
    const r = resolved[c.id];
    const quote = (c.anchor && c.anchor.quote ? c.anchor.quote : '').replace(/\s+/g, ' ').trim();
    return r && r.comment === c.body && r.quote === quote
      ? r // unchanged since render — use the fully-resolved snapshot
      : {
          id: c.id, file: f.path, comment: c.body, quote,
          matched: false, line: null, section_heading: null, context: null, context_lines: null,
        };
  });
}
// Drop null-valued keys (unmatched comments carry line/heading/context = null)
// so the copied JSON stays compact — absent key reads the same as null downstream.
function commentsJson(value) {
  return JSON.stringify(value, (_k, v) => v === null ? undefined : v, 2);
}
function copiedToast(n) {
  return n + (n === 1 ? ' comment copied' : ' comments copied');
}
function copyPageComments() {
  const ref = currentRef;
  if (!ref || !ref.f) return;
  const items = commentItems(ref.f);
  if (!items.length) { showToast('No comments on this page'); return; }
  copyText(commentsJson({ pad: ref.pad.name, comments: items }))
    .then(() => showToast(copiedToast(items.length), 'success'))
    .catch(() => showToast('Copy failed'));
}

// Copy EVERY open pad's comments as JSON (Ctrl+Shift+Alt+C) — the whole-view
// counterpart to copyPageComments, matching 'scratch comments <pad> --json'
// (files in tree order, each item carrying its own 'file' key). A multi-pad view
// can't fit that shape, so it nests under a 'pads' array instead.
function copyAllComments() {
  const byPad = [];
  ITEMS.forEach((it) => {
    const items = commentItems(it.f);
    if (!items.length) return;
    let bucket = byPad.find((b) => b.pad === it.pad.name);
    if (!bucket) { bucket = { pad: it.pad.name, comments: [] }; byPad.push(bucket); }
    bucket.comments.push(...items);
  });
  const total = byPad.reduce((n, b) => n + b.comments.length, 0);
  if (!total) { showToast('No comments'); return; }
  copyText(commentsJson(byPad.length === 1 ? byPad[0] : { pads: byPad }))
    .then(() => showToast(copiedToast(total), 'success'))
    .catch(() => showToast('Copy failed'));
}

// Toggle the active file's hidden flag (Ctrl+Alt+H). On a visible file: the host
// sets hidden in scratchpad.json and we drop it from the in-memory model and
// rebuild the tree so the change shows immediately, with NO reload (a reload
// would re-read disk and drop it anyway — this just skips the blink), landing on
// the neighbouring file. On a session-revealed hidden file: the host CLEARS the
// flag — the reveal becomes permanent and the row undims in place. No-op in the
// file:// export, where no host listens.
function hideCurrentFile() {
  const ref = currentRef;
  if (!ref || !ref.f) return;
  if (ref.f.hidden) {
    const undone = postToHost('__scratch_hide', '/hide', { padDir: ref.pad.dir, filePath: ref.f.path, hidden: false });
    if (!undone) { showToast('Hiding is unavailable in exports'); return; }
    revealPatchPending = true; // the manifest write triggers a watcher patch — already announced below
    ref.f.hidden = false;
    linkRevealed.delete(ref.pad.dir + '::' + ref.f.path); // now a normal file — nothing to auto-conceal
    buildTree(ref.pad.dir + '::' + ref.f.path);
    showToast('File unhidden', 'info');
    return;
  }
  const sent = postToHost('__scratch_hide', '/hide', { padDir: ref.pad.dir, filePath: ref.f.path });
  if (!sent) { showToast('Hiding is unavailable in exports'); return; }
  revealPatchPending = true; // ditto: suppress the watcher patch's sync toast
  // Pick a neighbour to land on BEFORE the file leaves ITEMS.
  const idx = ITEMS.findIndex(it => it.pad === ref.pad && it.f === ref.f);
  const nb = idx >= 0 ? (ITEMS[idx + 1] || ITEMS[idx - 1]) : null;
  ref.pad.files = ref.pad.files.filter(f => f !== ref.f);
  buildTree(nb ? nb.pad.dir + '::' + nb.f.path : null); // rebuilds ITEMS + selects the neighbour (or empty state)
  showToast('File hidden', 'info');
}

// ---------------------------------------------------------------------------
// Session reveal of hidden files. Hidden entries never reach the page data (see
// scanPadFiles) — only their paths do (pad.hiddenPaths) — so revealing means
// asking the HOST to include them and push a data patch back. Two triggers:
// following a link that points at a hidden file (reveals that one file) and the
// 'h' shortcut (toggles reveal of ALL hidden files). Reveals live in the
// Reloader, not the manifest: a relaunch hides everything again. No-op in
// exports — the content simply isn't in the file.
let pendingRevealKey = null; // pad.dir::path to select once the reveal patch lands
let revealPatchPending = false; // silence the generic sync toast on that patch
let revealAllOn = false;
const linkRevealed = new Set(); // keys revealed by following a link — auto-concealed on nav away
function requestReveal(pad, filePath) {
  if (!postToHost('__scratch_reveal', '/reveal', { padDir: pad.dir, filePath: filePath })) {
    showToast('Hidden file — not included in this export');
    return;
  }
  pendingRevealKey = pad.dir + '::' + filePath;
  linkRevealed.add(pendingRevealKey);
  revealPatchPending = true;
  showToast('Revealed hidden file', 'info');
}
// A link-reveal is a peek, not a state change: the moment the user lands on any
// OTHER file, the peeked file goes back into hiding (unless the 'h' toggle has
// everything revealed anyway). Called from renderPreview on every selection.
// The conceal is applied locally (drop the file, restore its hiddenPaths entry,
// rebuild the tree) and only NOTED to the host — the host mutates its reveal set
// for the next rebuild but pushes nothing back, since a conceal delivers nothing
// new to the page. That keeps a full disk rebuild off the navigation path.
function concealLinkRevealsExcept(currentKey) {
  if (revealAllOn || !linkRevealed.size) return;
  let changed = false;
  for (const key of linkRevealed) {
    if (key === currentKey) continue;
    const sep = key.indexOf('::');
    const padDir = key.slice(0, sep), filePath = key.slice(sep + 2);
    postToHost('__scratch_reveal', '/reveal', { padDir: padDir, filePath: filePath, conceal: true });
    linkRevealed.delete(key);
    const pad = DATA.pads.find(p => p.dir === padDir);
    if (pad) {
      pad.files = pad.files.filter(f => f.path !== filePath);
      (pad.hiddenPaths = pad.hiddenPaths || []).push(filePath);
      changed = true;
    }
  }
  // prevSelJson = the current file's own JSON → buildTree's skip path: the tree
  // re-renders without the peeked file, the preview (mid-render right now) is
  // left alone.
  if (changed) buildTree(currentKey, currentRef ? JSON.stringify(currentRef.f) : null);
}
function toggleRevealAll() {
  const anyHidden = revealAllOn || DATA.pads.some(p => (p.hiddenPaths || []).length || p.files.some(f => f.hidden));
  if (!anyHidden) { showToast('No hidden files', 'info'); return; }
  if (!postToHost('__scratch_reveal', '/reveal', { all: !revealAllOn })) {
    showToast('Hidden files are not included in this export');
    return;
  }
  revealAllOn = !revealAllOn;
  revealPatchPending = true;
  showToast(revealAllOn ? 'Hidden files revealed' : 'Hidden files hidden again', 'info');
}

// ---------------------------------------------------------------------------
// In-app navigation history (back / forward across viewed documents).
// The viewer is a single setHTML page with NO server and NO real URLs, so the
// WebView's back/forward — including the mouse side buttons (3/4) — would leave
// it for the blank initial entry the host opened before NavigateToString (the
// "empty hanging page"). We mirror every document switch into the History API
// so those buttons traverse the docs we've actually viewed. A buffer entry +
// popstate trap keep the user from ever falling off the start onto that blank
// page (back at the first doc just stays put; forward history is preserved).
let navStack = [];        // [fileKey] viewed, in order
let navIdx = -1;          // current position in navStack
let navApplying = false;  // suppress recording while applying a popstate

function navResolve(key) {
  const sep = key.indexOf('::');
  if (sep < 0) return null;
  const dir = key.slice(0, sep), path = key.slice(sep + 2);
  // Match by string (dir::path) — resilient across reloads that rebuild ITEMS
  // with fresh pad/f objects but identical identities.
  const it = ITEMS.find(x => x.pad.dir === dir && x.f.path === path);
  if (it) return it;
  // A peeked doc is never in ITEMS; re-resolve its pad against the live DATA so a
  // history hop after a reload does not revive a superseded pad object.
  const pk = PEEKED.get(key);
  const pad = pk && DATA.pads.find(p => p.dir === dir);
  return pad ? { pad, f: pk } : null;
}

// Linked-but-unregistered docs opened by following a link. They are never in
// ITEMS (no sidebar row, no prev/next), so the history stack needs its own way
// back to them. Session-only; a data patch does not touch them.
const PEEKED = new Map(); // pad.dir::path → FileView
let pendingPeek = null;   // WebView2 only: { pad, hash } awaiting __scratchPeek
function openPeeked(pad, f, hash) {
  PEEKED.set(pad.dir + '::' + f.path, f);
  renderPreview(pad, f, hash ? { anchor: hash } : { top: true });
}
function applyPeek(req, res) {
  if (!res || !res.file) { showToast('Linked file not found'); return; }
  openPeeked(req.pad, res.file, req.hash);
}
// Follow a link to a file no manifest lists. An export carries such files in
// pad.linked, looked up through pad.linkKeys by "<doc path>::<href>" exactly as
// written (the server resolved paths at export time — the page never does); the
// live page asks the host, which reads the file and replies via __scratchPeek.
function requestPeek(pad, from, href, hash) {
  const key = pad.linkKeys && pad.linkKeys[from.path + '::' + href];
  if (key && pad.linked && pad.linked[key]) { openPeeked(pad, pad.linked[key], hash); return; }
  if (!HAS_HOST) { showToast('Linked file — not included in this export'); return; }
  const req = { pad, hash };
  const payload = { fromAbs: from.abs, href: href };
  const wv = window.chrome && window.chrome.webview;
  if (wv) { pendingPeek = req; try { wv.postMessage({ __scratch_peek: payload }); } catch (_) {} return; }
  fetch(hostUrl('/peek'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    .then(r => r.json(), () => null).then(res => applyPeek(req, res));
}
window.__scratchPeek = function (res) {
  const req = pendingPeek; pendingPeek = null;
  if (req) applyPeek(req, res);
};

// Record a document switch as a History API entry. Called from renderPreview
// for every switch; skipped while applying a popstate and de-duped when the key
// is unchanged (raw-mode toggles, theme re-renders, hot-reloads of the same
// file all re-call renderPreview without being real navigations).
function navRecord(key) {
  if (navApplying) return;
  if (navIdx >= 0 && navStack[navIdx] === key) return;
  if (navStack.length === 0) {
    // Buffer entry: a same-document history slot below the first doc, so the
    // first "back" is absorbed here (we bounce forward) instead of reloading
    // the blank initial page cross-document.
    try { history.replaceState({ scratchNav: '__buffer__' }, '', location.href.split('#')[0]); } catch (_) {}
  }
  navStack = navStack.slice(0, navIdx + 1);
  navStack.push(key);
  navIdx = navStack.length - 1;
  try {
    if (/^https?:$/.test(location.protocol)) {
      // A hash, not pushState: Vimium keeps the first box it scrolled (the sidebar, when a short
      // file has nothing to scroll) and picks again only after a hashchange.
      navApplying = true;
      location.hash = '/' + navIdx;
      history.replaceState({ scratchNav: navIdx }, '');
    } else history.pushState({ scratchNav: navIdx }, '');
  } catch (_) {} finally { navApplying = false; }
}
// Vimium scrolls the element clicked last: a sidebar row, or text that a render has replaced.
// Without this event it picks the largest scroll box, which is the preview.
window.addEventListener('DOMActivate', (e) => e.stopPropagation(), true);

window.addEventListener('popstate', (e) => {
  if (navApplying) return;
  const v = e.state && e.state.scratchNav;
  if (v === '__buffer__' || v == null) {
    // At (or below) the buffer — bounce forward to the first doc so the blank
    // initial page is never shown. forward() keeps any forward entries intact.
    if (navStack.length) { try { history.forward(); } catch (_) {} }
    return;
  }
  const idx = typeof v === 'number' ? v : -1;
  if (idx < 0 || idx >= navStack.length || idx === navIdx) return;
  const it = navResolve(navStack[idx]);
  if (!it) return;
  navIdx = idx;
  navApplying = true;
  try { renderPreview(it.pad, it.f); } finally { navApplying = false; }
});

const PICONS = Object.fromEntries(Object.entries({
  link: '<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  full: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
}).map(([k, d]) => [k, svgIcon(d)]));

// nav describes how this render was triggered, which decides the scroll target:
//   • { anchor }   — a link with a #fragment → land on that heading
//   • { top:true } — a plain link → top of the doc (a fresh read, not a resume)
//   • absent       — left-nav / history / re-render → restore the remembered scroll
function renderPreview(pad, f, nav) {
  // Remember the outgoing file's scroll so returning to it lands where you left
  // off (session-only — not persisted across launches).
  if (current && previewEl && !previewFrame()) scrollMem[current] = previewEl.scrollTop;
  // A hosted viewer without focus takes none.
  const takeFocus = !HOSTED || document.hasFocus();
  // Chrome leaves the window without focus when a focused frame is removed.
  if (HOSTED && takeFocus && document.activeElement?.matches('iframe.htmlframe')) previewEl.focus({ preventScroll: true });
  // A render replaces the frames, so a focused one is about to become a detached
  // node — drop out first rather than leave the chrome hidden with nothing over it.
  exitFocus();
  // Both point at nodes this render is about to detach — holding either would keep a
  // whole discarded iframe document (or SVG subtree) reachable until the next
  // hover/keystroke.
  hoverHost = hoverTarget = keySource = null;
  cancelPin(); // a re-render invalidates any in-flight anchor re-pin (stale element)
  current = pad.dir + '::' + f.path; currentRef = { pad, f };
  concealLinkRevealsExcept(current);
  navRecord(current);
  curIdx = ITEMS.findIndex(it => it.pad === pad && it.f === f);
  // Meta is one row of chips: type, then linked, then #tags.
  const title = f.title || f.path;
  const chip = (text, cls) => '<span class="chip' + (cls ? ' ' + cls : '') + '">' + text + '</span>';
  const metaLine = chip(f.registered ? esc(f.type || 'note') : 'unregistered', 'ctype') +
    (f.external ? chip('linked') : '') +
    (f.tags || []).map(t => chip('#' + esc(t))).join('');
  const slash = f.path.lastIndexOf('/');
  const crumb = (slash < 0 ? '' : '<span class="pdir">' + esc(f.path.slice(0, slash + 1)) + '</span>') +
    '<b>' + esc(f.path.slice(slash + 1)) + '</b>';
  const canRaw = (f.kind === 'markdown' || f.kind === 'html') && f.content != null;
  const canFull = f.kind === 'html' && f.content != null && !rawMode;
  const canCopyContent = f.content != null && (f.kind === 'markdown' || f.kind === 'html' || f.kind === 'code' || f.kind === 'text');
  // Excalidraw scenes are editable IN PLACE, but only where a host can persist
  // the save (live viewer) — an export has neither a write channel nor the
  // #exca-cdn island the editor loads from, so no button there.
  // f.source is set only for .excalidraw scenes — it IS the drawing marker.
  const canDraw = HAS_HOST && excaCdn() && f.kind === 'image' && f.source;
  const ib = (id, cls, icon, title) => '<button class="icon-btn sm' + (cls ? ' ' + cls : '') + '"' + (id ? ' id="' + id + '"' : '') +
    ' title="' + title + '" aria-label="' + title + '">' + PICONS[icon] + '</button>';
  const ctrls = '<span class="pctrls">' +
    (canRaw
      ? '<span class="seg sm"><button class="' + (!rawMode ? 'on' : '') + '" id="vRendered">rendered</button>' +
        '<button class="' + (rawMode ? 'on' : '') + '" id="vRaw">raw</button></span>'
      : '') +
    // The path is the exporter's local filesystem path — meaningless to whoever
    // receives an exported copy, so exports don't offer it.
    (EXPORT_MODE ? '' : ib('copyPath', '', 'link', 'Copy path')) +
    (canDraw ? ib('', 'excaEditBtn', 'edit', 'Edit drawing') : '') +
    (canCopyContent ? ib('copyContent', '', 'copy', 'Copy content') : '') +
    (canFull ? ib('vFull', '', 'full', 'Full window (f)') : '') +
    '</span>';
  // File dates, kept quiet next to the controls. An untouched file has
  // created === updated — one "created" entry says it all.
  const dateBits = [];
  if (f.created && fmtWhen(f.created)) dateBits.push(['created', f.created]);
  if (f.updated && fmtWhen(f.updated) && !(f.created && fmtWhen(f.created) === fmtWhen(f.updated))) {
    dateBits.push(['updated', f.updated]);
  }
  const datesHtml = dateBits.length
    ? '<span class="pdates" title="' + esc(dateBits.map(([w, iso]) => w + ' ' + fmtFull(iso)).join(' · ')) + '">' +
      dateBits.map(([w, iso]) => w + ' ' + esc(fmtWhen(iso))).join(' · ') + '</span>'
    : '';

  const codePre = (cls, body) => '<pre class="code" data-name="' + esc(f.path) + '"><code' + cls + '>' + body + '</code></pre>';
  let bodyHtml = '';
  if (f.kind === 'toolarge') bodyHtml = '<div class="notice">File too large to preview.</div>';
  // Empty scene: content is null on purpose (a blank SVG stretched full-width is
  // invisible whitespace). Where editing is possible, put the entry point right
  // in the middle of the card — no reaching for the toolbar.
  else if (f.emptyScene) bodyHtml = canDraw
    ? '<div class="exca-empty"><span>Empty drawing</span><button class="pbtn excaEditBtn">✏️ start drawing</button></div>'
    : '<div class="notice">Empty drawing.</div>';
  else if (f.kind === 'image' && f.content) {
    // .excalidraw scenes arrive as server-rendered SVG data URIs; stretch them
    // to the card width (vector, so no blur) — photos/screenshots keep natural size.
    const cls = /\.excalidraw$/i.test(f.path) ? ' class="excalidraw"' : '';
    bodyHtml = '<div class="imgwrap"><img' + cls + ' src="' + f.content + '" alt="' + esc(f.path) + '"/></div>';
  }
  else if (f.kind === 'markdown' && f.content != null) bodyHtml = rawMode
    ? (window.hljs
        ? codePre(' class="hljs hl-done mdsrc"', highlightRawMarkdown(f.content))
        : codePre(' class="language-markdown"', esc(f.content)))
    : '<div class="md">' + renderMarkdown(f.content) + '</div>';
  else if (f.kind === 'html' && f.content != null) bodyHtml = rawMode
    ? codePre(' class="language-html"', esc(f.content))
    // Sandboxed with allow-scripts so interactive author pages run their own JS;
    // opaque-origin iframe still blocks host/parent access. srcdoc is attr-escaped.
    : htmlFrame(f.content, (page) => FRAME_SCROLLBAR + page + frameScript(false, nav && nav.anchor) + CMT_FRAME_SCRIPT);
  else if ((f.kind === 'code' || f.kind === 'text') && f.content != null) {
    const cls = f.lang ? ' class="language-' + esc(normLang(f.lang)) + '"' : '';
    bodyHtml = codePre(cls, esc(f.content));
  } else bodyHtml = '<div class="notice">No preview available (binary or missing file).</div>';

  const preview = document.getElementById('preview');
  // One reading column wraps the whole view so the header strip, title, meta,
  // and body all share a single left edge (per-element margins no longer fight
  // the centering).
  const fill = !rawMode && (f.kind === 'html' || f.kind === 'image');
  preview.innerHTML = '<div class="pbody' + (fill ? ' fill' : '') + '">' +
    (fill ? '' : '<div class="mgrip" title="Drag to set width · double-click to reset"></div><div class="mspan"></div>') +
    '<div class="phead"><span class="pfile" title="' + esc(f.path) + '">' + crumb + '</span>' + datesHtml + ctrls + '</div>' +
    '<div class="pintro"><h1 class="ptitle">' + esc(title) + '</h1>' +
    '<div class="pmeta">' + metaLine + '</div>' +
    (f.description ? '<div class="pdesc">' + esc(f.description) + '</div>' : '') +
    '</div>' + bodyHtml +
    '</div>';
  // The doc's own leading H1 already names it; showing the manifest title too repeats it.
  const firstH1 = preview.querySelector('.pbody > .md > h1:first-child');
  if (firstH1 && firstH1.textContent.trim().toLowerCase() === title.trim().toLowerCase()) {
    preview.querySelector('.ptitle').remove();
  }

  // The preview pane is the only scrollable element (html/body are overflow:hidden),
  // so keyboard scrolling and a browser Vimium need it focused to act on it — they
  // target the focused/document element, not an arbitrary inner overflow box.
  // preventScroll so this never fights the reload scroll-position restore.
  const page = previewFrame();
  if (page) page.addEventListener('load', () => {
    if (scrollMem[current]) page.contentWindow.postMessage({ __scratchScrollTo: 1, y: scrollMem[current] }, '*');
    page.dataset.loaded = '1';
    if (HOSTED) claimPreviewFocus();
  });
  if (nav && (nav.top || (page && nav.anchor))) scrollMem[current] = 0;
  if (takeFocus) preview.focus({ preventScroll: true });

  if (canFull) {
    document.getElementById('vFull').addEventListener('click', () => {
      // Through expandEmbed like every other trigger, so all three doors stay one door.
      expandEmbed(preview.querySelector('iframe.htmlframe'));
    });
  }
  if (canRaw) {
    const rd = document.getElementById('vRendered'), rw = document.getElementById('vRaw');
    rd.addEventListener('click', () => { if (rawMode) { setRaw(false); renderPreview(pad, f); } });
    rw.addEventListener('click', () => { if (!rawMode) { setRaw(true); renderPreview(pad, f); } });
  }
  // Swap to a check icon and pop a toast so the action registers
  // whether the user is looking at the button or the corner.
  const flash = (btn, icon, toast) => {
    btn.innerHTML = PICONS.check;
    btn.classList.add('on');
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => { btn.innerHTML = PICONS[icon]; btn.classList.remove('on'); }, 1200);
    showToast(toast, 'success');
  };
  const cp = document.getElementById('copyPath');
  if (cp) cp.addEventListener('click', () =>
    copyText(f.abs || f.path)
      .then(() => flash(cp, 'link', 'Path copied'))
      .catch(() => showToast('Copy failed')));
  const cc = document.getElementById('copyContent');
  if (cc) cc.addEventListener('click', () =>
    copyText(f.content)
      .then(() => flash(cc, 'copy', 'Content copied'))
      .catch(() => showToast('Copy failed')));
  // Every edit entry point (toolbar button, empty-scene placeholder) shares one class.
  preview.querySelectorAll('.excaEditBtn').forEach((b) =>
    b.addEventListener('click', () => openExcalidrawEditor(pad, f)));
  syncClearCommentsBtn(); // the clear-comments button is created/removed there, not in the markup
  enhance(preview);
  // After hljs rewrote the code blocks' text nodes — comment quote-matching
  // walks the final DOM. (With no .md container, applyComments hands off to the
  // standalone .html preview frame, which marks its own document.)
  applyComments();
  buildToc();
  document.querySelectorAll('.frow').forEach(el => el.classList.toggle('active', el.dataset.key === current));
  expandActiveGroup();
  scrollActiveRowIntoView();
  const wantKey = current;
  // A link with a #fragment lands on the heading — beating the rAF re-apply below,
  // so the scroll-restore is skipped entirely when an anchor target resolves.
  if (nav && nav.anchor) {
    // Land on the heading and keep it pinned while layout settles (hljs/mermaid/
    // images/embeds shift heights right after render). cancelPin() above already
    // killed any prior pin, so this jump owns the re-pin window.
    pinAnchor(document.getElementById(nav.anchor));
    return;
  }
  // A plain link forces the top (nav.top); left-nav / history / re-renders resume
  // where the file was last left (0 the first time it's opened).
  const wantScroll = scrollMem[current] || 0;
  if (previewEl) {
    previewEl.scrollTop = wantScroll;
    // Highlighting / images / async content can shift heights right after render
    // and nudge the position, so re-apply once layout settles — unless the user
    // already switched away (wantKey stale) or scrolled the restored view.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (current === wantKey && previewEl && previewEl.scrollTop !== wantScroll) {
          previewEl.scrollTop = wantScroll;
        }
      });
    }
  }
}

// Sidebar file-kind glyphs (Lucide-style, currentColor so they track the theme
// and the active-row accent). Purely visual, driven by f.kind; unknown kinds
// (binary/toolarge/missing) fall back to a generic file. Trusted static markup —
// never interpolates file data.
const FILE_ICON_PATHS = {
  markdown: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6"/><path d="M9 17h6"/>',
  code: '<path d="M14 9l3 3-3 3"/><path d="M10 9l-3 3 3 3"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
  html: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M9 10l-2 2 2 2"/><path d="M15 10l2 2-2 2"/>',
  text: '<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/>',
};
const FILE_ICON_DEFAULT = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>';
function svgIcon(paths, cls) {
  return '<svg' + (cls ? ' class="' + cls + '"' : '') + ' viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
}
function fileIcon(kind) {
  return svgIcon(FILE_ICON_PATHS[kind] || FILE_ICON_DEFAULT, 'ficon');
}
// Session-only group collapse overrides: group key -> collapsed bool. Set when the
// user toggles a group header; consulted on every rebuild so a toggle survives a
// hot-reload. Never persisted — a fresh page load starts empty, restoring the
// layout-authored default (see decision: collapse toggles are ephemeral).
const groupCollapseState = {};
// Pad dir -> collapsed bool, for the pad sections of a pad set.
const padCollapseState = {};

// Mark the pad section that holds the open file, and unfold it so a link from
// another pad lands on a visible row.
function syncCurrentPad() {
  const sec = document.querySelector('.frow.active')?.closest('.padsec');
  document.querySelectorAll('.padsec').forEach(el => el.classList.toggle('cur', el === sec));
  document.querySelectorAll('#padname .hpad').forEach(el => el.classList.toggle('cur', !!sec && el.dataset.pad === sec.dataset.pad));
  if (sec && sec.classList.contains('collapsed')) setGroupCollapsed(sec, false);
}

// Client mirror of groupKey() in manifest.ts — normalize a group name to its
// comparison key ('' = ungrouped). Guards against non-strings since the layout
// reaches the client as raw JSON (not necessarily via sanitizeLayout).
function groupKey(raw) {
  return (typeof raw === 'string' ? raw : '').trim().toLowerCase();
}

// Mirror of orderGroupKeys() in manifest.ts — KEEP IN SYNC. present = group keys in
// first-appearance order; returns the ordered subset per the layout hint. (The
// layout.groups guard is intentionally stronger than the TS copy — client input
// isn't guaranteed to have passed through sanitizeLayout.)
function orderGroups(present, layout) {
  if (!layout || !Array.isArray(layout.groups)) return present;
  const presentSet = new Set(present), emitted = new Set(), out = [];
  layout.groups.forEach((gr) => {
    const key = groupKey(gr && gr.name);
    if (!presentSet.has(key) || emitted.has(key)) return;
    out.push(key); emitted.add(key);
  });
  present.forEach((key) => { if (key !== '' && !emitted.has(key)) { out.push(key); emitted.add(key); } });
  if (presentSet.has('') && !emitted.has('')) out.push('');
  return out;
}

// Keys of groups the layout marks collapsed-by-default.
function layoutCollapsedSet(layout) {
  const s = new Set();
  if (layout && Array.isArray(layout.groups)) layout.groups.forEach((gr) => {
    if (gr && gr.collapsed === true) s.add(groupKey(gr.name));
  });
  return s;
}

// Single write-through for the collapse state of a group or a pad section: DOM
// class, the header's aria-expanded, and the in-session override map (never
// persisted — see buildTree).
function setGroupCollapsed(box, collapsed) {
  if (!box) return;
  const pad = box.classList.contains('padsec');
  box.classList.toggle('collapsed', collapsed);
  box.querySelector(pad ? '.plabel' : '.glabel')?.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  if (pad) padCollapseState[box.dataset.pad] = collapsed;
  else groupCollapseState[box.dataset.group] = collapsed;
}

function toggleGroup(headerEl) {
  const box = headerEl.closest('.ggroup, .padsec');
  if (box) setGroupCollapsed(box, !box.classList.contains('collapsed'));
}

// Collapse/expand the group holding the active file — bound to ←/→ (a dedicated
// designation, distinct from ↑/↓ file nav).
function setActiveGroupCollapsed(collapsed) {
  setGroupCollapsed(document.querySelector('.frow.active')?.closest('.ggroup'), collapsed);
}

// Selecting a file inside a collapsed group auto-expands it so the active row is
// visible (nav order spans collapsed groups — see ITEMS).
function expandActiveGroup() {
  setGroupCollapsed(document.querySelector('.frow.active')?.closest('.ggroup.collapsed'), false);
  syncCurrentPad();
}

// Keep the active row inside the tree's own scroll viewport, so walking the list
// with the arrow keys never leaves the selection above or below the fold. Minimal
// scroll (nearest edge, never centred) — the list only moves once the selection
// would go off-screen. Done by hand instead of scrollIntoView(): that walks every
// scrollable ancestor and drags the preview pane with it under WebView2.
const ROW_EDGE_GAP = 8;
function scrollRowIntoView(list, row) {
  if (!list || !row || typeof row.getBoundingClientRect !== 'function') return;
  const r = row.getBoundingClientRect(), t = list.getBoundingClientRect();
  if (!t.height) return; // collapsed / hidden sidebar: nothing to scroll
  let d = 0;
  if (r.top < t.top + ROW_EDGE_GAP) d = r.top - t.top - ROW_EDGE_GAP;
  else if (r.bottom > t.bottom - ROW_EDGE_GAP) d = r.bottom - t.bottom + ROW_EDGE_GAP;
  if (d) list.scrollTop = Math.max(0, list.scrollTop + d);
}
function scrollActiveRowIntoView() {
  const tree = document.getElementById('tree');
  scrollRowIntoView(tree, tree && tree.querySelector('.frow.active'));
}

function buildTree(preferKey, prevSelJson) {
  const tree = document.getElementById('tree');
  // Single-pad focus: the viewer shows the current pad's files as a flat list —
  // no pad-level grouping or switching. (Multiple pads, if ever passed, are
  // listed together; the current pad is the only mental model.)
  const items = [];
  DATA.pads.forEach((pad, pi) => pad.files.forEach((f, fi) => items.push({ pad, f, pi, fi })));
  // Group files by their (optional) group, preserving first-appearance order of
  // both the groups and the files within each. Ungrouped files share the '' key,
  // rendered under the default "FILES" header. ITEMS (j/k nav order) is rebuilt in
  // the final grouped order so keyboard navigation matches the visible layout.
  // Grouping is case-insensitive (headers render uppercase, so "Resolved" and
  // "RESOLVED" are the same group); the first-seen casing wins as the label.
  // A pad set gets one section per pad, each grouped and ordered by its own
  // layout; otherwise every pad shares one section. A section's scope prefixes
  // its group keys so same-named groups in two pads fold independently.
  const setMode = DATA.pads.some(p => p.set);
  const sections = (setMode ? DATA.pads.map((pad, pi) => ({ pad, pi, its: items.filter(it => it.pi === pi) }))
    : [{ pad: null, pi: -1, its: items }]).map((s) => {
    const scope = s.pad ? s.pad.dir + '\\u0001' : '';
    const groups = new Map();
    s.its.forEach((it) => {
      const g = scope + groupKey(it.f.group);
      it.gk = g;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(it);
    });
    // Group DISPLAY order honors the pad's optional layout (mirror of orderGroupKeys
    // in manifest.ts). Layout is a per-pad hint, so a merged multi-pad section
    // falls back to first-appearance (the Map preserves it).
    const layout = s.pad ? s.pad.layout : DATA.pads.length === 1 ? DATA.pads[0].layout : null;
    const bare = [...groups.keys()].map(k => k.slice(scope.length));
    const groupOrder = orderGroups(bare, layout).map(k => scope + k);
    const collapsedDefault = new Set([...layoutCollapsedSet(layout)].map(k => scope + k));
    return { ...s, groups, groupOrder, collapsedDefault };
  });
  const collapsedDefault = new Set(sections.flatMap(s => [...s.collapsedDefault]));
  ITEMS = sections.flatMap(s => s.groupOrder.flatMap((g) => s.groups.get(g)));

  const primary = setMode ? DATA.pads.find(p => p.set && p.set.primary) : null;
  const relOf = (pad) => (pad.set && pad.set.rel) || 'related';
  const relTip = (pad) => {
    const pn = primary ? primary.name : '';
    return pad.set && pad.set.direction === 'in' ? pad.name + ' ' + relOf(pad) + ' ' + pn : pn + ' ' + relOf(pad) + ' ' + pad.name;
  };
  const padname = document.getElementById('padname');
  if (primary) {
    padname.innerHTML = '<button class="hpad primary" data-pad="' + esc(primary.dir) + '">' + esc(primary.name) + '</button>' +
      DATA.pads.filter(p => p !== primary).map(p =>
        '<button class="hpad" data-pad="' + esc(p.dir) + '" title="' + esc(relTip(p)) + '">' +
        '<span class="hrel">' + esc(relOf(p)) + '</span>' + esc(p.name) + '</button>').join('');
    padname.querySelectorAll('.hpad').forEach(b => b.addEventListener('click', () => {
      const sec = Array.from(document.querySelectorAll('.padsec')).find(s => s.dataset.pad === b.dataset.pad);
      if (!sec) return;
      setGroupCollapsed(sec, false);
      sec.scrollIntoView({ block: 'start' });
    }));
  } else {
    padname.textContent = DATA.pads.length === 1 ? DATA.pads[0].name : DATA.rootLabel;
  }

  if (!items.length) {
    const msg = DATA.pads.length
      ? '<div class="empty"><div class="big">Empty scratchpad</div><div>No files yet.</div></div>'
      : '<div class="empty"><div class="big">No scratchpad here</div><div>Create one: <code>scratch new &lt;name&gt; --dir &lt;parent&gt;</code></div></div>';
    document.getElementById('preview').innerHTML = msg;
    tree.innerHTML = '<div class="label">FILES</div><div class="notice" style="padding:8px">none</div>';
    return;
  }

  let html = '';
  sections.forEach(({ pad, groups, groupOrder }) => {
  if (pad) {
    const folded = !!padCollapseState[pad.dir];
    const tag = pad === primary ? ''
      : '<span class="prel" title="' + esc(relTip(pad)) + '">' + esc(relOf(pad)) + '</span>';
    html += '<div class="padsec' + (folded ? ' collapsed' : '') + '" data-pad="' + esc(pad.dir) + '">' +
      '<div class="label plabel" role="button" tabindex="0" aria-expanded="' + (folded ? 'false' : 'true') + '">' +
      '<span class="gcaret" aria-hidden="true"></span><span class="pname">' + esc(pad.name) + '</span>' +
      tag + '</div><div class="prows">';
  }
  groupOrder.forEach((g) => {
    // First-seen casing labels the group (headers render uppercase); '' → "FILES".
    const label = groups.get(g)[0].f.group || '';
    // Collapse state: a user's in-session toggle (groupCollapseState) wins; otherwise
    // the layout default. Toggles are DOM-only and never persisted — relaunch (a fresh
    // page, empty groupCollapseState) restores the layout default.
    const isCollapsed = g in groupCollapseState ? groupCollapseState[g] : collapsedDefault.has(g);
    html += '<div class="ggroup' + (isCollapsed ? ' collapsed' : '') + '" data-group="' + esc(g) + '">';
    html += '<div class="label glabel" role="button" tabindex="0" aria-expanded="' + (isCollapsed ? 'false' : 'true') + '">' +
      '<span class="gcaret" aria-hidden="true"></span>' + (label ? esc(label) : 'FILES') + '</div>';
    html += '<div class="grows">';
    groups.get(g).forEach(({ pad, f, pi, fi }) => {
      const key = pad.dir + '::' + f.path;
      const cls = 'frow' + (f.registered ? '' : ' unreg') + (f.hidden ? ' revealed' : '');
      const ttl = f.title || f.path;
      const tip = ttl + ' · ' + (f.registered ? (f.type || 'note') : 'unregistered');
      html += '<div class="' + cls + '" data-key="' + esc(key) + '" data-pi="' + pi + '" data-fi="' + fi + '" title="' + esc(tip) + '">' +
        fileIcon(f.kind) + '<span class="fttl">' + esc(ttl) + '</span><span class="fdot" aria-hidden="true"></span></div>';
    });
    html += '</div></div>';
  });
  if (pad) html += '</div></div>';
  });
  // Only swap the tree DOM when the markup actually changed — otherwise reloading
  // (or re-selecting) needlessly destroys/recreates the sidebar = a visible flash.
  // Compare against the last GENERATED string (reading back innerHTML is unreliable
  // — the browser normalizes it).
  if (lastTreeHtml !== html) {
    lastTreeHtml = html;
    tree.innerHTML = html;
    tree.querySelectorAll('.frow[data-fi]').forEach(row => row.addEventListener('click', () => {
      const pad = DATA.pads[+row.dataset.pi]; renderPreview(pad, pad.files[+row.dataset.fi]);
      setDrawer(false);
    }));
    tree.querySelectorAll('.glabel, .plabel').forEach(h => {
      h.addEventListener('click', () => toggleGroup(h));
      h.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(h); }
      });
    });
  }

  updateCommentsCount();

  // On a hot-reload we re-select the file the user was on (by pad::path) so the
  // view doesn't jump back to the top. If it's gone (deleted/renamed), fall back
  // to the first file in sidebar order that is not in a collapsed group, and drop
  // raw mode.
  const isFolded = (it) => {
    if (setMode && padCollapseState[it.pad.dir]) return true;
    return it.gk in groupCollapseState ? groupCollapseState[it.gk] : collapsedDefault.has(it.gk);
  };
  let sel = ITEMS.find(it => !isFolded(it)) ?? ITEMS[0];
  if (preferKey) {
    const m = items.find(it => (it.pad.dir + '::' + it.f.path) === preferKey);
    if (m) sel = m;
  }
  // On a hot-reload, if the selected file is byte-for-byte unchanged, skip the
  // preview re-render (it swaps innerHTML + re-runs hljs/mermaid → a visible
  // blink). Just refresh the tree's active highlight and leave the preview be.
  const selKey = sel.pad.dir + '::' + sel.f.path;
  if (prevSelJson != null && selKey === current && JSON.stringify(sel.f) === prevSelJson) {
    // Re-bind to the FRESH objects even though the preview stays put: DATA was
    // just swapped, and a stale currentRef.pad would make later lookups (e.g.
    // link resolution against pad.files/hiddenPaths) miss files this patch added.
    currentRef = { pad: sel.pad, f: sel.f };
    document.querySelectorAll('.frow').forEach(el => el.classList.toggle('active', el.dataset.key === current));
    expandActiveGroup();
    scrollActiveRowIntoView();
    return;
  }
  renderPreview(sel.pad, sel.f);
}

// On-demand reload (native host): on a reload request the launcher rebuilds from
// disk and calls this via win.send(__scratchReload(...)). We patch DATA in place
// and re-render, preserving the selected file, raw mode, and scroll position —
// and skipping the preview re-render entirely when the open file is unchanged
// (buildTree handles that). (When the set of needed vendor bundles GROWS, the
// launcher re-navigates the whole page instead so highlighting/diagrams load.)
// Transient bottom-left toast (reload feedback). Re-triggerable: each call resets
// the auto-dismiss timer; an optional variant ('success' | 'info') tints it.
let _toastTimer;
function showToast(msg, variant) {
  // Guard the document ref: a deferred caller (e.g. the reload toast) can fire
  // after the DOM is gone (headless teardown), where document is undefined.
  if (typeof document === 'undefined') return;
  const el = document.getElementById('toast');
  if (!el) return;
  clearTimeout(_toastTimer);
  el.classList.remove('toast-success', 'toast-info');
  el.textContent = msg;
  if (variant) el.classList.add('toast-' + variant);
  el.classList.add('visible');
  _toastTimer = setTimeout(() => el.classList.remove('visible'), 2000);
}

// quiet=true is the hard-refresh auto-sync (see the bootstrap below): patch
// silently if disk drifted, and say NOTHING when it matches — otherwise every
// plain launch/refresh (where the embedded island already equals disk) would
// flash a toast. The user-initiated 'r' reload (quiet falsy) always gives feedback.
// commentsExport is a snapshot the host RE-RESOLVES on every disk read, while the
// page mutates comments locally without it. Counting it as a change would make the
// viewer's own comment write echo back as a content change — rebuilding the tree,
// reloading an .html preview's iframe and toasting, for a write we already applied.
function reloadSansDerived(p) {
  return JSON.stringify(p, (k, v) => (k === 'commentsExport' ? undefined : v));
}
// Adopt the freshly-resolved snapshots so the copy shortcut stays current. Mutates
// the existing file objects in place — currentRef holds one of them.
function adoptCommentsExport(payload) {
  const byKey = {};
  (DATA.pads || []).forEach(p => (p.files || []).forEach(f => { byKey[p.dir + '::' + f.path] = f; }));
  (payload.pads || []).forEach(p => (p.files || []).forEach(f => {
    const cur = byKey[p.dir + '::' + f.path];
    if (cur) cur.commentsExport = f.commentsExport;
  }));
}
window.__scratchReload = function (payload, quiet) {
  if (!payload || !payload.pads) return;
  // Nothing on disk changed since last render → no DOM swap, no flash; just tell
  // the user it's current. This is the common case when reload is pressed out of habit.
  if (reloadSansDerived(payload) === reloadSansDerived(DATA)) {
    adoptCommentsExport(payload);
    // A reveal that changed nothing still owes the user the navigation: the file
    // is already in DATA (e.g. the host had it revealed) — jump to it directly.
    if (pendingRevealKey) {
      const it = ITEMS.find(x => (x.pad.dir + '::' + x.f.path) === pendingRevealKey);
      pendingRevealKey = null; revealPatchPending = false;
      if (it) renderPreview(it.pad, it.f, { top: true });
      return;
    }
    revealPatchPending = false;
    if (!quiet) showToast('No changes — up to date', 'info');
    return;
  }
  // A pending reveal wins the selection: the patch we're applying is the one
  // that carries the newly-revealed file, so land on it.
  const key = pendingRevealKey || (currentRef ? currentRef.pad.dir + '::' + currentRef.f.path : null);
  pendingRevealKey = null;
  const prevSelJson = currentRef ? JSON.stringify(currentRef.f) : null;
  const pv = document.getElementById('preview');
  const scroll = pv ? pv.scrollTop : 0;
  DATA = payload;
  buildTree(key, prevSelJson);
  const pv2 = document.getElementById('preview');
  if (pv2) pv2.scrollTop = scroll;
  // A reveal patch already announced itself ("Revealed hidden file" / the 'h'
  // toggle toast) — a "Synced from disk" on top would misread as a file change.
  if (revealPatchPending) { revealPatchPending = false; return; }
  showToast(quiet ? 'Synced from disk' : 'Reloaded from disk', 'success');
};

// Theme + settings. The server embeds the persisted choice (#settings island,
// from the user config file); changes are pushed back through whichever channel
// exists: WebView2 postMessage → POST /settings (browser server) → localStorage
// (the file:// export, where no host is listening).
// Theme registry for the page (id/label + 4 swatch dots per mode) — theme cards
// are rendered client-side because the starred strip changes as stars toggle.
const THEMES = (function () {
  try { return JSON.parse(document.getElementById('themes').textContent); } catch (_) { return []; }
})();
const THEME_IDS = THEMES.map((t) => t.id);
// Mirror of sanitizeStarred (src/config.ts) — keep in sync: known ids, deduped, newest 3 (FIFO).
function clampStarred(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const id of v) if (typeof id === 'string' && THEME_IDS.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
  return out.slice(-3);
}
const SETTINGS = (function () {
  let s = { themeMode: 'system', colorTheme: 'ember', starredThemes: [], gridStyle: 'dots', wideMode: false, fontPreset: 'system', readingFont: 'sans', readingSize: 'm', measure: MEASURE_DEFAULT, sidebarCollapsed: false, sidebarSide: 'left', topbarCollapsed: false, tocVisible: false, zoom: 1, autoReload: true };
  try { s = Object.assign(s, JSON.parse(document.getElementById('settings').textContent)); } catch (_) {}
  // With no host the embedded snapshot is whatever the exporting machine had
  // saved — the reader's own remembered choice wins ('scratch.theme' is the
  // pre-settings key, kept as a migration seed). EXCEPT for axes the exporter
  // pinned with "scratch export --theme/--mode": those are a property of the
  // published page, so the baked value beats localStorage. Note all file:// pages
  // share one origin, so without pinning ANY export the reader has themed repaints
  // every other export they open. Seed only — setColorTheme/setThemeMode still work.
  if (!HAS_HOST) {
    const PINNED = (document.documentElement.getAttribute('data-theme-pinned') || '').split(' ');
    try {
      const m = localStorage.getItem('scratch.themeMode') || localStorage.getItem('scratch.theme');
      const c = localStorage.getItem('scratch.colorTheme');
      let st = null;
      try { st = clampStarred(JSON.parse(localStorage.getItem('scratch.starredThemes') || 'null')); } catch (_) {}
      const g = localStorage.getItem('scratch.gridStyle');
      const w = localStorage.getItem('scratch.wideMode');
      const fp = localStorage.getItem('scratch.fontPreset');
      const rf = localStorage.getItem('scratch.readingFont');
      const rs = localStorage.getItem('scratch.readingSize');
      const ms = Number(localStorage.getItem('scratch.measure'));
      const z = parseFloat(localStorage.getItem('scratch.zoom'));
      const sc = localStorage.getItem('scratch.sidebarCollapsed');
      const tc = localStorage.getItem('scratch.topbarCollapsed');
      const tv = localStorage.getItem('scratch.tocVisible');
      if (sc === '1' || sc === '0') s.sidebarCollapsed = sc === '1';
      const ss = localStorage.getItem('scratch.sidebarSide');
      if (SIDEBAR_SIDES.includes(ss)) s.sidebarSide = ss;
      if (tc === '1' || tc === '0') s.topbarCollapsed = tc === '1';
      if (tv === '1' || tv === '0') s.tocVisible = tv === '1';
      if (PINNED.indexOf('themeMode') < 0 && (m === 'dark' || m === 'light' || m === 'system')) s.themeMode = m;
      if (PINNED.indexOf('colorTheme') < 0 && c) s.colorTheme = c;
      if (st) s.starredThemes = st;
      if (g === 'off' || g === 'dots' || g === 'lines') s.gridStyle = g;
      if (w === 'true' || w === 'false') s.wideMode = w === 'true';
      if (FONT_PRESETS.includes(fp)) s.fontPreset = fp;
      if (READING_FONTS.includes(rf)) s.readingFont = rf;
      if (READING_SIZES.includes(rs)) s.readingSize = rs;
      if (validMeasure(ms)) s.measure = ms;
      if (z >= 0.5 && z <= 2) s.zoom = z;
    } catch (_) {}
  }
  if (SOLO) s.topbarCollapsed = true;
  return s;
})();
// A theme from the framing page (cck's scratchpad pane): this page only, never saved, and the theme
// controls hide while it is set. The palette roles are the hub's color theme roles.
const HOST_VARS = { ember: '--ember', emberGlow: '--ember-glow', emberDim: '--ember-dim', field: '--field', surface: '--surface', elevated: '--elevated', hover: '--hover', border: '--border', ink1: '--ink-1', ink2: '--ink-2', ink3: '--ink-3', inkMuted: '--ink-muted' };
const HOST_COLOR = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(rgba?|hsla?|oklch)\([0-9a-z.,%+\/\s-]*\))$/i;
const HOSTED = window.parent !== window;
let hostTheme = null;
function hostThemeFrom(d) {
  if (!d || (d.mode !== 'dark' && d.mode !== 'light')) return null;
  const p = d.palette;
  const palette = p && typeof p === 'object' && Object.keys(HOST_VARS).every((k) => typeof p[k] === 'string' && HOST_COLOR.test(p[k])) ? p : null;
  return { mode: d.mode, colorTheme: THEME_IDS.includes(d.colorTheme) ? d.colorTheme : null, palette };
}
function setHostTheme(t) {
  if (!t) return;
  hostTheme = t;
  document.documentElement.setAttribute('data-host-theme', '');
}
if (HOSTED) {
  // Deferred: the host's focus call still runs when the event fires, and its end takes the focus back.
  addEventListener('focus', () => setTimeout(claimPreviewFocus));
  try {
    const q = new URLSearchParams(location.search);
    setHostTheme(hostThemeFrom({ mode: q.get('hostMode'), colorTheme: q.get('hostTheme') }));
  } catch (_) {}
  addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || e.data.__scratchHostTheme !== 1) return;
    const t = hostThemeFrom(e.data);
    if (!t) return;
    setHostTheme(t);
    applyTheme();
  });
}
// Push a payload to whichever host is listening: WebView2 postMessage (wrapped
// under the given message key) or a POST to the browser server. Returns false
// when no host is listening (any export — the file itself is the store) so
// callers can fall back.
function postToHost(key, path, payload, onFail) {
  if (!HAS_HOST) return false;
  const wv = window.chrome && window.chrome.webview;
  if (wv) {
    try { const m = {}; m[key] = payload; wv.postMessage(m); } catch (_) {}
    return true;
  }
  if (/^https?:$/.test(location.protocol)) {
    try {
      fetch(hostUrl(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        .then(r => { if (!r.ok && onFail) onFail(); })
        .catch(() => { if (onFail) onFail(); });
    } catch (_) {}
    return true;
  }
  return false;
}
function persistSettings() {
  const payload = { themeMode: SETTINGS.themeMode, colorTheme: SETTINGS.colorTheme, starredThemes: SETTINGS.starredThemes, gridStyle: SETTINGS.gridStyle, wideMode: SETTINGS.wideMode, fontPreset: SETTINGS.fontPreset, readingFont: SETTINGS.readingFont, readingSize: SETTINGS.readingSize, measure: SETTINGS.measure, sidebarCollapsed: SETTINGS.sidebarCollapsed, sidebarSide: SETTINGS.sidebarSide, topbarCollapsed: SETTINGS.topbarCollapsed, tocVisible: SETTINGS.tocVisible, zoom: SETTINGS.zoom, autoReload: SETTINGS.autoReload };
  if (postToHost('__scratch_settings', '/settings', payload)) return;
  try {
    localStorage.setItem('scratch.themeMode', SETTINGS.themeMode);
    localStorage.setItem('scratch.colorTheme', SETTINGS.colorTheme);
    localStorage.setItem('scratch.starredThemes', JSON.stringify(SETTINGS.starredThemes));
    localStorage.setItem('scratch.gridStyle', SETTINGS.gridStyle);
    localStorage.setItem('scratch.wideMode', String(SETTINGS.wideMode));
    localStorage.setItem('scratch.fontPreset', SETTINGS.fontPreset);
    localStorage.setItem('scratch.readingFont', SETTINGS.readingFont);
    localStorage.setItem('scratch.readingSize', SETTINGS.readingSize);
    localStorage.setItem('scratch.measure', String(SETTINGS.measure));
    localStorage.setItem('scratch.zoom', String(SETTINGS.zoom));
    localStorage.setItem('scratch.sidebarSide', SETTINGS.sidebarSide);
    // '1'/'0' (not String(bool)): keeps reading values that older exports wrote
    // when these keys were localStorage-only.
    localStorage.setItem('scratch.sidebarCollapsed', SETTINGS.sidebarCollapsed ? '1' : '0');
    localStorage.setItem('scratch.topbarCollapsed', SETTINGS.topbarCollapsed ? '1' : '0');
    localStorage.setItem('scratch.tocVisible', SETTINGS.tocVisible ? '1' : '0');
  } catch (_) {}
}
function resolvedMode() {
  if (hostTheme) return hostTheme.mode;
  if (SETTINGS.themeMode === 'dark' || SETTINGS.themeMode === 'light') return SETTINGS.themeMode;
  const dark = !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
  return dark ? 'dark' : 'light';
}
function syncThemeIcon() {
  const dark = document.documentElement.dataset.theme !== 'light';
  const d = document.querySelector('#themeToggle .i-dark'), l = document.querySelector('#themeToggle .i-light');
  if (d) d.style.display = dark ? '' : 'none';
  if (l) l.style.display = dark ? 'none' : '';
  // Enable exactly one hljs theme stylesheet to match the active mode.
  const hd = document.getElementById('hljs-dark'), hl = document.getElementById('hljs-light');
  if (hd) hd.disabled = !dark;
  if (hl) hl.disabled = dark;
}
// Theme cards (settings strip + gallery), rendered from THEMES. Each card
// carries dot previews for BOTH modes; CSS shows only the resolved mode's set
// (.sw-dark / .sw-light). The star is a span (a button can't nest in the card
// button) that toggles a favorite WITHOUT applying the theme.
function swatchesHtml(dots, cls) {
  return '<span class="swatches ' + cls + '">' + dots.map((c) => '<span class="swatch" style="background:' + c + '"></span>').join('') + '</span>';
}
function themeCardHtml(t, withStar) {
  return '<button class="theme-card" data-theme-id="' + esc(t.id) + '">' +
    swatchesHtml(t.dark, 'sw-dark') + swatchesHtml(t.light, 'sw-light') +
    '<span class="fttl">' + esc(t.label) + '</span>' +
    (withStar ? '<span class="theme-star" role="button" tabindex="0" data-star="' + esc(t.id) + '" aria-label="Star theme"></span>' : '') +
    '</button>';
}
// Settings shows the starred cards (max 3) plus the active theme when it isn't
// starred — the current choice must always be visible/clickable there.
function renderStarredGrid() {
  const g = document.getElementById('starredGrid');
  if (!g) return;
  const ids = SETTINGS.starredThemes.slice();
  if (ids.indexOf(SETTINGS.colorTheme) < 0) ids.push(SETTINGS.colorTheme);
  g.innerHTML = ids.map((id) => THEMES.find((t) => t.id === id)).filter(Boolean).map((t) => themeCardHtml(t, false)).join('');
  syncThemeCards();
}
function renderGalleryGrid() {
  const g = document.getElementById('galleryGrid');
  if (!g) return;
  g.innerHTML = THEMES.map((t) => themeCardHtml(t, true)).join('');
  syncThemeCards();
}
function syncThemeCards() {
  document.querySelectorAll('.theme-card').forEach((b) => b.classList.toggle('on', b.dataset.themeId === SETTINGS.colorTheme));
  document.querySelectorAll('.theme-star').forEach((s) => {
    const on = SETTINGS.starredThemes.indexOf(s.dataset.star) >= 0;
    s.classList.toggle('on', on);
    s.textContent = on ? '★' : '☆';
  });
}
function toggleStar(id) {
  const st = SETTINGS.starredThemes;
  const i = st.indexOf(id);
  if (i >= 0) st.splice(i, 1);
  else { st.push(id); if (st.length > 3) st.shift(); } // FIFO: the oldest star drops
  renderStarredGrid();
  persistSettings();
}
let themeKey = null;
function applyTheme() {
  const r = document.documentElement;
  r.dataset.theme = resolvedMode();
  r.dataset.colorTheme = (hostTheme && hostTheme.colorTheme) || SETTINGS.colorTheme;
  const palette = hostTheme && hostTheme.palette;
  for (const k in HOST_VARS) {
    if (palette) r.style.setProperty(HOST_VARS[k], palette[k]);
    else r.style.removeProperty(HOST_VARS[k]);
  }
  r.dataset.grid = SETTINGS.gridStyle;
  r.toggleAttribute('data-wide', !!SETTINGS.wideMode);
  if (SETTINGS.sidebarSide === 'right') r.dataset.sidebar = 'right'; else delete r.dataset.sidebar;
  if (SETTINGS.fontPreset === 'bundled') r.dataset.fonts = 'bundled'; else delete r.dataset.fonts;
  r.dataset.read = SETTINGS.readingFont;
  r.dataset.readSize = SETTINGS.readingSize;
  applyMeasure();
  syncThemeIcon();
  // Reflect the active choice in the settings modal.
  document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === SETTINGS.themeMode));
  syncThemeCards();
  document.querySelectorAll('#gridSeg button').forEach((b) => b.classList.toggle('on', b.dataset.grid === SETTINGS.gridStyle));
  document.querySelectorAll('#widthSeg button').forEach((b) => b.classList.toggle('on', b.dataset.wide === (SETTINGS.wideMode ? 'on' : 'off')));
  document.querySelectorAll('#sideSeg button').forEach((b) => b.classList.toggle('on', b.dataset.side === SETTINGS.sidebarSide));
  document.querySelectorAll('#fontsSeg button').forEach((b) => b.classList.toggle('on', b.dataset.fonts === SETTINGS.fontPreset));  document.querySelectorAll('#readSeg button').forEach((b) => b.classList.toggle('on', b.dataset.read === SETTINGS.readingFont));
  document.querySelectorAll('#readSizeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.size === SETTINGS.readingSize));
  document.querySelectorAll('#autoReloadSeg button').forEach((b) => b.classList.toggle('on', b.dataset.auto === (SETTINGS.autoReload ? 'on' : 'off')));
  document.querySelectorAll('#tocSeg button').forEach((b) => b.classList.toggle('on', b.dataset.toc === (SETTINGS.tocVisible ? 'on' : 'off')));
  updateToc();
  // Mode and color theme flips swap the mermaid palette and the html-embed
  // color scheme, and the font preset swaps the mermaid font → re-render the open file.
  const key = r.dataset.theme + '|' + r.dataset.colorTheme + '|' + SETTINGS.fontPreset + '|' + (palette ? JSON.stringify(palette) : '');
  if (themeKey !== null && key !== themeKey && currentRef) renderPreview(currentRef.pad, currentRef.f);
  themeKey = key;
}
function setThemeMode(m) {
  SETTINGS.themeMode = m;
  applyTheme();
  persistSettings();
}
function setColorTheme(id) {
  SETTINGS.colorTheme = id;
  // The active-but-unstarred card rides the starred strip — re-render it so the
  // new choice appears there (and the old one drops out).
  renderStarredGrid();
  applyTheme();
  persistSettings();
}
function setSetting(key, value) {
  SETTINGS[key] = value;
  applyTheme();
  persistSettings();
}
// The watcher is launch-scoped (created by the host at launch), so flipping this
// persists the choice for the next launch rather than starting/stopping the live
// watcher — the tooltip on the settings label says so.
function setAutoReload(on) {
  SETTINGS.autoReload = on;
  applyTheme(); // re-syncs the segment
  persistSettings();
}
function setTocVisible(on) {
  SETTINGS.tocVisible = on;
  applyTheme(); // re-syncs the segment + calls updateToc()
  persistSettings();
  // Turning it on but nothing appears (see tocShouldShow) reads as broken — say
  // why. Lives here so both entry points ('o' key + settings segment) get it;
  // the on && guard keeps it off the init/toggle-off paths.
  if (on && document.getElementById('toc').style.display === 'none') {
    const isRenderedMd = currentRef && currentRef.f.kind === 'markdown' && !rawMode;
    showToast(isRenderedMd ? 'No headings to outline on this page' : 'Outline is only for rendered markdown', 'info');
  }
}
// The table of contents is an opaque on-demand panel: off by default, shown only
// when the user asks for it ('o' / settings) AND the file has ≥2 headings. Being
// opaque, it can float over the gutter without a transparency/legibility worry,
// so no width gating is needed.
let tocObserver = null;
function tocShouldShow() {
  return SETTINGS.tocVisible &&
    document.querySelectorAll('#preview .md :is(h1,h2,h3,h4,h5,h6)').length >= 2;
}
// Docked, the preview's right padding reserves the rail, so the fit is judged
// with the dock off. The card is the measure wide on every page, so the text never
// gets narrower than the set width. Html and image cards fill the pane and only
// need TOC_FILL_MIN. The rail stays docked on pages with no headings (a
// placeholder), so switching files does not shift the card. TOC_RAIL is the
// reserved gutter: the narrowest rail plus the toc's 24px right offset and a gap.
const TOC_RAIL_MIN = 220, TOC_RAIL_MAX = 420, TOC_GAP = 32, TOC_FILL_MIN = 600;
const TOC_RAIL = TOC_RAIL_MIN + 24 + 16;
document.documentElement.style.setProperty('--toc-rail', TOC_RAIL + 'px');
function tocDockCard() {
  const root = document.documentElement, preview = document.getElementById('preview');
  const card = SETTINGS.tocVisible && !root.hasAttribute('data-wide') && !root.hasAttribute('data-narrow') && preview.querySelector('.pbody');
  if (!card) return null;
  const need = card.classList.contains('fill') ? TOC_FILL_MIN : card.offsetWidth;
  return need <= preview.clientWidth - parseFloat(getComputedStyle(preview).paddingLeft) - TOC_RAIL ? card : null;
}
function updateToc() {
  const toc = document.getElementById('toc');
  if (!toc) return;
  const root = document.documentElement;
  root.removeAttribute('data-toc-dock');
  const card = tocDockCard();
  if (card) root.setAttribute('data-toc-dock', '');
  toc.style.display = card || tocShouldShow() ? 'block' : 'none';
  toc.style.width = '';
  if (card) {
    // The rail grows into the free space right of the card.
    const free = toc.getBoundingClientRect().right - card.getBoundingClientRect().right - TOC_GAP;
    toc.style.width = Math.max(TOC_RAIL_MIN, Math.min(TOC_RAIL_MAX, free)) + 'px';
  }
}
// Build the TOC from the rendered markdown's full heading hierarchy (H1–H6).
// Runs after each preview render (file switch, raw↔rendered, reload) — it
// (re)assigns heading ids, wires smooth-scroll links indented by level, and a
// scroll-spy observer that lights the active section.
// A task heading carries a checkbox span; its ✓ must not leak into the slug or
// the outline label.
function headText(h) {
  const chk = h.querySelector('.chk');
  if (!chk) return h.textContent;
  return Array.prototype.filter.call(h.childNodes, (n) => n !== chk).map((n) => n.textContent).join('');
}
function buildToc() {
  const toc = document.getElementById('toc');
  if (!toc) return;
  if (tocObserver) { tocObserver.disconnect(); tocObserver = null; }
  const md = document.querySelector('#preview .md');
  const heads = md ? Array.from(md.querySelectorAll('h1, h2, h3, h4, h5, h6')) : [];
  const slug = headingSlugger();
  // Assign GFM heading ids before the <2-heading early return, so in-page anchor
  // links ([x](#heading)) resolve even on docs with too few headings for a TOC.
  const labels = heads.map(headText);
  heads.forEach((h, hi) => { if (!h.id) h.id = slug(labels[hi]); });
  const head = '<div class="toc-head">On this page</div><nav class="toc-nav">';
  if (heads.length < 2) { toc.innerHTML = head + '<span class="toc-empty">No headings</span></nav>'; updateToc(); return; }
  let html = head;
  const links = {};
  heads.forEach((h, hi) => {
    const id = h.id, label = labels[hi];
    html += '<a class="toc-link toc-' + h.tagName.toLowerCase() + '" href="#' + id +
      '" data-tid="' + id + '" title="' + esc(label) + '">' + esc(label) + '</a>';
  });
  toc.innerHTML = html + '</nav>';
  // Move the .active class between two links rather than rescanning every entry
  // on each scroll-spy batch (fires repeatedly while scrolling).
  let activeLink = null;
  const setActive = (id) => {
    const next = links[id] || null;
    if (next === activeLink) return;
    if (activeLink) activeLink.classList.remove('active');
    if (next) next.classList.add('active');
    activeLink = next;
  };
  toc.querySelectorAll('.toc-link').forEach((a) => {
    links[a.dataset.tid] = a;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const t = document.getElementById(a.dataset.tid);
      if (t) pinAnchor(t);
      // Light the clicked entry right away; the spy keeps it correct as you scroll.
      setActive(a.dataset.tid);
    });
  });
  // Scroll-spy: a heading counts as "current" while it's in the top 30% band (the
  // bottom rootMargin clips the rest). Several can sit in the band at once, and
  // IntersectionObserver delivers entries in no positional order — so we track the
  // visible set and always light the *topmost* (document-order) one, rather than
  // letting whichever entry fired last win (which lit the next heading instead).
  if (typeof IntersectionObserver === 'function') {
    const visible = new Set();
    tocObserver = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) visible.add(en.target.id);
        else visible.delete(en.target.id);
      });
      const top = heads.find((h) => visible.has(h.id));
      if (top) setActive(top.id);
    }, { root: document.getElementById('preview'), rootMargin: '0px 0px -70% 0px', threshold: 0 });
    heads.forEach((h) => tocObserver.observe(h));
  }
  updateToc();
}
// border-box: the dock's own padding change must not re-trigger it.
new ResizeObserver(updateToc).observe(document.getElementById('preview'), { box: 'border-box' });
renderGalleryGrid();
renderStarredGrid();
applyTheme();
if (window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => {
    if (SETTINGS.themeMode !== 'system') return;
    applyTheme();
  });
}
// Follow scratch.themeMode writes from OTHER same-origin documents (another
// viewer tab, or a page embedding an export — the docs demo syncs its own
// light/dark toggle this way). storage events never fire in the writing
// document, so no echo loop; a pinned export keeps ignoring outside modes.
window.addEventListener('storage', (e) => {
  if (e.key !== 'scratch.themeMode' || e.newValue === SETTINGS.themeMode) return;
  if ((document.documentElement.getAttribute('data-theme-pinned') || '').indexOf('themeMode') >= 0) return;
  if (e.newValue === 'dark' || e.newValue === 'light' || e.newValue === 'system') setThemeMode(e.newValue);
});
// Quick toggle (topbar button / 't'): flips to an explicit light/dark mode.
function toggleTheme() { if (!hostTheme) setThemeMode(resolvedMode() === 'dark' ? 'light' : 'dark'); }
document.getElementById('themeToggle').addEventListener('click', toggleTheme);

// Settings modal.
const settingsModal = document.getElementById('settingsModal');
const showSettings = (v) => { settingsModal.style.display = v ? 'flex' : 'none'; };
document.getElementById('settingsBtn').addEventListener('click', () => showSettings(true));
document.getElementById('settingsClose').addEventListener('click', () => showSettings(false));
settingsModal.addEventListener('click', (e) => { if (e.target === settingsModal) showSettings(false); });
document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => setThemeMode(b.dataset.mode)));
document.querySelectorAll('#gridSeg button').forEach((b) => b.addEventListener('click', () => setSetting('gridStyle', b.dataset.grid)));
document.querySelectorAll('#widthSeg button').forEach((b) => b.addEventListener('click', () => setSetting('wideMode', b.dataset.wide === 'on')));
document.querySelectorAll('#sideSeg button').forEach((b) => b.addEventListener('click', () => setSetting('sidebarSide', b.dataset.side)));
document.querySelectorAll('#fontsSeg button').forEach((b) => b.addEventListener('click', () => setSetting('fontPreset', b.dataset.fonts)));
document.querySelectorAll('#readSeg button').forEach((b) => b.addEventListener('click', () => setSetting('readingFont', b.dataset.read)));
document.querySelectorAll('#readSizeSeg button').forEach((b) => b.addEventListener('click', () => setSetting('readingSize', b.dataset.size)));
document.querySelectorAll('#autoReloadSeg button').forEach((b) => b.addEventListener('click', () => setAutoReload(b.dataset.auto === 'on')));
document.querySelectorAll('#tocSeg button').forEach((b) => b.addEventListener('click', () => setTocVisible(b.dataset.toc === 'on')));

// Theme grids use delegation — the starred strip re-renders its cards, so
// per-card listeners would go stale. Star click toggles a favorite only; it
// must not bubble into the card (which would also apply the theme).
function bindThemeGrid(el) {
  el.addEventListener('click', (e) => {
    const star = e.target.closest && e.target.closest('.theme-star');
    if (star) { e.stopPropagation(); toggleStar(star.dataset.star); return; }
    const card = e.target.closest && e.target.closest('.theme-card');
    if (card) setColorTheme(card.dataset.themeId);
  });
}
bindThemeGrid(document.getElementById('starredGrid'));
bindThemeGrid(document.getElementById('galleryGrid'));

// Theme gallery modal: opened from settings (which stays open underneath).
const galleryModal = document.getElementById('galleryModal');
const showGallery = (v) => { galleryModal.style.display = v ? 'flex' : 'none'; };
document.getElementById('browseThemes').addEventListener('click', () => showGallery(true));
document.getElementById('galleryClose').addEventListener('click', () => showGallery(false));
galleryModal.addEventListener('click', (e) => { if (e.target === galleryModal) showGallery(false); });

// Zoom. Owned by the page (CSS zoom on the root) because neither host remembers
// zoom across launches: glimpse never exposes WebView2's ZoomFactor, and the
// browser server binds a random port so the per-origin zoom memory never matches.
// Persisted as ui.zoom through the same settings channel.
function applyZoom() {
  // Full-window mode runs UNZOOMED: CSS zoom on :root reflows the fixed full-window
  // box against a viewport that no longer matches the window, so the frame landed
  // offset with page content showing around it. Deriving it from the focus attribute
  // here keeps one writer of style.zoom — a settings sync mid-focus can't resurrect it.
  // The Excalidraw editor overlay runs unzoomed too: the canvas does its own
  // zooming, and CSS zoom on :root breaks its pointer-to-canvas math.
  document.documentElement.style.zoom =
    document.documentElement.hasAttribute('data-focus') || document.getElementById('excaOverlay')
      ? '' : SETTINGS.zoom;
  updateNarrow();
  const r = document.getElementById('zoomReset');
  if (r) r.textContent = Math.round(SETTINGS.zoom * 100) + '%';
}
function setZoom(z) {
  const next = Math.min(2, Math.max(0.5, Math.round(z * 10) / 10));
  if (next === SETTINGS.zoom) return;
  SETTINGS.zoom = next;
  applyZoom();
  persistSettings();
  showToast('Zoom ' + Math.round(next * 100) + '%', 'info');
}
applyZoom();
document.getElementById('zoomIn').addEventListener('click', () => setZoom(SETTINGS.zoom + 0.1));
document.getElementById('zoomOut').addEventListener('click', () => setZoom(SETTINGS.zoom - 0.1));
document.getElementById('zoomReset').addEventListener('click', () => setZoom(1));
// Ctrl+wheel: replace the host's transient zoom with ours (non-passive so
// preventDefault stops Chromium's own page zoom from stacking on top).
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  // Same reasoning as the Ctrl+= keys: while an embed owns the viewport the reader zoom
  // is suppressed, so this gesture must move the embed instead of drifting a zoom you
  // only see when you leave. (The gesture over the frame itself arrives via the relay
  // in FRAME_ZOOM; this path is the sliver of chrome left around it.)
  if (focusedFrame) { wheelScale(focusedFrame, e.deltaY > 0); return; }
  setZoom(SETTINGS.zoom + (e.deltaY < 0 ? 0.1 : -0.1));
}, { passive: false });

// Re-sync settings from the host after a native reload. A WebView2 reload
// (Ctrl+R/F5) re-renders the HTML string presented at launch, so the #settings
// island — and thus SETTINGS above — reflects config as of launch, not changes
// saved since. We ask the host for the authoritative config (it replies via
// __scratchSettings) and re-apply whatever drifted. No-op on first launch (island
// already matches disk) and outside the webview (the browser re-fetches a freshly
// rebuilt page; the file:// export has no host to ask).
window.__scratchSettings = function (cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  let drift = false;
  if ((cfg.themeMode === 'dark' || cfg.themeMode === 'light' || cfg.themeMode === 'system') && cfg.themeMode !== SETTINGS.themeMode) { SETTINGS.themeMode = cfg.themeMode; drift = true; }
  if (cfg.colorTheme && cfg.colorTheme !== SETTINGS.colorTheme) { SETTINGS.colorTheme = cfg.colorTheme; drift = true; }
  const starred = clampStarred(cfg.starredThemes);
  if (starred && JSON.stringify(starred) !== JSON.stringify(SETTINGS.starredThemes)) { SETTINGS.starredThemes = starred; drift = true; }
  if ((cfg.gridStyle === 'off' || cfg.gridStyle === 'dots' || cfg.gridStyle === 'lines') && cfg.gridStyle !== SETTINGS.gridStyle) { SETTINGS.gridStyle = cfg.gridStyle; drift = true; }
  if (typeof cfg.wideMode === 'boolean' && cfg.wideMode !== SETTINGS.wideMode) { SETTINGS.wideMode = cfg.wideMode; drift = true; }
  if (FONT_PRESETS.includes(cfg.fontPreset) && cfg.fontPreset !== SETTINGS.fontPreset) { SETTINGS.fontPreset = cfg.fontPreset; drift = true; }
  if (READING_FONTS.includes(cfg.readingFont) && cfg.readingFont !== SETTINGS.readingFont) { SETTINGS.readingFont = cfg.readingFont; drift = true; }
  if (READING_SIZES.includes(cfg.readingSize) && cfg.readingSize !== SETTINGS.readingSize) { SETTINGS.readingSize = cfg.readingSize; drift = true; }
  if (validMeasure(cfg.measure) && cfg.measure !== SETTINGS.measure) { SETTINGS.measure = cfg.measure; drift = true; }
  if (typeof cfg.autoReload === 'boolean' && cfg.autoReload !== SETTINGS.autoReload) { SETTINGS.autoReload = cfg.autoReload; drift = true; }
  if (typeof cfg.sidebarCollapsed === 'boolean' && cfg.sidebarCollapsed !== SETTINGS.sidebarCollapsed) { SETTINGS.sidebarCollapsed = cfg.sidebarCollapsed; drift = true; }
  if (SIDEBAR_SIDES.includes(cfg.sidebarSide) && cfg.sidebarSide !== SETTINGS.sidebarSide) { SETTINGS.sidebarSide = cfg.sidebarSide; drift = true; }
  if (typeof cfg.topbarCollapsed === 'boolean' && cfg.topbarCollapsed !== SETTINGS.topbarCollapsed) { SETTINGS.topbarCollapsed = cfg.topbarCollapsed; drift = true; }
  if (typeof cfg.tocVisible === 'boolean' && cfg.tocVisible !== SETTINGS.tocVisible) { SETTINGS.tocVisible = cfg.tocVisible; drift = true; }
  if (typeof cfg.zoom === 'number' && cfg.zoom >= 0.5 && cfg.zoom <= 2 && cfg.zoom !== SETTINGS.zoom) { SETTINGS.zoom = cfg.zoom; drift = true; }
  if (!drift) return;
  renderStarredGrid();
  applyTheme();
  applyZoom();
  setBar(sidebarEl, SETTINGS.sidebarCollapsed, false);
  setBar(topbarEl, SETTINGS.topbarCollapsed, false);
};
(function () {
  const wv = window.chrome && window.chrome.webview;
  if (!wv) return;
  // A native hard refresh (Ctrl+R/F5) re-renders the launch-time HTML string, so
  // the embedded #settings island AND #data island are frozen at launch — stale
  // after any settings change OR file/comment edit saved since. Ask the host for
  // both authoritative copies; it replies via __scratchSettings / __scratchReload.
  // No-op on first launch (the islands already match disk).
  const post = (msg) => { try { wv.postMessage(msg); } catch (_) {} };
  post({ __scratch_get_settings: true });
  post({ __scratch_get_data: true });
})();

// Shortcuts help modal.
const helpModal = document.getElementById('helpModal');
const showHelp = (v) => { helpModal.style.display = v ? 'flex' : 'none'; };
const moreMenu = document.getElementById('moreMenu');
function showMoreMenu(open) {
  moreMenu.hidden = !open;
  document.getElementById('moreBtn').setAttribute('aria-expanded', String(open));
}
document.getElementById('moreBtn').addEventListener('click', () => showMoreMenu(moreMenu.hidden));
document.addEventListener('click', (e) => {
  if (!moreMenu.hidden && !(e.target.closest && e.target.closest('#moreBtn'))) showMoreMenu(false);
});
moreMenu.querySelectorAll('[data-proxy]').forEach(b => {
  const target = document.getElementById(b.dataset.proxy);
  const icon = target.querySelector('svg').cloneNode(true);
  icon.removeAttribute('style');
  b.prepend(icon);
  b.addEventListener('click', () => target.click());
});
document.getElementById('helpBtn').addEventListener('click', () => showHelp(true));
document.getElementById('helpClose').addEventListener('click', () => showHelp(false));
helpModal.addEventListener('click', (e) => { if (e.target === helpModal) showHelp(false); });

// Jump-to-file picker (Ctrl+K or Shift+P): VS Code style quick-pick over ITEMS.
const pickerModal = document.getElementById('pickerModal');
const pickerInput = document.getElementById('pickerInput');
const pickerList = document.getElementById('pickerList');
let pickerRows = [];
let pickerIdx = 0;
const pickerOpen = () => pickerModal.style.display !== 'none';
function pickerSelect(i) {
  if (!pickerRows.length) return;
  pickerList.children[pickerIdx].classList.remove('selected');
  pickerIdx = Math.min(Math.max(i, 0), pickerRows.length - 1);
  const row = pickerList.children[pickerIdx];
  row.classList.add('selected');
  scrollRowIntoView(pickerList, row);
}
function renderPicker() {
  const q = pickerInput.value.trim().toLowerCase();
  const multi = DATA.pads.length > 1;
  const hay = ({ pad, f }) => [f.title, f.path, f.group, multi && pad.name, multi && pad.name + '/' + f.path].filter(Boolean).join('\n').toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  pickerRows = q ? ITEMS.filter((it) => { const h = hay(it); return words.every(w => h.includes(w)); }) : ITEMS.slice();
  if (!pickerRows.length) { pickerList.innerHTML = '<div class="picker-empty">No matching files</div>'; return; }
  pickerList.innerHTML = pickerRows.map(({ pad, f }, i) => {
    const key = pad.dir + '::' + f.path;
    return '<button class="picker-row' + (key === current ? ' current' : '') + '" data-idx="' + i + '" title="' + esc(f.path) + '">' +
      fileIcon(f.kind) +
      '<span class="picker-name">' + esc(f.title || f.path) + '</span>' +
      // Always present: its flex:1 pushes the group / pad labels to the right edge.
      '<span class="picker-path">' + esc(f.title ? f.path : '') + '</span>' +
      (f.group ? '<span class="picker-group">' + esc(f.group) + '</span>' : '') +
      (multi ? '<span class="picker-pad">' + esc(pad.name) + '</span>' : '') +
      '</button>';
  }).join('');
  pickerIdx = 0;
  pickerSelect(0);
}
function showPicker(v) {
  const hadFocus = document.activeElement === pickerInput;
  pickerModal.style.display = v ? 'flex' : 'none';
  if (!v) { if (hadFocus) focusPreview(); return; }
  pickerInput.value = '';
  renderPicker();
  pickerInput.focus();
}
function pickerOpenRow(i) {
  const it = pickerRows[i];
  showPicker(false);
  if (it) renderPreview(it.pad, it.f);
}
pickerInput.addEventListener('input', renderPicker);
pickerInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') showPicker(false);
  else if (e.key === 'ArrowDown') pickerSelect(pickerIdx + 1);
  else if (e.key === 'ArrowUp') pickerSelect(pickerIdx - 1);
  else if (e.key === 'Enter') pickerOpenRow(pickerIdx);
  else return;
  e.preventDefault();
  e.stopPropagation();
});
pickerList.addEventListener('click', (e) => {
  const row = e.target.closest('.picker-row');
  if (row) pickerOpenRow(Number(row.dataset.idx));
});
pickerModal.addEventListener('click', (e) => { if (e.target === pickerModal) showPicker(false); });

// Diagram lightbox: the ⛶ chip or 'f' over a rendered mermaid SVG enlarges it
// (fit-to-viewport) — the same affordance an html embed uses, see expandEmbed.
// The SVG is CLONED into the stage — moving it would break the in-page layout and
// mermaid's own sizing. Mermaid stamps an inline max-width on the svg that caps it
// at its layout width; strip it so the lightbox CSS can scale it up.
const diagramModal = document.getElementById('diagramModal');
const diagramStage = document.getElementById('diagramStage');
// Pan/zoom state — ONLY in expanded mode. The cloned svg fits the stage at
// scale 1 (CSS); zoom/pan layer a CSS transform on top (origin 0 0, so the math
// below is anchor-able to the cursor). Reset on every open.
let dgSvg = null, dgScale = 1, dgTx = 0, dgTy = 0, dgDrag = null;
const DG_MIN = 0.5, DG_MAX = 16;
// Cursor-anchored zoom offsets by the stage's padding — read it from CSS so the
// value lives in one place (theme.ts) rather than being duplicated here.
const DG_PAD = parseFloat(getComputedStyle(diagramStage).paddingLeft) || 0;
function dgApply() {
  if (dgSvg) dgSvg.style.transform = 'translate(' + dgTx + 'px,' + dgTy + 'px) scale(' + dgScale + ')';
}
function dgReset() { dgScale = 1; dgTx = 0; dgTy = 0; dgApply(); }
// Zoom keeping the stage point (px, py) fixed — the wheel anchors it at the cursor,
// the keys at the stage centre; only the anchor differs.
function dgZoomAt(px, py, mult) {
  const next = Math.min(DG_MAX, Math.max(DG_MIN, dgScale * mult));
  const k = next / dgScale;
  dgTx = px - (px - dgTx) * k; dgTy = py - (py - dgTy) * k; dgScale = next;
  dgApply();
}
function dgZoom(mult) {
  const r = diagramStage.getBoundingClientRect();
  dgZoomAt(r.width / 2 - DG_PAD, r.height / 2 - DG_PAD, mult);
}
const showDiagram = (v) => {
  diagramModal.style.display = v ? 'flex' : 'none';
  if (!v) { diagramStage.innerHTML = ''; dgSvg = null; dgDrag = null; }
};
function openDiagram(el) {
  const clone = el.cloneNode(true);
  clone.style.maxWidth = '';
  clone.style.transformOrigin = '0 0';
  diagramStage.innerHTML = '';
  diagramStage.appendChild(clone);
  dgSvg = clone;
  dgReset();
  showDiagram(true);
}
document.getElementById('focusClose').addEventListener('click', exitFocus);
document.getElementById('diagramClose').addEventListener('click', () => showDiagram(false));
diagramModal.addEventListener('click', (e) => { if (e.target === diagramModal) showDiagram(false); });
// Zoom toward the cursor: keep the point under the pointer fixed as scale changes.
diagramStage.addEventListener('wheel', (e) => {
  if (!dgSvg) return;
  e.preventDefault();
  const r = diagramStage.getBoundingClientRect();
  dgZoomAt(e.clientX - r.left - DG_PAD, e.clientY - r.top - DG_PAD, e.deltaY < 0 ? 1.1 : 1 / 1.1);
}, { passive: false });
diagramStage.addEventListener('pointerdown', (e) => {
  if (!dgSvg) return;
  dgDrag = { x: e.clientX, y: e.clientY, tx: dgTx, ty: dgTy };
  diagramStage.setPointerCapture(e.pointerId);
});
diagramStage.addEventListener('pointermove', (e) => {
  if (!dgDrag) return;
  dgTx = dgDrag.tx + (e.clientX - dgDrag.x); dgTy = dgDrag.ty + (e.clientY - dgDrag.y);
  dgApply();
});
diagramStage.addEventListener('pointerup', () => { dgDrag = null; });
diagramStage.addEventListener('dblclick', dgReset);
// A native image drag would steal the pan gesture.
diagramStage.addEventListener('dragstart', (e) => e.preventDefault());

// Frameless window chrome: glimpse's Windows WebView2 host opens with no system
// title bar (frameless), so the page must offer its own close affordance. The
// host closes when the page posts {__glimpse_close:true}. Only shown when running
// inside the WebView2 host (window.chrome.webview); in the browser fallback there
// is a normal tab/title bar, so the button stays hidden.
const webview = window.chrome && window.chrome.webview;
const closeWindow = webview ? () => webview.postMessage({ __glimpse_close: true })
  : (window.glimpse && window.glimpse.close ? () => window.glimpse.close() : null);
// Unlocks the host-only shortcuts (see .sc-native) — set after PRISTINE is
// captured, so a saved copy never inherits it.
if (webview) document.documentElement.setAttribute('data-native', '');

// Manual reload (button + 'r'). Reload is on-demand, not automatic — a watcher
// that re-rendered on every disk change blinked. In the WebView2 host we ask the
// launcher to rebuild from disk and push fresh data (it replies via
// __scratchReload, which only re-renders the preview if the open file changed);
// in the browser we just reload the page (the server rebuilds per request).
function requestReload() {
  // An export has no disk to reload from — location.reload() would just re-read
  // the file and silently drop unsaved comments.
  if (EXPORT_MODE) return;
  if (webview) { try { webview.postMessage({ __scratch_reload: true }); } catch (_) {} }
  // Browser: full reload (the server rebuilds per request). Stash a flag so the
  // freshly-loaded page can surface the toast the native path shows inline.
  else { try { sessionStorage.setItem('scratch_reloaded', '1'); } catch (_) {} location.reload(); }
}
document.getElementById('reloadBtn').addEventListener('click', requestReload);
// Browser reload just happened → show the toast the pre-reload page couldn't.
try { if (sessionStorage.getItem('scratch_reloaded')) { sessionStorage.removeItem('scratch_reloaded'); showToast('Reloaded from disk', 'success'); } } catch (_) {}

// Auto hot-reload (browser transport). The server pushes an SSE event when a
// watched file changes: full → a new vendor bundle is needed, so hard-reload;
// otherwise fetch the fresh data island and patch in place (quiet — the same
// no-op/scroll-preserving path 'r' uses). The native window gets its push through
// the host (__scratchReload) instead, and an export has no server to listen to.
(function () {
  if (EXPORT_MODE || webview || !SETTINGS.autoReload) return;
  if (!/^https?:$/.test(location.protocol) || typeof EventSource === 'undefined') return;
  try {
    const es = new EventSource(hostUrl('/events'));
    es.onmessage = function (e) {
      let full = false;
      try { full = !!JSON.parse(e.data).full; } catch (_) {}
      if (full) { try { sessionStorage.setItem('scratch_reloaded', '1'); } catch (_) {} location.reload(); return; }
      fetch(hostUrl('/data')).then((r) => r.json()).then((payload) => { window.__scratchReload(payload, true); }).catch(() => {});
    };
  } catch (_) {}
})();
(function () {
  const btn = document.getElementById('closeBtn');
  if (closeWindow && btn) { btn.style.display = ''; btn.addEventListener('click', closeWindow); }
})();

// GitHub link: in the WebView2 host a target=_blank popup has no handler, so
// hand the URL to the system browser via the host (browser fallback keeps the
// normal anchor behavior).
document.getElementById('repoLink').addEventListener('click', (e) => {
  if (!webview) return;
  e.preventDefault();
  webview.postMessage({ __glimpse_open: e.currentTarget.href });
});

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Drag-to-resize for any handle matching selector under root (delegated, so it
// works for handles re-created by a render). start returns false to cancel.
// Body cursor and user-select hold through the drag; double-click calls reset.
// preventDefault stops the browser's double-click default (text selection /
// smart-zoom) from firing on the handle.
function dragHandle(root, selector, cursor, h) {
  let el = null;
  const hit = (e) => e.target.closest && e.target.closest(selector);
  root.addEventListener('mousedown', (e) => {
    const t = hit(e);
    if (!t) return;
    e.preventDefault();
    if (h.start && h.start(e, t) === false) return;
    el = t;
    el.classList.add('dragging');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = cursor;
  });
  document.addEventListener('mousemove', (e) => { if (el) h.move(e); });
  document.addEventListener('mouseup', () => {
    if (!el) return;
    el.classList.remove('dragging');
    el = null;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    if (h.end) h.end();
  });
  root.addEventListener('dblclick', (e) => { if (hit(e)) { e.preventDefault(); h.reset(); } });
}

// Resizable sidebar: drag the handle to set the tree width, persisted across
// sessions. Width is clamped so neither pane can be dragged away entirely.
(function () {
  const TREE_MIN = 200, TREE_MAX = 640;
  const tree = document.getElementById('sidebar');
  const setW = (px) => document.documentElement.style.setProperty('--tree-w', clamp(px, TREE_MIN, TREE_MAX) + 'px');
  try { const saved = parseInt(localStorage.getItem('scratch.treeW'), 10); if (saved) setW(saved); } catch (_) {}
  dragHandle(document.body, '#resizer', 'col-resize', {
    start: () => { tree.classList.add('resizing'); },
    move: (e) => { const r = tree.getBoundingClientRect(); setW(SETTINGS.sidebarSide === 'right' ? r.right - e.clientX : e.clientX - r.left); },
    end: () => {
      tree.classList.remove('resizing');
      try { localStorage.setItem('scratch.treeW', String(tree.getBoundingClientRect().width | 0)); } catch (_) {}
    },
    reset: () => {
      document.documentElement.style.removeProperty('--tree-w');
      try { localStorage.removeItem('scratch.treeW'); } catch (_) {}
      showToast('Sidebar width reset', 'info');
    },
  });
})();

function applyMeasure() {
  document.documentElement.style.setProperty('--measure-ch', String(SETTINGS.measure));
}
// Card-edge grip sets the normal-mode measure. The card is centered, so its edge
// moves half as far as the width changes: dx counts twice.
(function () {
  let drag = null;
  const contentWidth = (el) => {
    const cs = getComputedStyle(el);
    return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  };
  dragHandle(document.getElementById('preview'), '.mgrip', 'ew-resize', {
    start: (e, grip) => {
      const card = grip.parentElement;
      // --measure is registered, so its computed value is px in the spacer's own font.
      // The rect/offset ratio converts that to screen px under CSS zoom.
      const chCss = parseFloat(getComputedStyle(card.querySelector('.mspan')).getPropertyValue('--measure')) / SETTINGS.measure;
      const chPx = chCss * (card.getBoundingClientRect().width / card.offsetWidth || 1);
      if (!(chPx > 0)) return false;
      // Past the width that fills the pane the card stops growing. The drag starts
      // from the width actually shown and caps there, so dragging back responds at once.
      const chrome = card.offsetWidth - contentWidth(card);
      const max = clamp(Math.ceil((contentWidth(card.parentElement) - chrome) / chCss), MEASURE_MIN, MEASURE_MAX);
      const m = Math.min(SETTINGS.measure, max);
      drag = { chPx, max, x: e.clientX, m, start: SETTINGS.measure };
    },
    move: (e) => {
      drag.m += 2 * (e.clientX - drag.x) / drag.chPx;
      drag.m = clamp(drag.m, MEASURE_MIN, drag.max);
      drag.x = e.clientX;
      const v = Math.round(drag.m);
      if (v === SETTINGS.measure) return;
      SETTINGS.measure = v;
      applyMeasure();
    },
    end: () => { if (SETTINGS.measure !== drag.start) persistSettings(); drag = null; updateToc(); },
    reset: () => {
      SETTINGS.measure = MEASURE_DEFAULT;
      applyMeasure();
      updateToc();
      persistSettings();
      showToast('Width reset', 'info');
    },
  });
})();

// Collapsible sidebar (in-pane panel button / '[') and top bar (']'), persisted
// through SETTINGS like every other viewer preference. renderHtml bakes the
// collapsed class into the boot markup, so setBar below is a no-op at boot with
// a host; it only has work to do on an export, where the reader's localStorage
// seed can disagree with the baked-in state.
const sidebarEl = document.getElementById('sidebar');
const topbarEl = document.getElementById('topbar');
function setBar(el, collapsed, animate) {
  if (el.classList.contains('collapsed') === collapsed) return;
  // Restore closed/open without the slide animation playing at boot.
  if (!animate) { el.style.transition = 'none'; setTimeout(() => { el.style.transition = ''; }, 0); }
  el.classList.toggle('collapsed', collapsed);
}
// Measured in layout px so zoom > 1 reaches the narrow layout sooner. The drawer
// state is per-visit and never persisted: the saved sidebarCollapsed belongs to
// the desktop layout. No module-level names here: the boot applyZoom calls
// updateNarrow before this point in the script runs.
function setDrawer(open) { document.documentElement.toggleAttribute('data-drawer', open); }
function updateNarrow() {
  const root = document.documentElement;
  const narrow = window.innerWidth / (parseFloat(root.style.zoom) || 1) <= 760;
  if (narrow === root.hasAttribute('data-narrow')) return;
  // Crossing the breakpoint must not play the drawer's slide.
  const sidebar = document.getElementById('sidebar');
  sidebar.style.transition = 'none';
  setTimeout(() => { sidebar.style.transition = ''; }, 0);
  root.toggleAttribute('data-narrow', narrow);
  if (!narrow) setDrawer(false);
  updateToc();
}
function toggleSidebar() {
  // A solo page has no tree to toggle, and persisting the flip would leak a
  // collapsed sidebar into every other export sharing this file:// origin.
  if (SOLO) return;
  const root = document.documentElement;
  if (root.hasAttribute('data-narrow')) { setDrawer(!root.hasAttribute('data-drawer')); return; }
  SETTINGS.sidebarCollapsed = !SETTINGS.sidebarCollapsed;
  setBar(sidebarEl, SETTINGS.sidebarCollapsed, true);
  persistSettings();
}
function toggleTopbar() {
  SETTINGS.topbarCollapsed = !SETTINGS.topbarCollapsed;
  setBar(topbarEl, SETTINGS.topbarCollapsed, true);
  // A solo page boots with the bar hidden; persisting would leak the reader's flip
  // into every other export on this file:// origin.
  if (!SOLO) persistSettings();
}
document.getElementById('sidebarToggle').addEventListener('click', toggleSidebar);
// The in-pane toggle collapses away with the pane; this floater (top-left of
// the body, shown by CSS only while collapsed) is the way back.
document.getElementById('sidebarOpen').addEventListener('click', toggleSidebar);
document.getElementById('drawerBtn').addEventListener('click', toggleSidebar);
document.getElementById('drawerScrim').addEventListener('click', () => setDrawer(false));
window.addEventListener('resize', updateNarrow);
setBar(sidebarEl, SETTINGS.sidebarCollapsed, false);
setBar(topbarEl, SETTINGS.topbarCollapsed, false);

// Keyboard shortcuts (see the help modal). Ignored while typing in a field.
const previewEl = document.getElementById('preview');

// Browser-tab-style switching over ITEMS (Ctrl+Tab). Wraps, unlike ↑/↓, because
// that's what a tab strip does.
function switchTab(n) {
  if (!ITEMS.length) return;
  const last = ITEMS.length - 1;
  n = n < 0 ? last : (n > last ? 0 : n);
  if (n === curIdx) return; // one file: wrapping lands back where we already are
  renderPreview(ITEMS[n].pad, ITEMS[n].f);
}
document.addEventListener('keydown', (e) => {
  // A trusted event came from the host page, so any frame recorded by the relay
  // (which dispatches an UNtrusted synthetic event) is stale — don't let it decide
  // which embed 'f' expands.
  if (e.isTrusted) keySource = null;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    // While an embed owns the viewport the reader zoom is suppressed (see applyZoom),
    // so moving it here would change nothing on screen and then jump the page on exit.
    // Send the accelerator to the embed — that IS the page in front of you.
    if (focusedFrame && scaleKey(e.key)) { e.preventDefault(); return; }
    // Tab switching, WebView2 host ONLY. The host has no tab strip, so these keys
    // are dead there and free to take. In the browser fallback (and in exports)
    // they are the browser's real tab accelerators — Chromium reserves them and
    // wouldn't yield them anyway, so we never claim or preventDefault them.
    if (webview && e.key === 'Tab') { e.preventDefault(); switchTab(curIdx + (e.shiftKey ? -1 : 1)); return; }
    // Chromium binds Ctrl+K to address-bar search but lets a page take it.
    if ((e.key === 'k' || e.key === 'K') && !e.shiftKey && !focusedFrame) {
      e.preventDefault(); showPicker(!pickerOpen()); return;
    }
    // Take over the host's zoom accelerators so OUR (persisted) zoom is the one
    // that moves, instead of Chromium's forgotten-on-relaunch page zoom.
    if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(SETTINGS.zoom + 0.1); return; }
    if (e.key === '-') { e.preventDefault(); setZoom(SETTINGS.zoom - 0.1); return; }
    if (e.key === '0') { e.preventDefault(); setZoom(1); return; }
    // Save / export a copy — swallow the host's "save page" so ours runs instead.
    // The key is 'S' either way once Shift is down, so test the modifier, not the case.
    if (e.key === 's' || e.key === 'S') { e.preventDefault(); saveCopy(e.shiftKey); return; }
  }
  // Ctrl+Alt copies (not Ctrl+Shift+C — that's the browser's inspect-element).
  // Alt is excluded from the block above, so handle these here.
  if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'c' || e.key === 'C')) {
    // Shift widens the same copy from this page to every open pad. Note the key
    // itself is 'C' either way once Shift is down, so test the modifier, not the case.
    e.preventDefault(); e.shiftKey ? copyAllComments() : copyPageComments(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'p' || e.key === 'P')) {
    e.preventDefault(); copyManifestPath(); return;
  }
  if ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'h' || e.key === 'H')) {
    e.preventDefault(); hideCurrentFile(); return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  // Full-window mode owns the viewport, so only exit / quit / theme act here. Every
  // other shortcut would change something invisible behind the frame; ignore it so
  // you can never end up chrome-less with no way back. (Keys typed inside the frame
  // reach us via the postMessage relay in armHtmlFrames, so Esc always works.)
  // Above the full-window block: scaling the page you are looking at is the one other
  // thing that changes something VISIBLE while focused, so the binding is the same on
  // both sides of it (scaleKey itself resolves which preview it means).
  if (scaleKey(e.key)) { e.preventDefault(); return; }
  if (focusedFrame) {
    if (e.key === 'Escape' || e.key === 'f') { e.preventDefault(); exitFocus(); return; }
    if (e.key === 'q' && closeWindow) { closeWindow(); return; }
    if (e.key === 't') { toggleTheme(); return; }
    if (stepFrame(focusedFrame, e.key)) e.preventDefault();
    return;
  }
  if (e.key === 'f') { expandEmbed(); return; }
  if (e.key === 'Escape') {
    // Esc only dismisses open overlays — never closes the window ('q' does that).
    if (!moreMenu.hidden) showMoreMenu(false);
    else if (document.documentElement.hasAttribute('data-drawer')) setDrawer(false);
    else if (diagramModal.style.display !== 'none') showDiagram(false);
    else if (galleryModal.style.display !== 'none') showGallery(false);
    else if (settingsModal.style.display !== 'none') showSettings(false);
    else if (helpModal.style.display !== 'none') showHelp(false);
    else if (pickerOpen()) showPicker(false);
    else if (cmtPopEl) closeCmtPop();
    else if (SETTINGS.tocVisible) setTocVisible(false);
    // Nothing to close: the page that frames the viewer can take the focus back.
    else if (HOSTED && !e.usedByPage) window.parent.postMessage({ __scratchEsc: 1 }, '*');
    return;
  }
  if (e.key === 'P') { e.preventDefault(); showPicker(true); return; }
  if (e.key === 'q' && closeWindow) { closeWindow(); return; }
  if (e.key === '?') { showHelp(helpModal.style.display === 'none'); return; }
  if (e.key === 's') { if (!hostTheme) showSettings(settingsModal.style.display === 'none'); return; }
  if (e.key === 't') { toggleTheme(); return; }
  if (e.key === '[') { toggleSidebar(); return; }
  if (e.key === ']') { toggleTopbar(); return; }
  if (e.key === 'r') { requestReload(); return; }
  if (e.key === 'h') { toggleRevealAll(); return; }
  if (e.key === 'v' && currentRef && currentRef.f.kind === 'markdown' && currentRef.f.content != null) {
    setRaw(!rawMode); renderPreview(currentRef.pad, currentRef.f); return;
  }
  if (e.key === 'o') { setTocVisible(!SETTINGS.tocVisible); return; }
  if (e.key === 'C') { copyActivePath(); return; }
  if (e.key === 'c') { setCommentsVisible(!commentsVisible); return; }
  // vimium-style scrolling: j/k line steps, d/u half page. Instant (no smooth) —
  // smooth scrollBy queues badly under key auto-repeat. File nav stays on arrows.
  if (stepFrame(previewFrame(), e.key)) { e.preventDefault(); return; }
  if (e.key === 'j' || e.key === 'k') {
    e.preventDefault(); previewEl.scrollBy(0, e.key === 'j' ? 60 : -60); return;
  }
  if (e.key === 'd' || e.key === 'u') {
    e.preventDefault(); previewEl.scrollBy(0, (e.key === 'd' ? 1 : -1) * previewEl.clientHeight / 2); return;
  }
  if (e.key === 'g' || e.key === 'G') {
    e.preventDefault(); previewEl.scrollTo(0, e.key === 'g' ? 0 : previewEl.scrollHeight); return;
  }
  // ←/→ collapse/expand the active file's group (dedicated designation); ↑/↓ move
  // between files. Nav auto-expands a collapsed target group (see expandActiveGroup).
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault(); setActiveGroupCollapsed(e.key === 'ArrowLeft'); return;
  }
  const next = e.key === 'ArrowDown';
  const prev = e.key === 'ArrowUp';
  if ((next || prev) && ITEMS.length) {
    e.preventDefault();
    const n = curIdx + (next ? 1 : -1);
    if (n >= 0 && n < ITEMS.length) { renderPreview(ITEMS[n].pad, ITEMS[n].f); }
  }
});

// Intercept link clicks in the preview. The viewer is a single self-contained
// page (loaded via setHTML in the WebView2 host — NO server, NO real URLs), so
// letting a link navigate the webview lands on a dead URL = blank window. Instead:
//   • relative link to a pad file  → open that file in the viewer
//   • external (http/https/mailto) → hand off to the system browser
//   • anything else                → swallow (no navigation)
// Scroll an in-doc anchor to the top of the preview, CLAMPED to the container's
// scroll range. A near-bottom target — notably the footnotes block, which
// renderMarkdown appends at the very end — has less content below it than the
// viewport height, and scrollIntoView({block:'start'}) over-scrolls past the
// bottom here (WebView2/Chromium), leaving a blank gap below the doc. Computing
// the target scrollTop and clamping to [0, scrollHeight - clientHeight] keeps the
// scroll constrained to actual content. ANCHOR_GAP gives a little headroom above
// the target (mirrors the headings' scroll-margin-top).
const ANCHOR_GAP = 24;
function scrollToAnchor(el) {
  if (!el || !previewEl) return;
  const offsetTop = el.getBoundingClientRect().top - previewEl.getBoundingClientRect().top;
  const top = previewEl.scrollTop + offsetTop - ANCHOR_GAP;
  const max = Math.max(0, previewEl.scrollHeight - previewEl.clientHeight);
  // Set scrollTop directly (clamped) rather than scrollTo({behavior:'smooth'}):
  // the destination clamp is the actual fix (a near-bottom target like the
  // appended footnotes can't over-scroll past the content), and a direct set is
  // synchronous — scrollTo's smooth animation schedules an async scroll event that
  // outlives a headless page and crashes the test runner.
  previewEl.scrollTop = Math.max(0, Math.min(top, max));
}
// Re-pin an anchor jump across the next few frames. A single scrollToAnchor lands
// correctly for the CURRENT layout, but content below shifts as it settles (HTML
// embed iframes post their height back async; images decode after insertion), which
// drifts the target off the top. Re-applying for a short window keeps it pinned —
// this is why footnote/cross-file jumps felt accurate but a one-shot TOC click didn't.
// pinToken cancels an in-flight pin when a newer jump (or a re-render) supersedes it,
// so loops never fight each other or scroll a stale element.
const PIN_FRAMES = 8;
let pinToken = 0;
function cancelPin() { pinToken++; }
function pinAnchor(el) {
  if (!el) return;
  const my = ++pinToken;
  scrollToAnchor(el);
  if (typeof requestAnimationFrame !== 'function') return;
  let n = 0;
  const tick = () => {
    if (my !== pinToken) return; // superseded by a newer jump / navigation
    scrollToAnchor(el);
    if (++n < PIN_FRAMES) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
// Transient target highlight: after a citation/anchor jump, flash the landing
// element so it's obvious where you ended up, then fade out (CSS anim, ~10s).
// Toggling the class with a forced reflow restarts the animation on re-clicks,
// and only one target stays lit at a time.
let flashEl = null, flashTimer = null;
function flashTarget(el) {
  if (!el) return;
  if (flashEl && flashEl !== el) flashEl.classList.remove('anchor-flash');
  if (flashTimer) clearTimeout(flashTimer);
  el.classList.remove('anchor-flash');
  void el.offsetWidth; // reflow so the animation restarts even on the same node
  el.classList.add('anchor-flash');
  flashEl = el;
  flashTimer = setTimeout(() => { el.classList.remove('anchor-flash'); flashEl = flashTimer = null; }, 10000);
}
function onPreviewLink(e) {
  if (e.button > 1) return;
  const a = e.target.closest && e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  openLink(a.getAttribute('href') || '');
}
previewEl.addEventListener('click', onPreviewLink);
// A middle click left to the browser would open the bare path, which the server refuses.
previewEl.addEventListener('auxclick', onPreviewLink);
const decodeFragment = ${decodeFragment};
const embedHref = ${embedHref};
const isNetworkHref = ${isNetworkHref};
// A link clicked inside a frame. The page there is untrusted and can post this message
// without a click, so it counts only while the browser itself reports a recent click or
// key press (a frame cannot fake that) and the frame has the focus. A network path is
// refused: opening one sends the user's Windows credentials to the host it names.
function onFrameLink(frame, href) {
  const ua = navigator.userActivation;
  if (!frame || document.activeElement !== frame || !ua || !ua.isActive) return;
  if (typeof href !== 'string' || !href || href[0] === '#') return;
  if (isNetworkHref(href)) { showToast('Linked file not found'); return; }
  openLink(frame.dataset.src ? embedHref(frame.dataset.src, href) : href);
}
// Follow a link of the open file, whether its markdown or a frame holds it.
function openLink(href) {
  if (/^(https?:|mailto:)/i.test(href)) {
    const wv = window.chrome && window.chrome.webview;
    if (wv) wv.postMessage({ __glimpse_open: href }); else window.open(href, '_blank');
    return;
  }
  if (!currentRef || !href) return;
  const hashAt = href.indexOf('#');
  const filePart = hashAt >= 0 ? href.slice(0, hashAt) : href;
  const hash = hashAt >= 0 ? decodeFragment(href.slice(hashAt + 1)) : '';
  // Pure in-page anchor [x](#heading): scroll within the current doc (ids assigned
  // by buildToc on every render). No re-render, so no scroll-restore to fight.
  if (!filePart) {
    const t = hash && document.getElementById(hash);
    if (t) { pinAnchor(t); flashTarget(t); }
    return;
  }
  const pad = currentRef.pad;
  // A file registered in another pad of the set: open it there (the server
  // resolved the href; see collectCrossPadLinks).
  const xr = pad.xrefs && pad.xrefs[currentRef.f.path + '::' + filePart];
  const xpad = xr && DATA.pads.find(p => p.dir === xr.dir);
  const xf = xpad && xpad.files.find(x => x.path === xr.path);
  if (xf) { renderPreview(xpad, xf, hash ? { anchor: hash } : { top: true }); return; }
  // One matcher for both lookups below — visible files and hidden paths must
  // resolve links by the same rules.
  const matchesLink = linkMatcher(currentRef.f.path, filePart);
  const f = pad.files.find(x => matchesLink(x.path));
  // Cross-file link: open the doc at its #fragment, or at the top for a plain link
  // — following a link is a fresh read, NOT a resume (that's reserved for the nav).
  if (f) { renderPreview(pad, f, hash ? { anchor: hash } : { top: true }); return; }
  // Not in the view but registered as hidden: reveal it for the session and let
  // the reload patch select it (pendingRevealKey in __scratchReload).
  const hp = (pad.hiddenPaths || []).find(matchesLink);
  if (hp) { requestReveal(pad, hp); return; }
  // Nothing in the manifest matches: a file on disk that was never registered,
  // inside the pad or elsewhere. Peek at it without adding it to the sidebar.
  if (currentRef.f.abs) requestPeek(pad, currentRef.f, filePart, hash);
}

// ---------------------------------------------------------------------------
// In-place Excalidraw editing (live viewer only). The scene JSON rides on
// f.source; the editor itself (react + the excalidraw component, ESM) loads
// lazily ON FIRST EDIT from the CDN roots in the #exca-cdn island — which the
// server injects only into the live page, never an export, so exports stay
// free of even the URLs. Saving posts the serialized scene to the host
// (validated + written there), and the normal reload path re-renders the SVG
// server-side and patches it in.
let excaCdnCache; // the island is static for the page's lifetime — parse once
function excaCdn() {
  if (excaCdnCache === undefined) {
    const el = document.getElementById('exca-cdn');
    try { excaCdnCache = el ? JSON.parse(el.textContent) : null; } catch (_) { excaCdnCache = null; }
  }
  return excaCdnCache;
}
let excaLibs = null;
function loadExcalidrawEditor() {
  if (!excaLibs) {
    const cdn = excaCdn();
    if (!cdn) return Promise.reject(new Error('no editor cdn'));
    if (!document.getElementById('excaCss')) {
      const l = document.createElement('link');
      l.id = 'excaCss'; l.rel = 'stylesheet'; l.href = cdn.files + 'index.css';
      document.head.appendChild(l);
    }
    // Fonts/locale chunks are fetched at runtime relative to this, and cdn.files
    // serves the npm package verbatim — the module CDN's rewritten URL would not.
    window.EXCALIDRAW_ASSET_PATH = cdn.files;
    const deps = '?deps=react@' + cdn.react + ',react-dom@' + cdn.react;
    excaLibs = Promise.all([
      import(cdn.esm + '/react@' + cdn.react),
      import(cdn.esm + '/react-dom@' + cdn.react + '/client' + deps),
      import(cdn.esm + '/' + cdn.pkg + deps),
    ]).then(([react, dom, exca]) => ({ react, dom, exca }));
    excaLibs.catch(() => { excaLibs = null; }); // a failed load retries on next edit
  }
  return excaLibs;
}
let excaRoot = null; // live react root while the overlay is open
function closeExcalidrawEditor() {
  if (excaRoot) { try { excaRoot.unmount(); } catch (_) {} excaRoot = null; }
  const ov = document.getElementById('excaOverlay');
  if (ov) ov.remove();
  applyZoom(); // restore the reader zoom the overlay suppressed
}
function openExcalidrawEditor(pad, f) {
  if (document.getElementById('excaOverlay')) return;
  let scene = null;
  try { scene = JSON.parse(f.source); } catch (_) {}
  if (!scene || !Array.isArray(scene.elements)) { showToast('Scene JSON is not readable'); return; }
  const ov = document.createElement('div');
  ov.id = 'excaOverlay';
  ov.innerHTML = '<div class="exca-bar"><span class="exca-file">' + esc(f.path) + '</span>' +
    '<span class="exca-actions"><button class="pbtn" id="excaSave">💾 save</button>' +
    '<button class="pbtn" id="excaClose">✕ close</button></span></div>' +
    '<div class="exca-host" id="excaHost"><div class="notice">Loading the Excalidraw editor…</div></div>';
  document.body.appendChild(ov);
  applyZoom(); // reader zoom off while the editor owns the screen (see applyZoom)
  // The viewer's global shortcuts (r = reload, j/k = nav, …) listen on document;
  // every key here belongs to the editor (r = rectangle), so stop the bubble.
  ['keydown', 'keyup', 'keypress'].forEach((t) => ov.addEventListener(t, (e) => e.stopPropagation()));
  document.getElementById('excaClose').addEventListener('click', closeExcalidrawEditor);
  loadExcalidrawEditor().then(({ react, dom, exca }) => {
    const host = document.getElementById('excaHost');
    if (!host) return; // closed while the editor was still loading
    host.innerHTML = '';
    const dark = resolvedMode() === 'dark'; // the canonical theme resolver
    let api = null;
    excaRoot = dom.createRoot(host);
    excaRoot.render(react.createElement(exca.Excalidraw, {
      // Handed over raw — the component restores/normalizes initialData itself,
      // same as opening a hand-written scene in the excalidraw app.
      initialData: { elements: scene.elements, appState: scene.appState || {}, files: scene.files || {} },
      excalidrawAPI: (a) => { api = a; },
      theme: dark ? 'dark' : 'light',
    }));
    document.getElementById('excaSave').addEventListener('click', () => {
      if (!api) return;
      let json;
      try { json = exca.serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), 'local'); }
      catch (_) { showToast('Serializing the scene failed'); return; }
      const sent = postToHost('__scratch_excalidraw', '/excalidraw', { padDir: pad.dir, filePath: f.path, scene: json },
        () => showToast('Saving the drawing failed'));
      if (!sent) return;
      f.source = json; // a re-edit before the reload patch lands opens the saved scene
      closeExcalidrawEditor();
      showToast('Drawing saved', 'success');
    });
  }).catch(() => {
    showToast('Loading the Excalidraw editor failed (network?)');
    closeExcalidrawEditor();
  });
}

// Clickable task checkboxes. The viewer is read-only EXCEPT here: clicking a
// rendered "- [ ]" / "- [x]" — or a task HEADING ("## [ ] todo") — toggles that
// marker in the source FILE (not the manifest). The edit is line-addressed —
// el.dataset.line is the source line — and persists through the same channel
// fan-out as settings/comments (WebView2 __scratch_checkbox / POST /checkbox).
// The TASK_MARKER regex mirrors the host's (launch.ts persistFileCheckbox) so
// both flip the same char.
const TASK_MARKER = /^(\s*(?:[-*+]\s+|#{1,6}\s+\`?)\[)([ xX])(\].*)$/;
function persistCheckbox(line, checked) {
  if (!currentRef) return false;
  const payload = { padDir: currentRef.pad.dir, filePath: currentRef.f.path, line: line, checked: checked };
  return postToHost('__scratch_checkbox', '/checkbox', payload, () => showToast('Saving checkbox failed'));
}
previewEl.addEventListener('click', (e) => {
  const chk = e.target.closest && e.target.closest('.md .task > .chk');
  if (!chk) return;
  const li = chk.closest('.task');
  const f = currentRef && currentRef.f;
  if (!li || !f || f.kind !== 'markdown' || f.content == null) return;
  const line = parseInt(li.dataset.line, 10);
  if (isNaN(line)) return;
  const checked = !li.classList.contains('done');
  // Flip the marker in the embedded content too, so the raw view, a re-render,
  // and a second click all stay in sync. Bail if the line drifted (file changed
  // underneath) rather than edit the wrong line.
  const lines = f.content.replace(/\r\n/g, '\n').split('\n');
  const m = lines[line] != null && lines[line].match(TASK_MARKER);
  if (!m) return;
  lines[line] = m[1] + (checked ? 'x' : ' ') + m[3];
  f.content = lines.join('\n');
  li.classList.toggle('done', checked);
  chk.textContent = checked ? '✓' : '';
  chk.setAttribute('aria-checked', String(checked));
  if (!persistCheckbox(line, checked)) showToast('Checkboxes cannot be saved from an exported page', 'info');
});

// ---------------------------------------------------------------------------
// Inline comments. Quote-anchored margin notes on the RENDERED markdown view
// (see _plans/SPEC.md): the manifest stores {quote, prefix, suffix} and we
// re-find the quote in the preview's text on every render. Mutations replace
// the file's whole comments array and persist through the same channel as
// settings (WebView2 postMessage / POST /comments); the page updates in place.
let commentsVisible = true;
try { commentsVisible = localStorage.getItem('scratch.comments') !== '0'; } catch (_) {}
let ORPHANS = []; // comments whose quote wasn't found in the current render

function cmtNowIso() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function nComments(n) { return n + ' comment' + (n > 1 ? 's' : ''); }
function nOrphans(n) { return n + ' orphaned comment' + (n > 1 ? 's' : ''); }
// Short id ("c" + 6 base36 chars, e.g. c7k3v9q) instead of a UUID — pads carry
// few comments, and the id is what a human or agent types into
// "scratch comments --rm", so terse beats globally-unique. Re-rolls on the
// (unlikely) collision with any id already loaded; older UUID ids stay valid.
function cmtId() {
  const taken = new Set();
  (DATA.pads || []).forEach(p => (p.files || []).forEach(f =>
    (f.comments || []).forEach(c => taken.add(c.id))));
  let s;
  // toString(36) can come up short on trailing zeros — length check re-rolls that too.
  do { s = 'c' + Math.random().toString(36).slice(2, 8); } while (s.length < 7 || taken.has(s));
  return s;
}

${CMT_MATCH_JS}

// Always-visible concise note pill after the highlight. The text lives in a
// data attribute rendered via CSS ::after, so it's not a DOM text node — it
// can't be selected and never pollutes quote/prefix matching.
function cmtNoteText(body) { return body.length > 48 ? body.slice(0, 48) + '…' : body; }
function cmtAttachNote(c, lastSpan) {
  const n = document.createElement('span');
  n.className = 'cmt-note';
  n.dataset.cid = c.id;
  n.dataset.note = cmtNoteText(c.body);
  n.title = c.body;
  lastSpan.parentNode.insertBefore(n, lastSpan.nextSibling);
}
function cmtMark(found, c) {
  const spans = cmtWrap(found, c.id);
  if (spans.length) cmtAttachNote(c, spans[spans.length - 1]);
}

function cmtUnwrap(cid) {
  document.querySelectorAll('.cmt-note').forEach(n => { if (n.dataset.cid === cid) n.remove(); });
  cmtUnwrapIn(document, cid);
}

function findComment(cid) {
  const f = currentRef && currentRef.f;
  return f && (f.comments || []).find(c => c.id === cid);
}

// Persist the active file's full comment array (add/edit/delete all replace it
// wholesale). Same channel fan-out as persistSettings; in an export there is no
// host — the mutation already lives in DATA, so arm Save-a-copy instead: saving
// the page file is what persists comments there.
function persistComments() {
  if (!currentRef) return;
  if (EXPORT_MODE) {
    setExportDirty(true);
    showToast('Comment kept in this page — Save a copy to keep it in the file', 'info');
    updateCommentsCount();
    return;
  }
  const payload = { padDir: currentRef.pad.dir, filePath: currentRef.f.path, comments: currentRef.f.comments || [] };
  const sent = postToHost('__scratch_comments', '/comments', payload, () => showToast('Saving comment failed'));
  if (!sent) showToast('Comments cannot be saved from this page', 'info');
  updateCommentsCount();
}

// --- Save a copy (static export only) ---
// New/edited comments in an export live only in DATA until the user saves the
// page itself. Saving = splice the current DATA into the boot-time PRISTINE
// source (never the live DOM — hljs and comment marks have rewritten it) and
// hand the result over as a real file (showSaveFilePicker) or a download.
let exportDirty = false;
function setExportDirty(v) {
  exportDirty = v;
  const d = document.getElementById('saveDot');
  if (d) d.hidden = !v;
  const b = document.getElementById('saveCopy');
  if (b) b.title = v
    ? 'Unsaved comments — save a copy of this file to keep them'
    : 'Save a copy of this page — comments live in the saved file (Shift: this file only)';
}
function builtExportHtml(data) {
  // Saving from a live viewer turns the snapshot into a standalone export: mark
  // <html> with data-export so the saved file opens in export mode (file is the
  // comment store). Already present when re-saving an export — replace only the
  // real opening tag, never an escaped <html in rendered content.
  // The #exca-cdn island is a live-viewer-only affordance (see excaCdn) — drop
  // it so a saved copy carries zero excalidraw references, like a real export.
  // The pattern is concatenated so this script never contains the island's own
  // id= literal (the export purity test scans for it).
  const excaIsland = new RegExp('<script id="exca-' + 'cdn"[^>]*>[^<]*</' + 'script>\n?');
  let src = EXPORT_MODE ? PRISTINE : PRISTINE.replace(/<html(?=[ >])/, '<html data-export');
  // A one-file copy (data is the narrowed island) says so on <html>: the CSS hides
  // the tree, and SOLO makes the copy suggest its own name when re-saved.
  if (data) {
    src = src.replace(/<html(?=[ >])/, '<html data-solo')
      .replace(/<header class="topbar(?: collapsed)?" id="topbar">/, '<header class="topbar collapsed" id="topbar">');
  }
  src = src.replace(excaIsland, '');
  const open = '<script id="data" type="application/json">';
  const close = '</' + 'script>';
  const i = src.indexOf(open);
  const j = i === -1 ? -1 : src.indexOf(close, i);
  if (j === -1) return null;
  // payloadJson's escaping, so the island can never contain a closing script tag.
  return src.slice(0, i + open.length) + JSON.stringify(data || DATA).replace(/</g, '\\u003c') + src.slice(j);
}
// Ctrl+Shift+S: an island holding only the focused file. layout/hiddenPaths are
// pad-wide hints with nothing left to order or conceal; linked/linkKeys narrow to
// this doc's own links (linkKeys is keyed '<doc path>::<href>' — see
// collectLinkedViews) so following a link still works in the copy.
function soloData() {
  if (!currentRef || !currentRef.f) return null;
  const pad = currentRef.pad, f = currentRef.f;
  const linked = pad.linked || {};
  const links = Object.entries(pad.linkKeys || {})
    .filter(([k, v]) => k.startsWith(f.path + '::') && linked[v]);
  const out = { name: pad.name, id: pad.id, dir: pad.dir, files: [f] };
  if (links.length) {
    out.linkKeys = Object.fromEntries(links);
    out.linked = Object.fromEntries(links.map(([, v]) => [v, linked[v]]));
  }
  return { pads: [out], rootLabel: DATA.rootLabel };
}
// The client-side twin of discovery.ts slugify() — kept step-for-step identical so
// a one-file save can't name itself differently than scratch export would. Strict
// on purpose: off Windows the native host resolves this name and writes it with no
// dialog in between (saveExportToFile).
function soloSlug() {
  const slug = (s) => s.toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (slug(currentRef.pad.name) || 'pad') + '--' + (slug(baseNoExt(currentRef.f.path)) || 'file');
}
function saveCopyName(solo) {
  // SOLO: this page IS a one-file copy, so a plain Ctrl+S in it keeps that name.
  if (solo || SOLO) return soloSlug() + '.html';
  // Match the scratch export output name (baked onto <html> at render time).
  const n = document.documentElement.getAttribute('data-export-name');
  if (n) return n + '.html';
  try {
    const p = decodeURIComponent(location.pathname.split('/').pop() || '');
    if (/\.html?$/i.test(p)) return p;
  } catch (_) {}
  return 'scratchpad.html';
}
// The native host echoes a save result here (it owns the real OS dialog) but not
// which save it is answering — saveCopy parks that save's dirty-flag policy here.
// Only one can be in flight: the OS dialog is modal.
let hostSettle = null;
window.__scratchSaved = function (res) {
  if (res && res.saved) {
    if (hostSettle) hostSettle();
    showToast(res.path ? 'Saved → ' + res.path : 'Saved', 'success');
  }
  hostSettle = null;
};
function saveCopy(solo) {
  const data = solo ? soloData() : null;
  if (solo && !data) { showToast('No file selected'); return; }
  const html = builtExportHtml(data);
  if (html == null) { showToast('Save failed'); return; }
  const name = saveCopyName(solo);
  // A one-file save is a copy, not a commit of this page: every other file's
  // unsaved comments still live only in DATA, so the dot stays lit.
  const settle = solo ? () => {} : () => setExportDirty(false);
  // Native WebView2: setHTML's origin isn't a secure context, so showSaveFilePicker
  // is unavailable — hand the bytes to the host, which opens a real OS save dialog
  // and writes the file (it calls back via window.__scratchSaved).
  const wv = window.chrome && window.chrome.webview;
  if (wv) {
    hostSettle = settle;
    try { wv.postMessage({ __scratch_save: { html: html, name: name } }); showToast('Choose where to save…', 'info'); }
    catch (_) { hostSettle = null; showToast('Save failed'); }
    return;
  }
  const blob = new Blob([html], { type: 'text/html' });
  const done = () => {
    settle();
    showToast(solo ? 'Saved this file only' : 'Saved — that file carries the comments', 'success');
  };
  if (window.showSaveFilePicker) {
    // file:// counts as a secure context in Chromium, so exports get a real
    // save dialog; everywhere else falls back to a plain download.
    window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'HTML page', accept: { 'text/html': ['.html'] } }] })
      .then((h) => h.createWritable())
      .then((w) => w.write(blob).then(() => w.close()))
      .then(done)
      .catch((e) => { if (!e || e.name !== 'AbortError') downloadCopy(blob, name, done); });
    return;
  }
  downloadCopy(blob, name, done);
}
function downloadCopy(blob, name, done) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (_) {} }, 10000);
  done();
}
const saveCopyBtn = document.getElementById('saveCopy');
// Passing saveCopy straight in would hand it the MouseEvent as its solo flag.
if (saveCopyBtn) saveCopyBtn.addEventListener('click', (e) => saveCopy(e.shiftKey));
// Don't let unsaved comments vanish with a casual tab close.
if (EXPORT_MODE) window.addEventListener('beforeunload', (e) => {
  if (exportDirty) { e.preventDefault(); e.returnValue = ''; }
});

// --- popover (one at a time; view / edit / new / orphan-list modes) ---
let cmtPopEl = null;
function closeCmtPop({ keepFocus = false } = {}) {
  if (!cmtPopEl) return;
  const hadFocus = cmtPopEl.contains(document.activeElement);
  cmtPopEl.remove();
  cmtPopEl = null;
  if (hadFocus && !keepFocus) focusPreview();
}
function openCmtPop(rect, build) {
  closeCmtPop({ keepFocus: true });
  const el = document.createElement('div');
  el.className = 'cmt-pop';
  build(el);
  document.body.appendChild(el);
  // rect is in screen (viewport) px, but this fixed element sits inside the
  // zoomed root, so its left/top get multiplied by zoom at layout — assign
  // them in the root's own coordinate space or the popover lands away from
  // the comment whenever zoom != 100%.
  const z = SETTINGS.zoom || 1;
  const w = el.offsetWidth || 300, h = el.offsetHeight || 120;
  const vw = (window.innerWidth || 1280) / z, vh = (window.innerHeight || 800) / z;
  const left = Math.min(Math.max(8, rect.left / z), Math.max(8, vw - w - 8));
  let top = rect.bottom / z + 6;
  if (top + h > vh - 8) top = Math.max(8, rect.top / z - h - 6);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  cmtPopEl = el;
  // Type straight into a popover that has one: focus() only takes on an element that is
  // IN the document, and build() runs above while el is still detached — so the callers'
  // own focus() calls were silent no-ops and every comment needed a click first.
  const ta = el.querySelector('textarea');
  if (ta) { try { ta.focus(); } catch (_) {} }
}
function cmtBtn(label, onClick) {
  const b = document.createElement('button');
  b.className = 'pbtn';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}
function cmtViewPop(c, rect) {
  openCmtPop(rect, (el) => {
    const body = document.createElement('div'); body.className = 'cmt-body'; body.textContent = c.body; el.appendChild(body);
    const when = document.createElement('div'); when.className = 'cmt-when';
    when.textContent = 'created ' + fmtWhen(c.created) + (c.updated && c.updated !== c.created ? ' · updated ' + fmtWhen(c.updated) : '');
    when.title = 'created ' + fmtFull(c.created) + (c.updated && c.updated !== c.created ? ' · updated ' + fmtFull(c.updated) : '');
    el.appendChild(when);
    const act = document.createElement('div'); act.className = 'cmt-actions';
    act.appendChild(cmtBtn('edit', () => cmtEditPop(c, rect)));
    act.appendChild(cmtBtn('delete', () => deleteComment(c.id)));
    el.appendChild(act);
  });
}
// Ctrl/Cmd+Enter in a comment textarea submits, like every commenting UI.
function cmtCtrlEnter(ta, submit) {
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    // An edited text stays; cancel or save says what to do with it.
    else if (e.key === 'Escape' && ta.value === ta.defaultValue) closeCmtPop();
  });
}
function cmtEditPop(c, rect) {
  openCmtPop(rect, (el) => {
    const ta = document.createElement('textarea'); ta.defaultValue = ta.value = c.body; el.appendChild(ta);
    const act = document.createElement('div'); act.className = 'cmt-actions';
    act.appendChild(cmtBtn('cancel', () => cmtViewPop(c, rect)));
    const save = () => {
      const body = ta.value.trim();
      if (!body) return;
      c.body = body;
      c.updated = cmtNowIso();
      persistComments();
      document.querySelectorAll('.cmt-note').forEach(n => {
        if (n.dataset.cid === c.id) { n.dataset.note = cmtNoteText(c.body); n.title = c.body; }
      });
      syncFrameComments(); // in-frame marks carry the body as their tooltip
      closeCmtPop();
      showToast('Comment saved', 'success');
    };
    act.appendChild(cmtBtn('save', save));
    el.appendChild(act);
    cmtCtrlEnter(ta, save);   // focus is handled by openCmtPop, once el is in the document
  });
}
function cmtNewPop(anchor, rect) {
  openCmtPop(rect, (el) => {
    const ta = document.createElement('textarea'); ta.setAttribute('placeholder', 'Add a comment…'); el.appendChild(ta);
    const act = document.createElement('div'); act.className = 'cmt-actions';
    act.appendChild(cmtBtn('cancel', () => closeCmtPop()));
    const add = () => {
      const body = ta.value.trim();
      if (!body || !currentRef) return;
      const ts = cmtNowIso();
      const c = { id: cmtId(), body, anchor, created: ts, updated: ts };
      const f = currentRef.f;
      f.comments = f.comments || [];
      f.comments.push(c);
      persistComments();
      // Highlight in place — re-rendering the whole preview would lose scroll.
      const md = previewEl.querySelector('.md');
      const found = md && cmtFindAnchor(md, anchor);
      if (found) cmtMark(found, c);
      else if (!md && previewFrame()) syncFrameComments(); // the frame marks its own
      else { ORPHANS.push(c); refreshOrphanPill(); }
      closeCmtPop();
      hideCmtAdd();
      try { const sel = window.getSelection(); if (sel) sel.removeAllRanges(); } catch (_) {}
      showToast('Comment added', 'success');
    };
    act.appendChild(cmtBtn('add', add));
    el.appendChild(act);
    cmtCtrlEnter(ta, add);   // focus is handled by openCmtPop, once el is in the document
  });
}
// Delete every dangling comment on the active file in one shot — same channel as
// deleteAllComments, but scoped to the ids the render could not anchor.
function deleteAllOrphans() {
  removeComments(ORPHANS.map(c => c.id), nOrphans(ORPHANS.length) + ' deleted');
}

function openOrphansPop(pill) {
  const rect = pill.getBoundingClientRect();
  openCmtPop(rect, (el) => {
    if (ORPHANS.length > 1) {
      const act = document.createElement('div'); act.className = 'cmt-actions';
      act.appendChild(cmtBtn('delete all ' + ORPHANS.length, deleteAllOrphans));
      el.appendChild(act);
    }
    ORPHANS.forEach(c => {
      const row = document.createElement('div'); row.className = 'cmt-orow';
      const q = document.createElement('div'); q.className = 'cmt-quote';
      const quote = c.anchor && c.anchor.quote || '';
      q.textContent = '“' + (quote.length > 60 ? quote.slice(0, 60) + '…' : quote) + '”';
      const body = document.createElement('div'); body.className = 'cmt-body'; body.textContent = c.body;
      const act = document.createElement('div'); act.className = 'cmt-actions';
      act.appendChild(cmtBtn('edit', () => cmtEditPop(c, rect)));
      act.appendChild(cmtBtn('delete', () => deleteComment(c.id)));
      row.appendChild(q); row.appendChild(body); row.appendChild(act);
      el.appendChild(row);
    });
  });
}

// Pad-wide comments summary, anchored to the header toggle. Read-only list grouped
// by file; clicking a row jumps to that comment. Visibility is toggled via 'c'.
function openCommentsSummary(btn) {
  const rect = btn.getBoundingClientRect();
  const items = [];
  (DATA.pads || []).forEach(pad => (pad.files || []).forEach(f =>
    (f.comments || []).forEach(c => items.push({ pad, f, c }))));
  openCmtPop(rect, (el) => {
    el.classList.add('cmt-summary');
    const head = document.createElement('div'); head.className = 'cmt-shead';
    head.textContent = items.length ? nComments(items.length) : 'No comments';
    el.appendChild(head);
    if (!items.length) {
      const hint = document.createElement('div'); hint.className = 'cmt-when';
      hint.textContent = 'Select text in a file to add one.';
      el.appendChild(hint);
      return;
    }
    let lastFile = null;
    items.forEach(({ pad, f, c }) => {
      if (f !== lastFile) {
        lastFile = f;
        const fh = document.createElement('div'); fh.className = 'cmt-sfile';
        if (DATA.pads.length > 1) {
          const tag = document.createElement('span'); tag.className = 'cmt-spad';
          tag.textContent = pad.name;
          fh.appendChild(tag);
        }
        fh.appendChild(document.createTextNode(f.title || f.path));
        el.appendChild(fh);
      }
      const row = document.createElement('div'); row.className = 'cmt-srow';
      const body = document.createElement('div'); body.className = 'cmt-body'; body.textContent = c.body;
      row.appendChild(body);
      const quote = ((c.anchor && c.anchor.quote) || '').trim();
      if (quote) {
        const q = document.createElement('div'); q.className = 'cmt-quote';
        q.textContent = quote.length > 80 ? quote.slice(0, 80) + '…' : quote;
        row.appendChild(q);
      }
      const when = document.createElement('div'); when.className = 'cmt-when';
      when.textContent = fmtWhen(c.created);
      when.title = fmtFull(c.created);
      row.appendChild(when);
      row.addEventListener('click', () => gotoComment(pad, f, c));
      el.appendChild(row);
    });
  });
}

// Open a comment's file from the summary and surface it (scroll + popover when
// the quote still resolves in the render; orphans just navigate).
function gotoComment(pad, f, c) {
  closeCmtPop();
  if (!currentRef || currentRef.f !== f) renderPreview(pad, f);
  const hl = document.querySelector('.cmt-hl[data-cid="' + c.id + '"]');
  if (hl) {
    try { hl.scrollIntoView({ block: 'center' }); } catch (_) {}
    if (commentsVisible) cmtViewPop(c, hl.getBoundingClientRect());
    return;
  }
  // No host-side mark: an .html preview keeps its marks inside the frame, which
  // reveals the comment and reports back through the click path.
  pendingGoto = c.id;
  flushGoto();
}

// Shared tail for every removal path (current-file scope only — persistComments
// writes just this file's array): mutate, persist, and re-sync the UI in one
// place so no path can forget a step. Unwrapping an id with no marks (an orphan)
// is a no-op, so orphans need no special casing.
function removeComments(ids, toast) {
  const f = currentRef && currentRef.f;
  if (!f || !ids.length) return;
  const gone = new Set(ids);
  f.comments = (f.comments || []).filter(c => !gone.has(c.id));
  ORPHANS = ORPHANS.filter(c => !gone.has(c.id));
  persistComments();
  ids.forEach(cmtUnwrap);
  syncFrameComments();
  refreshOrphanPill();
  closeCmtPop();
  showToast(toast, 'success');
}

function deleteComment(cid) {
  removeComments([cid], 'Comment deleted');
}

// Clear every comment on the active file in one shot.
function deleteAllComments() {
  const f = currentRef && currentRef.f;
  const ids = ((f && f.comments) || []).map(c => c.id);
  removeComments(ids, nComments(ids.length) + ' deleted');
}

function refreshOrphanPill() {
  let pill = document.getElementById('cmtOrphans');
  if (!ORPHANS.length) { if (pill) pill.remove(); return; }
  const label = '⚠ ' + nOrphans(ORPHANS.length);
  if (pill) { pill.textContent = label; return; }
  // Mounts above whichever body the preview rendered — the markdown pane, or the
  // frame of a standalone .html file (whose orphans the frame reports back).
  const md = previewEl.querySelector('.md, iframe.htmlframe');
  if (!md) return;
  pill = document.createElement('div');
  pill.id = 'cmtOrphans';
  pill.className = 'cmt-orphans';
  pill.title = 'Comments whose quoted text was not found in the file';
  pill.textContent = label;
  pill.addEventListener('click', () => { if (commentsVisible) openOrphansPop(pill); });
  md.parentNode.insertBefore(pill, md);
}

// (Re)apply all of the current file's comments to a fresh preview render.
// Orphans (quote not found) are kept and surfaced via the pill — never dropped.
function applyComments() {
  closeCmtPop();
  hideCmtAdd();
  ORPHANS = [];
  const old = document.getElementById('cmtOrphans');
  if (old) old.remove();
  const f = currentRef && currentRef.f;
  const md = previewEl.querySelector('.md');
  // Standalone .html preview: the frame marks its own document and reports back
  // which quotes it could not find. Best-effort here (a frame still loading has no
  // listener yet) — its ready ping re-triggers this. Sync before the empty-list
  // bail: an emptied list is exactly what tells the frame to drop its marks.
  if (!md) { syncFrameComments(); return; }
  if (!f || !f.comments || !f.comments.length) return;
  f.comments.forEach(c => {
    const found = cmtFindAnchor(md, c.anchor);
    if (found) cmtMark(found, c);
    else ORPHANS.push(c);
  });
  refreshOrphanPill();
}

// --- add affordance: floating button near a fresh selection ---
let cmtAddEl = null, pendingSel = null;
function hideCmtAdd() { if (cmtAddEl) cmtAddEl.style.display = 'none'; pendingSel = null; }
function ensureCmtAdd() {
  if (cmtAddEl) return cmtAddEl;
  cmtAddEl = document.createElement('button');
  cmtAddEl.id = 'cmtAdd';
  cmtAddEl.className = 'cmt-add';
  cmtAddEl.textContent = '✎ comment';
  cmtAddEl.style.display = 'none';
  document.body.appendChild(cmtAddEl);
  // mousedown would collapse the selection before click fires — keep it alive.
  cmtAddEl.addEventListener('mousedown', (e) => e.preventDefault());
  cmtAddEl.addEventListener('click', () => {
    if (!pendingSel) return;
    const s = pendingSel;
    cmtAddEl.style.display = 'none';
    cmtNewPop(s.anchor, s.rect);
  });
  return cmtAddEl;
}
document.addEventListener('mouseup', (e) => {
  if (!commentsVisible) return;
  if (e.target && e.target.closest && e.target.closest('.cmt-pop, .cmt-add')) return;
  offerCmtAdd(e.clientX || 0, e.clientY || 0);
});
onFoundSelection(() => { if (commentsVisible && !cmtPopEl) offerCmtAdd(0, 0); });
function offerCmtAdd(x, y) {
  const md = previewEl.querySelector('.md');
  if (!md || !currentRef) { hideCmtAdd(); return; }
  let sel = null;
  try { sel = window.getSelection(); } catch (_) {}
  if (!sel || sel.isCollapsed || !sel.rangeCount) { hideCmtAdd(); return; }
  const range = sel.getRangeAt(0);
  if (!md.contains(range.commonAncestorContainer)) { hideCmtAdd(); return; }
  const anchor = cmtAnchorFromRange(md, range);
  if (!anchor) { hideCmtAdd(); return; }
  let rect = { left: x, top: y, bottom: y };
  try { const r = range.getBoundingClientRect(); if (r && (r.width || r.height || r.left || r.top)) rect = r; } catch (_) {}
  armCmtAdd(anchor, rect);
}

function armCmtAdd(anchor, rect) {
  pendingSel = { anchor, rect };
  const btn = ensureCmtAdd();
  // Same zoom-space conversion as openCmtPop: rect is screen px, the fixed
  // button lives inside the zoomed root.
  const z = SETTINGS.zoom || 1;
  btn.style.left = Math.max(8, rect.left / z) + 'px';
  btn.style.top = (rect.bottom / z + 6) + 'px';
  btn.style.display = '';
}

// --- comments inside a standalone .html preview frame --------------------------
// That frame is its own document behind an opaque origin, so it captures, matches
// and marks on its own (CMT_FRAME_SCRIPT) while the host keeps everything that
// needs pad data: the add button, the popovers, the orphan bookkeeping.
// An .html file shown as its own page, never an embed in a note.
function previewFrame() { return document.querySelector('#preview > .pbody.fill > iframe.htmlframe'); }
const FRAME_STEPS = {
  j: { px: 60 }, k: { px: -60 }, d: { pages: 0.5 }, u: { pages: -0.5 }, g: { ends: -1 }, G: { ends: 1 },
};
function stepFrame(frame, key) {
  if (!frame || !Object.hasOwn(FRAME_STEPS, key)) return false;
  frame.contentWindow.postMessage({ __scratchStep: 1, px: 0, pages: 0, ends: 0, ...FRAME_STEPS[key] }, '*');
  return true;
}
// Frame rects are in the FRAME's viewport, which host zoom scales; the iframe's own
// box is already in screen px. So scale the inner offsets, then add the box.
function cmtRectFromFrame(w, d) {
  const f = frameByWindow(w);
  const o = f ? f.getBoundingClientRect() : { left: 0, top: 0 };
  const z = SETTINGS.zoom || 1;
  return {
    left: o.left + (d.left || 0) * z, top: o.top + (d.top || 0) * z,
    bottom: o.top + (d.bottom || 0) * z,
    width: (d.width || 0) * z, height: (d.height || 0) * z,
  };
}
function onFrameSelection(w, d) {
  if (d.found && cmtPopEl) return;
  // Only the full-file preview frame, never an inline ![](x.html) embed: a comment
  // there would anchor to text the note's own entry has no record of.
  if (!commentsVisible || !currentRef || frameByWindow(w) !== previewFrame()) { hideCmtAdd(); return; }
  if (!d.quote || !d.quote.trim()) { hideCmtAdd(); return; }
  armCmtAdd({ quote: d.quote, prefix: d.prefix || '', suffix: d.suffix || '' }, cmtRectFromFrame(w, d));
}
// Push the current file's comments in for (re)marking. Called on the frame's ready
// ping and after every mutation — a frame that reloads (author script, focus mode)
// pings again, so marks come back without the host tracking frame lifecycle.
function syncFrameComments(w) {
  const f = w ? frameByWindow(w) : previewFrame();
  if (!f || f !== previewFrame() || !f.contentWindow) return;
  const cur = currentRef && currentRef.f;
  // The frame carries its own mark CSS, so the host's data-comments-off rules can't
  // reach it — hidden is expressed as "no comments" and the marks come back on show.
  const list = commentsVisible ? (cur && cur.comments) || [] : [];
  f.contentWindow.postMessage({ __scratchCmt: 1, comments: list }, '*');
}
// A goto can be asked for before the frame's script exists (switching files renders
// a fresh iframe), so hold the id until that frame says it is ready. Tracking the
// ELEMENT rather than a boolean means a re-rendered preview invalidates readiness
// on its own.
let readyFrame = null;
let pendingGoto = null;
function onFrameReady(w) {
  readyFrame = frameByWindow(w);
  syncFrameComments(w);
  flushGoto();
}
function flushGoto() {
  const f = previewFrame();
  if (!pendingGoto) return;
  // No frame at all (a markdown file's orphan) → nothing will ever reveal it; drop
  // the id rather than let it fire at the next .html frame that reports ready.
  if (!f) { pendingGoto = null; return; }
  if (f !== readyFrame || !f.contentWindow) return;
  f.contentWindow.postMessage({ __scratchCmtGoto: 1, cid: pendingGoto }, '*');
  pendingGoto = null;
}
function onFrameMisses(w, ids) {
  const cur = currentRef && currentRef.f;
  // A reply from the PREVIOUS file's frame can land after the switch; adopting its
  // ids would rewrite the new file's orphan list from a stale answer.
  if (!cur || frameByWindow(w) !== previewFrame()) return;
  ORPHANS = (cur.comments || []).filter(c => ids.indexOf(c.id) >= 0);
  refreshOrphanPill();
}

// Click a highlight or its note pill → view popover.
previewEl.addEventListener('click', (e) => {
  if (!commentsVisible) return;
  const hl = e.target.closest && e.target.closest('.cmt-hl, .cmt-note');
  if (!hl) return;
  const c = findComment(hl.dataset.cid);
  if (c) cmtViewPop(c, hl.getBoundingClientRect());
});
// Click elsewhere → dismiss the popover.
document.addEventListener('mousedown', (e) => {
  if (!cmtPopEl) return;
  const t = e.target;
  if (t && t.closest && t.closest('.cmt-pop, .cmt-hl, .cmt-note, .cmt-add, .cmt-orphans, #commentsToggle')) return;
  closeCmtPop();
});
// Fixed-position popovers drift when the preview scrolls under them.
previewEl.addEventListener('scroll', () => { closeCmtPop(); hideCmtAdd(); });

// Global show/hide. Highlights stay in the DOM; CSS neutralizes them (and the
// orphan pill) when off, and the handlers above guard on commentsVisible.
// Persisted per-session in localStorage like scratch.raw.
// Pad-wide comment tally on the header toggle. Recomputed from DATA on every
// render (buildTree) and every live mutation (persistComments). Hidden at zero.
function updateCommentsCount() {
  let n = 0;
  (DATA.pads || []).forEach(p => (p.files || []).forEach(f => { n += (f.comments && f.comments.length) || 0; }));
  const el = document.getElementById('cmtCount');
  if (el) {
    el.textContent = n > 99 ? '99+' : String(n);
    el.hidden = n === 0;
    el.parentElement.classList.toggle('pill', n > 0);
  }
  syncTreeCommentDots();
  syncClearCommentsBtn();
}
function syncTreeCommentDots() {
  document.querySelectorAll('#tree .frow[data-fi]').forEach(row => {
    const cs = DATA.pads[+row.dataset.pi]?.files[+row.dataset.fi]?.comments;
    row.classList.toggle('hascmt', !!(cs && cs.length));
  });
}
function clearCommentsLabel() {
  const f = currentRef && currentRef.f;
  return '🗑 ' + nComments(((f && f.comments) || []).length);
}
// Bulk-clear is irreversible, so it arms on the first click and only deletes on
// the second (within 3s) — unlike the per-comment delete, which fires straight away.
function bindClearComments(clr) {
  let armed = false;
  clr.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      clr.textContent = '⚠ clear all?';
      clr.classList.add('on');
      clearTimeout(clr._t);
      clr._t = setTimeout(() => { armed = false; clr.textContent = clearCommentsLabel(); clr.classList.remove('on'); }, 3000);
      return;
    }
    deleteAllComments();
    clr.remove();
  });
}
// The button's count is baked into the preview render — live mutations (popover
// deletes, orphan bulk delete, first add) re-sync it here via updateCommentsCount.
function syncClearCommentsBtn() {
  const f = currentRef && currentRef.f;
  const n = ((f && f.comments) || []).length;
  let clr = document.getElementById('clearComments');
  if (!n) { if (clr) { clearTimeout(clr._t); clr.remove(); } return; }
  if (!clr) {
    const ctrls = previewEl.querySelector('.pctrls');
    if (!ctrls) return;
    clr = document.createElement('button');
    clr.className = 'pbtn';
    clr.id = 'clearComments';
    clr.title = 'Delete all comments on this file';
    bindClearComments(clr);
    ctrls.prepend(clr);
  }
  if (!clr.classList.contains('on')) clr.textContent = clearCommentsLabel();
}
function applyCommentsVisibility() {
  document.documentElement.toggleAttribute('data-comments-off', !commentsVisible);
  const b = document.getElementById('commentsToggle');
  if (b) b.classList.toggle('muted', !commentsVisible);
  syncFrameComments(); // CSS can't reach into the frame; it re-marks or clears
}
function setCommentsVisible(v) {
  commentsVisible = v;
  try { localStorage.setItem('scratch.comments', v ? '1' : '0'); } catch (_) {}
  applyCommentsVisibility();
  if (!v) { closeCmtPop(); hideCmtAdd(); }
  showToast(v ? 'Comments shown' : 'Comments hidden', 'info');
}
// Click shows the pad-wide summary; visibility toggle moved to the 'c' shortcut.
document.getElementById('commentsToggle').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (cmtPopEl && cmtPopEl.classList.contains('cmt-summary')) { closeCmtPop(); return; }
  openCommentsSummary(btn);
});
applyCommentsVisibility();

buildTree();

// Offline (--offline) export: vendor libs decompress asynchronously (see VENDOR_BOOT),
// so the first render above ran without them (code unhighlighted, mermaid/math left as
// source). Once they land — or fail (no DecompressionStream → reject) — clear the
// pending flag and re-render the current file so highlighting/diagrams/math apply (or
// degrade for good). No-op when not an offline export (__vendorReady is undefined).
if (window.__vendorReady) {
  const vendorDone = () => {
    window.__vendorPending = false;
    if (currentRef) renderPreview(currentRef.pad, currentRef.f);
  };
  window.__vendorReady.finally(vendorDone);
}
`;

const CLIENT_JS = stripLineComments(CLIENT_HEAD_JS + MD_JS + CLIENT_TAIL_JS);
const PAGE_CSS = stripCssComments(THEME_CSS);
// Static kit (tokens + classes + #arrow marker) baked into every ![](file.html)
// embed's iframe; same <-escape as the data island so it's inline-script-safe.
const KIT_JSON = JSON.stringify({ css: stripCssComments(KIT_CSS), defs: KIT_SVG_DEFS }).replace(/</g, "\\u003c");
