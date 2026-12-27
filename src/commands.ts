// CLI command implementations. Each returns an exit code; all human-facing
// output goes through the writer passed in (testable, no direct console coupling).

import { existsSync } from "node:fs";
import { mkdir, readdir, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { bold, cyan, dim, fail, note, ok, red, warn } from "./colors.ts";
import {
  exportFileSlug,
  findPads,
  resolveEntryPath,
  resolvePad,
  resolvePadSet,
  resolveRelatedRefs,
  resolveRoot,
  setLabel,
  slugify,
  toPosix,
  validateName,
  type Pad,
} from "./discovery.ts";
import {
  DEFAULT_TYPE,
  groupKey,
  hasManifest,
  isFileType,
  manifestPath,
  newManifest,
  orderGroupKeys,
  readManifest,
  writeManifest,
  type FileEntry,
  type FileType,
} from "./manifest.ts";
import type { CommentItem } from "./comments.ts";
import type { LintProblem } from "./lint.ts";
import type { UiSettings } from "./ui/render.ts";

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
}

export const defaultIO: IO = {
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
};

/** Emit a value as pretty JSON on one logical write (the shape `show <pad>` uses). */
const emitJson = (io: IO, value: unknown) => io.out(JSON.stringify(value, null, 2));

/** scratch new <name> --dir <parent> [--id] [--force] */
export async function cmdNew(
  args: { name?: string; dir?: string; id?: string; force?: boolean },
  io: IO,
): Promise<number> {
  if (!args.name) {
    fail(io, "`new` requires a <name>.\n  usage: scratch new <name> --dir <parent> [--id <id>]");
    return 2;
  }
  const nameErr = validateName(args.name);
  if (nameErr) {
    fail(io, nameErr);
    return 2;
  }
  if (!args.dir) {
    fail(
      io,
      "`new` requires an explicit --dir <parent>. Placement is always deliberate;\n" +
        `       there is no assumed location. e.g. scratch new ${slugify(args.name)} --dir _plans`,
    );
    return 2;
  }
  const parent = resolve(args.dir);
  const slug = slugify(args.name);
  const padDir = join(parent, slug);

  if (await hasManifest(padDir)) {
    if (!args.force) {
      fail(
        io,
        `a scratchpad already exists at ${padDir}\n       use --force to adopt/overwrite its manifest.`,
      );
      return 1;
    }
  }
  await mkdir(padDir, { recursive: true });
  const m = newManifest(args.name, args.id);
  await writeManifest(padDir, m);
  printOnboarding(padDir, m.name, io);
  return 0;
}

function printOnboarding(padDir: string, name: string, io: IO): void {
  ok(io, `scratchpad "${bold(name)}" ready`);
  io.out("");
  io.out(`  ${dim("pad dir   :")} ${padDir}`);
  io.out(`  ${dim("manifest  :")} ${manifestPath(padDir)}`);
  io.out("");
  io.out(bold("How to use this scratchpad:"));
  io.out(`  1. Write files directly into the pad dir using your normal tools.`);
  io.out(`  2. Register each file so it gets metadata + shows in the viewer:`);
  io.out(cyan(`       scratch add "${name}" <file> --title "..." --desc "why it exists" --type note --tag a,b`));
  io.out(dim(`       --type ∈ {note, snippet, output, artifact, reference} (default note); --desc is the most useful field.`));
  io.out(`  3. Inspect:  ${cyan(`scratch ls "${name}"`)}   ·   ${cyan(`scratch show "${name}" <file>`)}`);
  io.out(`  4. Browse :  ${cyan(`scratch ui "${name}"`)}   ${dim("(markdown, code highlight, mermaid; read-only)")}`);
  io.out("");
  io.out(dim("The CLI never authors or moves content — you own the files; it tracks metadata."));
}

