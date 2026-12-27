#!/usr/bin/env bun
// scratch — CLI-first tool for organizing agent knowledge into
// scratchpads (a folder + scratchpad.json manifest). Thin layer over the FS.

import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { bold, cyan, dim, red } from "./colors.ts";
import { cmdAdd, cmdComments, cmdExport, cmdImport, cmdLint, cmdLs, cmdNew, cmdPreview, cmdRm, cmdShow, cmdUi, defaultIO, type IO } from "./commands.ts";

// A function, not a const: styling is decided per call (TTY/NO_COLOR), so it
// must not be baked in at import time.
const help = () => `${bold("scratch")} — organize agent knowledge into scratchpads (folder + manifest)

${bold("USAGE")}
  ${cyan("scratch new")} <name> ${dim("--dir <parent> [--id <id>] [--force]")}
      Create <parent>/<slug>/ + manifest, then print an onboarding prompt.
      --dir is REQUIRED — placement is always deliberate (no assumed location).

  ${cyan("scratch add")} <pad> <file> ${dim("[--title ..] [--desc ..] [--tag a,b] [--type note] [--group ..]")}
      Register an already-present file into the pad's manifest with metadata.
      --group <name> places the file under a named group header in the viewer.
      The CLI never copies/moves/authors content — you write the file, it tracks it.
      --link <file> [--as <label>]
          Link an EXTERNAL file (outside the pad) by reference. Its content stays
          where it is; --as sets the label shown in the pad (default: basename).

  ${cyan("scratch ls")} [<pad>] ${dim("[--dir <root>] [--json]")}
      No <pad>: list pads found under root.  With <pad>: list its registered files.
      --json  machine-readable output (relative paths only). No pad: {root, pads:[{name,rel,files}]};
              with pad: {name, id, rel, files:[<entry>]}.

  ${cyan("scratch show")} <pad> [<file>] ${dim("[--dir <root>] [--json]")}
      No <file>: print the manifest.  With <file>: print metadata + file content.
      --json  with <file>: emit {metadata, content} (metadata null if unregistered).

  ${cyan("scratch comments")} <pad> ${dim("[--file <filter>] [--dir <root>] [--related] [--json] [--rm <id,..>]")}
      List inline comments with the markdown block each one anchors to, so an
      agent can read and act on viewer feedback. --file narrows to files by
      exact path, glob (*.md), or substring; omit it for all commented files.
      --json  emit {pad, comments:[{id, file, comment, quote, line, section_heading,
              context, context_lines, matched}]} — one flat, self-contained list.
      --related  cover the pad's set (see PAD SETS); each comment carries "pad",
              and --json adds pads:[<name>].
      --rm <id,..>  delete comments by id (comma-separated) after acting on them —
              the close of the feedback loop. Ids come from the --json output.

  ${cyan("scratch lint")} <pad> ${dim("[--dir <root>] [--related] [--json]")}
      Report what is broken in a pad: links to missing files, #heading links with no
      such heading, registered files missing on disk, and "related" entries that do
      not resolve. Reads every markdown note, registered or not; changes nothing.
      Exits 1 when there is an error, 0 when there is none.
      --related  cover the pad's set (see PAD SETS); each problem carries "pad".
      --json  emit {pad, errors, problems:[{level, rule, file, line, message}]}.

  ${cyan("scratch rm")} <pad> [<file>] ${dim("[--dir <root>] [--force]")}
      With <file>: unregister it (file on disk untouched).
      Without <file>: delete the whole pad dir (requires --force).

  ${cyan("scratch ui")} [<pad>] ${dim("[--dir <root>] [--all] [--browser] [--json] [--install-native]")}
      Open the read-only visual viewer — glimpse native window by default, falling
      back to a browser+local-server when the native host isn't built.
      --browser           force the browser path.
      --json              for a parent process: serve the browser viewer, print one
                          line {url, port, token, pid, pads}, exit when stdin closes.
      --install-native    build the native host on demand (needs the .NET 8 SDK).
      With multiple pads under root, name one or pass --all to view them together.
      A named pad opens with its set (see PAD SETS).

  ${cyan("scratch export")} [<pad>] ${dim("[--dir <root>] [--all] [-o <file>] [--offline] [--theme <id>] [--mode <m>]")}
      Write the viewer to a single HTML file (file contents embedded; hljs/mermaid
      load from CDN), openable in any browser. Default out: <pad-name>.html.
      --offline           inline hljs/mermaid/katex (no CDN) for air-gapped use.
      --theme <id>        color theme for the exported page (pass a bad id to list them).
      --mode <m>          dark | light | system.
      Without --theme/--mode the export uses your saved config and the reader's own
      remembered choice still wins; passing either pins it for every reader.
      With multiple pads under root, name one or pass --all to merge them.
      A named pad exports with its set (see PAD SETS).

  ${cyan("scratch import")} <file.html> ${dim("-o <dir> [--all] [--dry-run] [--force]")}
      Rebuild pad folder(s) from a \`scratch export\` page: embedded file contents
      are written back and scratchpad.json is regenerated from the embedded metadata.
      Files the export could not embed (too large, binary, linked) are listed as
      skipped but keep their manifest entry.
      --all       the page holds several pads: import each into <dir>/<pad-folder>/.
      --dry-run   print what would be written; touch nothing.
      --force     write into a non-empty dir or over an existing pad.

  ${cyan("scratch preview")} <file.excalidraw> ${dim("[-o <file.png|file.svg|->]")}
      Render an Excalidraw scene to an image so it can be inspected without the
      viewer. Default out: a PNG under the OS temp dir (path is printed; named
      by the source path's hash so re-previews overwrite — the pad dir is never
      touched). -o <file>.svg writes a self-contained SVG with the scene JSON
      embedded (excalidraw's .excalidraw.svg twin — still editable);
      -o - prints that SVG to stdout.

${bold("ADDRESSING")}
  A pad is a folder containing scratchpad.json; its path is its identity.
  Pads are referenced by name (resolved within the root) or by an explicit path.
  Root = --dir, else $SCRATCH_DIR, else current directory.

${bold("PAD SETS")}
  "related": ["other-pad", {"pad": "../x", "rel": "feeds"}] in scratchpad.json
  links pads. A name resolves among the pad's siblings, then under root; a path
  is relative to the pad. ui, export, comments --related and lint --related on a
  pad cover the pad, the pads it lists, and the pads that list it — one level, each pad once.

  ${cyan("-h, --help")}        Show this help.
  ${cyan("-v, --version")}     Show version.`;

