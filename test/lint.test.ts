// scratch lint: each rule, the link forms it must follow or leave alone, and the
// CLI output.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import type { IO } from "../src/commands.ts";
import { MANIFEST_NAME } from "../src/manifest.ts";

let root: string;
let log: string[];
let errs: string[];
const io: IO = { out: (s) => log.push(s), err: (s) => errs.push(s) };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "scratch-lint-"));
  log = [];
  errs = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const put = async (path: string, content: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
};

async function makePad(name: string, files: Record<string, string>, manifest: Record<string, unknown> = {}) {
  for (const [path, content] of Object.entries(files)) await put(`${name}/${path}`, content);
  const entries = Object.keys(files).map((path) => ({ path }));
  await put(`${name}/${MANIFEST_NAME}`, JSON.stringify({ version: 1, name, files: entries, ...manifest }, null, 2));
}

async function lint(name = "p", ...flags: string[]) {
  log = [];
  const code = await run(["lint", name, "--dir", root, "--json", ...flags], io);
  const out = JSON.parse(log.join("\n"));
  const found = out.problems.map((p: any) => `${p.pad ? p.pad + "/" : ""}${p.file}:${p.line} ${p.rule}`) as string[];
  return { code, out, found };
}

describe("links", () => {
  test("reports links, images and html embeds whose file does not exist", async () => {
    await makePad("p", {
      "a.md": "# A\n\n[ok](b.md) [bad](gone.md)\n![ok](d.html) ![bad](x.png)\n- ![bad](x.html)\n\n| a | b |\n|---|---|\n| 1 | [bad](t.md) |\n",
      "b.md": "# B\n",
      "d.html": "<p>hi</p>",
    });
    const { code, found } = await lint();
    expect(code).toBe(1);
    expect(found).toEqual(["a.md:3 broken-link", "a.md:4 broken-link", "a.md:5 broken-link", "a.md:9 broken-link"]);
  });

  test("leaves web addresses, code and comments alone", async () => {
    await makePad("p", {
      "a.md": [
        "[w](https://x.dev/a#b) ![w](https://x.dev/i.png) [m](mailto:a@b.c) <https://x.dev> www.x.dev",
        "`[x](no.md)` and ``[x](no.md) ` `` and `[[no]]`",
        "```md", "[x](no.md)", "```",
        "~~~", "[x](no.md)", "~~~",
        '```ts title="x"', "[x](no.md)", "```",
        "````md", "```", "[x](no.md)", "```", "````",
        "<!-- [x](no.md) -->",
      ].join("\r\n"),
    });
    expect((await lint()).found).toEqual([]);
  });

  test("accepts titles, angle brackets, encoded names, folders and paths outside the pad", async () => {
    await put("out.md", "# Out\n");
    await makePad("p", {
      "a.md": '[t](b.md "T") [h](c.md#h "T") [e](my%20note.md) [s](my note.md) [s](<my note.md>) [d](sub) [o](../out.md#out)\n![i](i.svg#dark) ![i](i.svg "T")\n',
      "b.md": "",
      "c.md": "# H\n",
      "my note.md": "",
      "i.svg": "<svg/>",
      "sub/c.md": "",
    });
    expect((await lint()).found).toEqual([]);
  });

  test("follows the viewer's path rules: pad-root links and a match on the end of a path", async () => {
    await makePad("p", { "sub/a.md": "[r](/b.md) [e](c.md)\n", "b.md": "", "deep/sub/c.md": "" });
    expect((await lint()).found).toEqual([]);
  });

  test("wikilinks resolve by name or title among registered files", async () => {
    await makePad(
      "p",
      { "a.md": "[[b]] [[The B|x]]\n[[nope]]\n", "b.md": "" },
      { files: [{ path: "a.md" }, { path: "b.md", title: "The B" }] },
    );
    expect((await lint()).found).toEqual(["a.md:2 broken-link"]);
  });

  test("reads unregistered notes, but not another pad nested in the folder", async () => {
    await makePad("p", { "a.md": "" }, { files: [] });
    await put("p/sub/un.md", "\n[x](gone.md)\n");
    await makePad("p/inner", { "n.md": "[x](gone.md)\n" });
    expect((await lint()).found).toEqual(["sub/un.md:2 broken-link"]);
  });
});