/** scratch add <pad> <file> [--title --desc --tag --type] */
export async function cmdAdd(
  args: {
    pad?: string;
    file?: string;
    dir?: string;
    title?: string;
    desc?: string;
    tag?: string;
    type?: string;
    group?: string;
    link?: boolean;
    as?: string;
  },
  io: IO,
): Promise<number> {
  if (!args.pad || !args.file) {
    fail(io, "usage: scratch add <pad> <file> [--title .. --desc .. --tag a,b --type note --group ..] [--link [--as <label>]]");
    return 2;
  }
  const root = resolveRoot(args.dir);
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  if (args.type && !isFileType(args.type)) {
    fail(io, `invalid --type "${args.type}". one of: note snippet output artifact reference`);
    return 2;
  }

  const m = pad.manifest;
  // In-pad files are relative to the pad dir (you write them there); a --link
  // target is an external path, so a relative one is resolved against the cwd.
  let abs: string;
  if (isAbsolute(args.file)) {
    abs = resolve(args.file);
  } else if (args.link) {
    abs = resolve(process.cwd(), args.file);
  } else {
    // In-pad files are pad-relative by contract, but callers often pass a
    // cwd/repo-root-relative path that already points inside the pad (e.g.
    // "_plans/foo/bar.md" from the repo root) — resolving that against pad.dir
    // doubles the prefix. Keep pad-relative as the contract; fall back to
    // cwd-relative only when the pad-relative path doesn't exist.
    const fromPad = resolve(pad.dir, args.file);
    const fromCwd = resolve(process.cwd(), args.file);
    abs = !existsSync(fromPad) && existsSync(fromCwd) ? fromCwd : fromPad;
  }
  let rel = toPosix(relative(pad.dir, abs));
  const inside = !(rel.startsWith("..") || isAbsolute(rel));

  // --link (or any out-of-pad target): register the file by REFERENCE. Its
  // content stays put; `path` is just a label inside the pad and `src` points at
  // the real location (relative to the pad when possible, else absolute — both
  // portable forms the reader resolves later).
  const entry: FileEntry = { path: rel };
  if (args.link || !inside) {
    if (!args.link) {
      note(io, `${abs} is outside the pad; linking by reference (same as --link).`);
    }
    const label = toPosix(args.as ?? basename(abs)).replace(/^\/+/, "");
    let src = toPosix(relative(pad.dir, abs));
    if (!src || isAbsolute(src)) src = toPosix(abs);
    entry.path = label;
    entry.src = src;
    rel = label;
  } else if (args.as) {
    note(io, "--as is only meaningful with --link; ignoring for an in-pad file.");
  }

  if (!existsSync(abs)) {
    warn(io, `${abs} does not exist yet — registering anyway (write it before viewing).`);
  }

  if (args.title) entry.title = args.title;
  if (args.desc) entry.description = args.desc;
  if (args.tag) entry.tags = args.tag.split(",").map((t) => t.trim()).filter(Boolean);
  if (args.group) entry.group = args.group.trim();
  entry.type = (args.type as FileType) ?? DEFAULT_TYPE;

  const idx = m.files.findIndex((f) => f.path === rel);
  const linked = entry.src ? dim(` → ${entry.src}`) : "";
  if (idx >= 0) {
    m.files[idx] = { ...m.files[idx], ...entry };
    ok(io, `updated "${bold(rel)}"${linked} in ${m.name}`);
  } else {
    m.files.push(entry);
    ok(io, `${entry.src ? "linked" : "registered"} "${bold(rel)}"${linked} in ${m.name}`);
  }
  await writeManifest(pad.dir, m);
  return 0;
}