const FLAG_SPEC = {
  dir: { type: "string" as const },
  id: { type: "string" as const },
  title: { type: "string" as const },
  desc: { type: "string" as const },
  tag: { type: "string" as const },
  type: { type: "string" as const },
  group: { type: "string" as const },
  file: { type: "string" as const },
  link: { type: "boolean" as const },
  as: { type: "string" as const },
  force: { type: "boolean" as const },
  rm: { type: "string" as const },
  all: { type: "boolean" as const },
  related: { type: "boolean" as const },
  json: { type: "boolean" as const },
  browser: { type: "boolean" as const },
  offline: { type: "boolean" as const },
  theme: { type: "string" as const },
  mode: { type: "string" as const },
  "install-native": { type: "boolean" as const },
  "dry-run": { type: "boolean" as const },
  out: { type: "string" as const, short: "o" },
  help: { type: "boolean" as const, short: "h" },
  version: { type: "boolean" as const, short: "v" },
};

export async function run(argv: string[], io: IO = defaultIO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof FLAG_SPEC; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: FLAG_SPEC, allowPositionals: true, strict: true });
  } catch (e) {
    io.err(`${red("error:")} ${(e as Error).message}`);
    return 2;
  }
  const { values: v, positionals } = parsed;

  if (v.version) {
    io.out(`scratch ${pkg.version}`);
    return 0;
  }
  const [cmd, ...rest] = positionals;
  if (!cmd || v.help) {
    io.out(help());
    return cmd ? 0 : v.help ? 0 : 0;
  }

  switch (cmd) {
    case "new":
      return cmdNew({ name: rest[0], dir: v.dir, id: v.id, force: v.force }, io);
    case "add":
      return cmdAdd(
        { pad: rest[0], file: rest[1], dir: v.dir, title: v.title, desc: v.desc, tag: v.tag, type: v.type, group: v.group, link: v.link, as: v.as },
        io,
      );
    case "ls":
      return cmdLs({ pad: rest[0], dir: v.dir, json: v.json }, io);
    case "show":
      return cmdShow({ pad: rest[0], file: rest[1], dir: v.dir, json: v.json }, io);
    case "comments":
      return cmdComments({ pad: rest[0], file: v.file, dir: v.dir, json: v.json, rm: v.rm, related: v.related }, io);
    case "lint":
      return cmdLint({ pad: rest[0], dir: v.dir, json: v.json, related: v.related }, io);
    case "rm":
      return cmdRm({ pad: rest[0], file: rest[1], dir: v.dir, force: v.force }, io);
    case "ui":
      return cmdUi(
        { pad: rest[0], dir: v.dir, all: v.all, browser: v.browser, json: v.json, installNative: v["install-native"] },
        io,
      );
    case "export":
      return cmdExport(
        { pad: rest[0], dir: v.dir, all: v.all, out: v.out, offline: v.offline, theme: v.theme, mode: v.mode },
        io,
      );
    case "import":
      return cmdImport({ file: rest[0], out: v.out, all: v.all, dryRun: v["dry-run"], force: v.force }, io);
    case "preview":
      return cmdPreview({ file: rest[0], out: v.out }, io);
    default:
      io.err(`${red("error:")} unknown command "${cmd}". run \`scratch --help\`.`);
      return 2;
  }
}

if (import.meta.main) {
  // Top-level await (not fire-and-forget .then): in a `bun build --compile`
  // standalone, top-level evaluation finishing lets Bun exit BEFORE the async
  // chain reaches Bun.serve / the glimpse host — so `ui` died silently. Awaiting
  // keeps the entry module pending while the long-running viewer holds the loop.
  process.exitCode = await run(process.argv.slice(2));
}