describe("headings", () => {
  test("uses the viewer's slugs, including repeats, in the same note and others", async () => {
    await makePad("p", {
      "a.md": "# Plan — `v2` & [more](b.md)\n## Dup\n## Dup\n[1](#plan--v2--more) [2](#dup-1) [3](b.md#why-not)\n[4](#dup-2)\n[5](b.md#nope)\n",
      "b.md": "## Why *not*?\n```\n# nope\n```\n",
    });
    const { found, out } = await lint();
    expect(found).toEqual(["a.md:5 missing-heading", "a.md:6 missing-heading"]);
    expect(out.problems[1].message).toBe('no heading "#nope" in b.md');
  });

  test("does not check a fragment of a file that is not markdown", async () => {
    await makePad("p", { "a.md": "[x](c.ts#L3) [y](#)\n", "c.ts": "" });
    expect((await lint()).found).toEqual([]);
  });
});

describe("manifest", () => {
  test("reports registered and linked files that are missing, on the entry's line", async () => {
    await makePad("p", {}, { files: [{ path: "gone.md" }, { path: "l.md", src: "../no.md" }] });
    const { found, out } = await lint();
    expect(found).toEqual([`${MANIFEST_NAME}:6 missing-file`, `${MANIFEST_NAME}:9 missing-file`]);
    expect(out.problems[1].message).toContain("../no.md");
  });

  test("resolves the links of a linked note from where the note is", async () => {
    await put("ext/n.md", "[ok](m.md) [bad](a.md2)\n");
    await put("ext/m.md", "");
    await makePad("p", {}, { files: [{ path: "n.md", src: "../ext/n.md" }] });
    expect((await lint()).found).toEqual(["n.md:1 broken-link"]);
  });

  test("reports related entries that do not resolve or name no pad", async () => {
    await makePad("q", {});
    await makePad("p", {}, { related: ["q", "nope", { pad: "../zip" }, { rel: "x" }] });
    const { found } = await lint();
    expect(found).toHaveLength(3);
    expect(new Set(found.map((f) => f.split(" ")[1]))).toEqual(new Set(["unresolved-related"]));
  });

  test("--related covers the set and names the pad of each problem", async () => {
    await makePad("q", { "n.md": "# N\n[x](gone.md)\n" });
    await makePad("p", { "a.md": "[1](../q/n.md#n)\n[2](../q/n.md#no)\n" }, { related: ["q"] });
    expect((await lint()).found).toEqual(["a.md:2 missing-heading"]);
    const { found, out } = await lint("p", "--related");
    expect(found).toEqual(["p/a.md:2 missing-heading", "q/n.md:2 broken-link"]);
    expect(out.pads).toEqual(["p", "q"]);
  });
});

describe("output", () => {
  test("text: one line per problem and a count; one line when clean; files untouched", async () => {
    await makePad("p", { "a.md": "[x](gone.md)\n" });
    const before = await readFile(join(root, "p", MANIFEST_NAME), "utf8");
    expect(await run(["lint", "p", "--dir", root], io)).toBe(1);
    expect(log).toEqual(['a.md:1  error  link to "gone.md": file does not exist', "1 error in p"]);
    expect(await readFile(join(root, "p", MANIFEST_NAME), "utf8")).toBe(before);
    await makePad("p", { "a.md": "" });
    log = [];
    expect(await run(["lint", "p", "--dir", root], io)).toBe(0);
    expect(log).toEqual(["✓ no problems in p"]);
  });

  test("usage and unknown pad", async () => {
    expect(await run(["lint"], io)).toBe(2);
    expect(await run(["lint", "zip", "--dir", root], io)).toBe(1);
  });
});