/** scratch ls [<pad>] [--dir <root>] [--json] */
export async function cmdLs(args: { pad?: string; dir?: string; json?: boolean }, io: IO): Promise<number> {
  const root = resolveRoot(args.dir);
  // Relative to root — portable, never absolute (consumed by the fzf wrapper
  // through Git Bash, where backslashes/drive letters get mangled).
  const relOf = (dir: string) => toPosix(relative(root, dir)) || ".";
  if (!args.pad) {
    const pads = await findPads(root);
    if (args.json) {
      emitJson(io, {
        root: toPosix(root),
        pads: pads.map((p) => ({ name: p.manifest.name, rel: relOf(p.dir), files: p.manifest.files.length, created: p.manifest.created, updated: p.manifest.updated })),
      });
      return 0;
    }
    if (pads.length === 0) {
      io.out(`no scratchpads found under ${root}`);
      io.out(`create one:  ${cyan("scratch new <name> --dir <parent>")}`);
      return 0;
    }
    io.out(`${bold("PADS")} under ${root}`);
    for (const p of pads) {
      io.out(`  ${bold(p.manifest.name)}  ${dim(`(${p.manifest.files.length} files)`)}  ${cyan(relOf(p.dir))}  ${dim(`· updated ${p.manifest.updated}`)}`);
    }
    return 0;
  }
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  const m = pad.manifest;
  if (args.json) {
    emitJson(io, { name: m.name, id: m.id, rel: relOf(pad.dir), created: m.created, updated: m.updated, files: m.files });
    return 0;
  }
  io.out(`${bold(m.name)}  ${m.id ? dim("(" + m.id + ")") + "  " : ""}— ${m.files.length} registered file(s)`);
  io.out(dim(`  dir: ${pad.dir}`));
  io.out(dim(`  created: ${m.created}  ·  updated: ${m.updated}`));
  if (m.files.length === 0) {
    io.out("  (no files registered yet)");
  }
  // Group by the (case-insensitive) `group` field under uppercased headers,
  // mirroring the viewer's sidebar: files within a group keep first-appearance
  // order; ungrouped files share the '' key, shown under a "FILES" header. The
  // group ORDER honors the manifest's optional `layout` (see orderGroupKeys) —
  // laid-out groups first, then leftover in first-appearance order, ungrouped last.
  const groups = new Map<string, typeof m.files>();
  for (const f of m.files) {
    const g = groupKey(f.group);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(f);
  }
  for (const g of orderGroupKeys([...groups.keys()], m.layout)) {
    const files = groups.get(g)!;
    // First-seen casing labels the group; ungrouped ('') → "FILES".
    const label = (files[0]!.group ?? "").trim();
    io.out("");
    io.out(`  ${bold((label || "FILES").toUpperCase())}`);
    for (const f of files) {
      const meta = [f.type ?? DEFAULT_TYPE, ...(f.tags ?? []).map((t) => "#" + t)].join(" ");
      const link = f.src ? cyan(`  → ${f.src}`) : "";
      io.out(`    ${f.path}${f.title ? dim("  — " + f.title) : ""}  ${dim(`[${meta}]`)}${link}`);
    }
  }
  return 0;
}

/** scratch show <pad> [<file>] [--dir <root>] */
export async function cmdShow(
  args: { pad?: string; file?: string; dir?: string; json?: boolean },
  io: IO,
): Promise<number> {
  if (!args.pad) {
    fail(io, "usage: scratch show <pad> [<file>]");
    return 2;
  }
  const root = resolveRoot(args.dir);
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  const m = pad.manifest;
  if (!args.file) {
    emitJson(io, m);
    return 0;
  }
  const wanted = toPosix(args.file);
  const entry = m.files.find((f) => f.path === args.file || f.path === wanted);
  // A linked entry's content lives at `src` (outside the pad); otherwise it's at path under the pad dir.
  const abs = entry?.src
    ? (isAbsolute(entry.src) ? entry.src : resolve(pad.dir, entry.src))
    : isAbsolute(args.file)
      ? args.file
      : join(pad.dir, args.file);
  if (!existsSync(abs)) {
    fail(io, `file not found on disk: ${abs}`);
    return 1;
  }
  const content = await Bun.file(abs).text();
  if (args.json) {
    emitJson(io, { metadata: entry ?? null, content });
    return 0;
  }
  if (entry) {
    io.out(bold(`# ${entry.title ?? entry.path}`));
    io.out(dim(`path: ${entry.path}  ·  type: ${entry.type ?? DEFAULT_TYPE}${entry.group ? "  ·  group: " + entry.group : ""}${entry.src ? "  ·  linked → " + entry.src : ""}`));
    if (entry.tags?.length) io.out(dim(`tags: ${entry.tags.map((t) => "#" + t).join(" ")}`));
    if (entry.description) io.out(dim(`desc: ${entry.description}`));
    io.out("");
  }
  io.out(content);
  return 0;
}

/** scratch comments <pad> [<file>] [--dir <root>] [--json] — read inline comments
 * with the markdown section each one anchors to, so an agent can act on them. */
export async function cmdComments(
  args: { pad?: string; file?: string; dir?: string; json?: boolean; rm?: string; related?: boolean },
  io: IO,
): Promise<number> {
  if (!args.pad) {
    fail(io, "usage: scratch comments <pad> [<file>] [--related] [--json]");
    return 2;
  }
  const { toCommentItems } = await import("./comments.ts");
  const root = resolveRoot(args.dir);
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  const m = pad.manifest;
  const pads = args.related ? await resolvePadSet(pad, root, (msg) => warn(io, msg)) : [pad];
  const multi = pads.length > 1;
  const scope = setLabel(pads);

  // --rm <id,..>: delete comments by id — how an agent closes the feedback loop
  // after acting on them. Ids are minted by the viewer (unique per pad in
  // practice), and deletion removes every occurrence of an id so a rare
  // duplicate can't survive. Unknown ids are reported and make the exit code
  // non-zero so a caller notices a stale/mistyped id even when the others were
  // removed.
  if (args.rm !== undefined) {
    if (args.json || args.file) {
      fail(io, "--rm does not combine with --file/--json");
      return 2;
    }
    const ids = new Set(args.rm.split(",").map((s) => s.trim()).filter(Boolean));
    if (!ids.size) {
      fail(io, "usage: scratch comments <pad> --rm <id>[,<id>...]");
      return 2;
    }
    const found = new Set<string>();
    for (const p of pads) {
      const before = found.size;
      for (const f of p.manifest.files) {
        if (!f.comments?.length) continue;
        f.comments = f.comments.filter((c) => {
          if (!ids.has(c.id)) return true;
          found.add(c.id);
          return false;
        });
        if (f.comments.length === 0) delete f.comments;
      }
      const n = found.size - before;
      if (n > 0) {
        await writeManifest(p.dir, p.manifest);
        ok(io, `deleted ${n} comment${n === 1 ? "" : "s"} from ${bold(p.manifest.name)}`);
      }
    }
    for (const id of ids) if (!found.has(id)) fail(io, `no comment "${id}" in ${scope}`);
    return found.size === ids.size ? 0 : 1;
  }
  // Optional file filter: exact path, glob (`*.md`, `**/x`), or case-insensitive
  // substring — whichever the arg looks like. Absent = every commented file.
  const filter = args.file ? toPosix(args.file) : null;
  const matches = (path: string) => {
    if (!filter) return true;
    if (path === filter) return true;
    if (/[*?[\]{}]/.test(filter)) return new Bun.Glob(filter).match(path);
    return path.toLowerCase().includes(filter.toLowerCase());
  };
  // Resolve content the same way `show` does (linked files live at `src`), then
  // flatten each file's comments into one agent-friendly list via the shared
  // helper (also used by the viewer's copy-comments shortcut, so output matches).
  // Files are independent → read them concurrently; the result stays in pad and
  // manifest order (Promise.all preserves it). In a set, each item names its pad.
  const items: (CommentItem & { pad?: string })[] = (
    await Promise.all(
      pads.flatMap((p) =>
        p.manifest.files
          .filter((f) => f.comments?.length && matches(f.path))
          .map(async (f) => {
            const abs = resolveEntryPath(p.dir, f);
            const source = existsSync(abs) ? await Bun.file(abs).text() : "";
            const list = toCommentItems(f.path, source, f.comments ?? []);
            return multi ? list.map((it) => ({ pad: p.manifest.name, ...it })) : list;
          }),
      ),
    )
  ).flat();

  if (args.json) {
    emitJson(io, { pad: m.name, ...(multi ? { pads: pads.map((p) => p.manifest.name) } : {}), comments: items });
    return 0;
  }

  if (items.length === 0) {
    io.out(filter ? `no comments matching "${filter}" in ${scope}` : `no comments in ${scope}`);
    return 0;
  }
  io.out(`${bold("COMMENTS")} in ${bold(scope)} ${dim(`(${items.length})`)}`);
  let lastFile = "";
  for (const it of items) {
    const fileLabel = it.pad ? `${it.pad}/${it.file}` : it.file;
    if (fileLabel !== lastFile) {
      io.out("");
      io.out(bold(fileLabel));
      lastFile = fileLabel;
    }
    const where = it.matched
      ? `${it.file}:${it.line}${it.section_heading ? " · § " + it.section_heading : ""}`
      : "orphaned — quote not found in source";
    io.out("");
    io.out(`  ${cyan("▸")} ${it.comment} ${dim(`(${it.id})`)}`);
    io.out(`    ${dim(`@ "${it.quote.length > 70 ? it.quote.slice(0, 70) + "…" : it.quote}"  [${where}]`)}`);
    if (it.context) {
      io.out(dim(`    ─ context L${it.context_lines} ─`));
      for (const ln of it.context.split("\n")) io.out(dim(`    │ ${ln}`));
    }
  }
  return 0;
}

/** scratch lint <pad> [--dir <root>] [--related] [--json] — report what is broken
 * in a pad; never changes a file. */
export async function cmdLint(
  args: { pad?: string; dir?: string; json?: boolean; related?: boolean },
  io: IO,
): Promise<number> {
  if (!args.pad) {
    fail(io, "usage: scratch lint <pad> [--dir <root>] [--related] [--json]");
    return 2;
  }
  const root = resolveRoot(args.dir);
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  const { lintPad } = await import("./lint.ts");
  const pads = args.related ? await resolvePadSet(pad, root) : [pad];
  const multi = pads.length > 1;
  const lists = await Promise.all(
    pads.map(async (p): Promise<LintProblem[]> => {
      const list = await lintPad(p, await resolveRelatedRefs(p, root), pads);
      return multi ? list.map((it) => ({ pad: p.manifest.name, ...it })) : list;
    }),
  );
  const problems = lists.flat();
  const errors = problems.length;
  const code = errors ? 1 : 0;

  if (args.json) {
    emitJson(io, {
      pad: pad.manifest.name,
      ...(multi ? { pads: pads.map((p) => p.manifest.name) } : {}),
      errors,
      problems,
    });
    return code;
  }
  if (!errors) {
    ok(io, `no problems in ${bold(setLabel(pads))}`);
    return code;
  }
  for (const p of problems) {
    io.out(`${p.pad ? p.pad + "/" : ""}${p.file}:${p.line}  ${red(p.level)}  ${p.message}`);
  }
  io.out(`${errors} error${errors === 1 ? "" : "s"} in ${bold(setLabel(pads))}`);
  return code;
}

/** scratch rm <pad> [<file>] [--dir <root>] [--force] */
export async function cmdRm(
  args: { pad?: string; file?: string; dir?: string; force?: boolean },
  io: IO,
): Promise<number> {
  if (!args.pad) {
    fail(io, "usage: scratch rm <pad> [<file>] [--force]");
    return 2;
  }
  const root = resolveRoot(args.dir);
  const pad = await resolvePad(args.pad, root);
  if (!pad) {
    fail(io, `no scratchpad "${args.pad}" found under ${root}`);
    return 1;
  }
  const m = pad.manifest;

  if (args.file) {
    const rel = toPosix(args.file);
    const idx = m.files.findIndex((f) => f.path === rel || f.path === args.file);
    if (idx < 0) {
      fail(io, `"${args.file}" is not registered in ${m.name}`);
      return 1;
    }
    m.files.splice(idx, 1);
    await writeManifest(pad.dir, m);
    ok(io, `unregistered "${bold(rel)}" from ${m.name} ${dim("(file on disk left untouched)")}`);
    return 0;
  }

  // Removing a whole pad deletes the directory — guard behind --force.
  if (!args.force) {
    fail(
      io,
      `removing pad "${m.name}" will delete ${pad.dir} and all its files.\n       re-run with --force to confirm.`,
    );
    return 1;
  }
  await fsRm(pad.dir, { recursive: true, force: true });
  ok(io, `removed scratchpad "${bold(m.name)}" ${dim(`(${pad.dir})`)}`);
  return 0;
}

/** Resolve which pad(s) a viewer command targets. Returns null after emitting an
 * error (the caller returns 1). A single pad is auto-selected; when several pads
 * exist and none is named, the user must pick one — or pass --all to merge them
 * into one combined view. */
async function selectPads(
  args: { pad?: string; all?: boolean; dir?: string },
  root: string,
  io: IO,
  verb: string,
): Promise<{ pads: Pad[]; label: string; defaultName: string } | null> {
  if (args.pad) {
    const pad = await resolvePad(args.pad, root);
    if (!pad) {
      fail(io, `no scratchpad "${args.pad}" found under ${root}`);
      return null;
    }
    const pads = await resolvePadSet(pad, root, (msg) => warn(io, msg));
    return { pads, label: setLabel(pads), defaultName: exportFileSlug(pad.manifest.name, root) };
  }
  const pads = await findPads(root);
  if (pads.length === 0) {
    fail(io, `no scratchpads found under ${root}`);
    io.err(`create one:  ${cyan("scratch new <name> --dir <parent>")}`);
    return null;
  }
  if (pads.length === 1) {
    const pad = pads[0]!;
    return { pads: [pad], label: pad.manifest.name, defaultName: exportFileSlug(pad.manifest.name, root) };
  }
  if (!args.all) {
    fail(io, `${pads.length} scratchpads found under ${root}; name one, or pass --all to view them together:`);
    for (const p of pads) {
      const rel = toPosix(relative(root, p.dir)) || ".";
      const name = /\s/.test(p.manifest.name) ? `'${p.manifest.name}'` : p.manifest.name;
      io.err(`  ${cyan(`scratch ${verb} ${name}`)}    ${dim(`(${rel})`)}`);
    }
    return null;
  }
  return { pads, label: root, defaultName: exportFileSlug(null, root) };
}

/** scratch ui [<pad>] [--dir <root>] [--all] [--browser] [--json] [--install-native] — read-only visual viewer. */
export async function cmdUi(
  args: { pad?: string; dir?: string; all?: boolean; browser?: boolean; json?: boolean; installNative?: boolean },
  io: IO,
): Promise<number> {
  const { launchViewer } = await import("./ui/launch.ts");
  const { loadConfig } = await import("./config.ts");
  const cfg = await loadConfig();
  const root = resolveRoot(args.dir);
  const sel = await selectPads(args, root, io, "ui");
  if (!sel) return 1;
  return launchViewer(sel.pads, sel.label, io, {
    title: `scratch · ${sel.label}`,
    forceBrowser: args.browser,
    managed: args.json,
    installNative: args.installNative,
    frameless: cfg.ui.frameless,
    autoReload: cfg.ui.autoReload,
  });
}

/** scratch export [<pad>] [--dir <root>] [--all] [-o/--out <file>] [--offline]
 * [--theme <id>] [--mode dark|light|system] — write self-contained HTML. */
export async function cmdExport(
  args: {
    pad?: string;
    dir?: string;
    all?: boolean;
    out?: string;
    offline?: boolean;
    theme?: string;
    mode?: string;
  },
  io: IO,
): Promise<number> {
  const { buildView, renderHtml } = await import("./ui/render.ts");
  const { loadConfig, validColorTheme, validThemeMode, THEME_MODES } = await import("./config.ts");
  // Validate and record in one pass, before any pad I/O: the key set of `overrides`
  // IS the pinned list, so the two can't drift as axes are added.
  const overrides: Partial<UiSettings> = {};
  if (args.theme !== undefined) {
    if (!validColorTheme(args.theme)) {
      const { COLOR_THEME_IDS } = await import("./ui/theme.ts");
      fail(io, `invalid --theme "${args.theme}". one of: ${COLOR_THEME_IDS.join(" ")}`);
      return 2;
    }
    overrides.colorTheme = args.theme;
  }
  if (args.mode !== undefined) {
    if (!validThemeMode(args.mode)) {
      fail(io, `invalid --mode "${args.mode}". one of: ${THEME_MODES.join(" ")}`);
      return 2;
    }
    overrides.themeMode = args.mode;
  }
  const root = resolveRoot(args.dir);
  const sel = await selectPads(args, root, io, "export");
  if (!sel) return 1;

  // File contents are embedded. Online (default): hljs/mermaid/katex load from the
  // pinned CDN (needs network, degrades gracefully). --offline: those libs are
  // inlined from the build cache so the page needs NO network (air-gapped sandbox).
  // Appearance defaults to the exporter's saved theme, which the reader's own
  // remembered choice then overrides (no host listens, so localStorage is the store).
  // --theme/--mode also PIN that axis so a published page can't be repainted.
  const view = await buildView(sel.pads, undefined, { linked: true });
  const cfg = await loadConfig();
  const ui = { ...cfg.ui, ...overrides };
  const pinned = Object.keys(overrides) as (keyof UiSettings)[];
  let html: string;
  try {
    html = await renderHtml(view, sel.label, ui, { exportMode: true, offline: args.offline, pinned });
  } catch (e) {
    if (args.offline) {
      fail(io, "offline export needs the vendor cache — run `bun run vendor` first.");
      return 1;
    }
    throw e;
  }
  const outPath = resolve(args.out ?? `${sel.defaultName}.html`);
  await Bun.write(outPath, html);
  ok(io, `exported ${bold(sel.label)} → ${cyan(outPath)}`);
  const via = args.offline ? "fully self-contained, no network" : "hljs/mermaid via CDN";
  io.out(dim(`  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB; open it in any browser (${via}).`));
  io.out(dim(`  comments added in the page persist via its Save-a-copy button.`));
  return 0;
}

/** scratch import <file.html> -o <dir> [--all] [--dry-run] [--force] — rebuild
 * pad folder(s) from an exported page. See src/import.ts for the invariant note. */
export async function cmdImport(
  args: { file?: string; out?: string; all?: boolean; dryRun?: boolean; force?: boolean },
  io: IO,
): Promise<number> {
  if (!args.file || !args.out) {
    fail(io, "usage: scratch import <file.html> -o <dir> [--all] [--dry-run] [--force]");
    return 2;
  }
  // import.ts pulls in render.ts (the island constant); keep it off the startup path.
  const { extractPads, planAll, targetState, applyPlan } = await import("./import.ts");
  const src = Bun.file(resolve(args.file));
  if (!(await src.exists())) {
    fail(io, `no such file: ${toPosix(resolve(args.file))}`);
    return 1;
  }
  let pads;
  try {
    pads = extractPads(await src.text());
  } catch (e) {
    fail(io, (e as Error).message);
    return 1;
  }
  if (pads.length === 0) {
    fail(io, "the export contains no pads.");
    return 1;
  }
  if (pads.length > 1 && !args.all) {
    fail(
      io,
      `the export holds ${pads.length} pads: ${pads.map((p) => `"${p.name}"`).join(", ")}\n` +
        "       pass --all to import each into <out>/<slug>/.",
    );
    return 1;
  }

  const plans = planAll(pads, args.out);
  const states = await Promise.all(plans.map((p) => targetState(p.dir)));
  for (const [i, state] of states.entries()) {
    if (state !== "clean" && !args.force) {
      const what = state === "pad" ? "a scratchpad already exists at" : "target is not empty:";
      fail(io, `${what} ${toPosix(plans[i]!.dir)}\n       use --force to overwrite files there.`);
      return 1;
    }
  }

  const dry = !!args.dryRun;
  let written = 0;
  let skipped = 0;
  for (const plan of plans) {
    if (!dry) await applyPlan(plan);
    ok(io, `${dry ? "would import" : "imported"} ${bold(plan.name)} → ${cyan(toPosix(plan.dir))}`);
    io.out(`  ${dim("manifest  :")} ${toPosix(manifestPath(plan.dir))} ${dim(`(${plan.manifest.files.length} entries)`)}`);
    for (const f of plan.files) {
      if (f.file) {
        written++;
        io.out(`  ${dim("write     :")} ${toPosix(f.path)}`);
      } else {
        skipped++;
        io.out(`  ${dim("skip      :")} ${toPosix(f.path)} ${dim(`— ${f.reason}`)}`);
      }
    }
  }
  io.out("");
  io.out(dim(dry ? `  ${written} file(s) to write, ${skipped} skipped; nothing touched (--dry-run).` : `  ${written} file(s) written, ${skipped} skipped.`));
  return 0;
}

/** scratch preview <file.excalidraw> [-o/--out <file|->] — render an excalidraw
 * scene to an image so an agent can peek at a drawing without opening the
 * viewer. Default: a PNG under the OS temp dir (raster — what image-reading
 * tools can look at), named by the source path's hash so re-previews overwrite
 * instead of piling up, and the pad dir is never written to. An `-o *.svg`
 * writes a self-contained SVG with the scene JSON embedded — excalidraw's own
 * `.excalidraw.svg` twin format, still editable. `-o -` prints that SVG to
 * stdout (PNG is binary; it never goes to stdout). */
export async function cmdPreview(args: { file?: string; out?: string }, io: IO): Promise<number> {
  if (!args.file) {
    fail(io, "usage: scratch preview <file.excalidraw> [-o <file.png|file.svg|->]");
    return 2;
  }
  const abs = resolve(args.file);
  if (!existsSync(abs)) {
    fail(io, `no such file: ${toPosix(abs)}`);
    return 1;
  }
  const text = await Bun.file(abs).text();
  const wantSvg = args.out === "-" || (args.out ?? "").toLowerCase().endsWith(".svg");
  try {
    const { renderExcalidrawPng, renderExcalidrawSvg } = await import("./excalidraw.ts");
    const bytes = wantSvg
      ? await renderExcalidrawSvg(text, { embedScene: true })
      : await renderExcalidrawPng(text);
    if (args.out === "-") {
      io.out(bytes as string);
      return 0;
    }
    let outPath: string;
    if (args.out) {
      outPath = resolve(args.out);
    } else {
      const id = new Bun.CryptoHasher("sha1").update(abs).digest("hex").slice(0, 8);
      const name = basename(abs).replace(/\.excalidraw$/i, "");
      outPath = join(tmpdir(), "scratch-preview", `${slugify(name)}-${id}.png`);
    }
    await Bun.write(outPath, bytes);
    ok(io, `rendered ${bold(toPosix(abs))} → ${cyan(toPosix(outPath))}`);
    if (wantSvg) io.out(dim(`  self-contained SVG with the scene embedded — still editable in Excalidraw.`));
  } catch (e) {
    fail(io, `cannot render ${toPosix(abs)}: ${(e as Error).message}`);
    return 1;
  }
  return 0;
}
