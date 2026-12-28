// The native window's fallback to the browser viewer, against a fake glimpse window.

import { afterAll, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { IO } from "../src/commands.ts";
import type { Reloader } from "../src/ui/reload.ts";

class FakeWindow extends EventEmitter {
  html: string[] = [];
  files: string[] = [];
  setHTML(h: string) {
    this.html.push(h);
  }
  loadFile(p: string) {
    this.files.push(p);
  }
  send() {}
  closes = 0;
  close() {
    this.closes++;
    this.emit("closed");
  }
}

let win: FakeWindow;
let opened: () => void;
mock.module("glimpseui", () => ({
  open: () => {
    win = new FakeWindow();
    opened();
    return win;
  },
}));
const { tryGlimpse } = await import("../src/ui/launch.ts");

const hostPath = process.env.GLIMPSE_BINARY_PATH;
process.env.GLIMPSE_BINARY_PATH = "fake";
afterAll(() => {
  if (hostPath === undefined) delete process.env.GLIMPSE_BINARY_PATH;
  else process.env.GLIMPSE_BINARY_PATH = hostPath;
});

async function openWindow(html = "<p>x</p>", startTimeoutMs?: number) {
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) } as IO;
  const open = new Promise<void>((r) => (opened = r));
  const shown = tryGlimpse(html, "t", io, {} as Reloader, true, false, {} as any, false, startTimeoutMs);
  await open;
  return { shown, said: () => lines.join("\n") };
}

test("a window that closes after its page loaded is a normal exit", async () => {
  const { shown } = await openWindow();
  win.emit("ready");
  win.emit("ready");
  win.emit("closed");
  expect(await shown).toBe(true);
  expect(win.html).toEqual(["<p>x</p>"]);
});

test("a window closed once its page has sent a message is a normal exit", async () => {
  const { shown } = await openWindow();
  win.emit("ready");
  win.emit("message", {});
  win.emit("closed");
  expect(await shown).toBe(true);
});

test("a window that goes away before its page loads falls back to the browser", async () => {
  const { shown, said } = await openWindow();
  win.emit("ready");
  win.emit("closed");
  expect(await shown).toBe(false);
  expect(said()).toContain("closed before the page loaded");
});

test("a window that reports an error falls back to the browser", async () => {
  const { shown, said } = await openWindow();
  win.emit("error", new Error("spawn failed"));
  expect(await shown).toBe(false);
  expect(win.closes).toBe(1);
  expect(said()).toContain("spawn failed");
});

test("a window that never starts falls back to the browser", async () => {
  const { shown, said } = await openWindow("<p>x</p>", 10);
  expect(await shown).toBe(false);
  expect(said()).toContain("did not start");
  expect(win.closes).toBe(1);
});

test("the start limit does not close a window that started", async () => {
  const { shown } = await openWindow("<p>x</p>", 10);
  win.emit("ready");
  await Bun.sleep(30);
  expect(win.closes).toBe(0);
  win.emit("ready");
  win.emit("closed");
  expect(await shown).toBe(true);
});

test("a page that cannot be handed to the window falls back to the browser", async () => {
  const { shown, said } = await openWindow();
  win.setHTML = () => {
    throw new Error("no pipe");
  };
  win.emit("ready");
  expect(await shown).toBe(false);
  expect(said()).toContain("no pipe");
});

test("a page over the WebView2 limit loads from a file, removed on close", async () => {
  const { shown } = await openWindow("a".repeat(1_800_000));
  win.emit("ready");
  while (!win.files.length) await Bun.sleep(5);
  expect(win.html).toEqual([]);
  expect(existsSync(win.files[0]!)).toBe(true);
  win.emit("ready");
  win.emit("closed");
  expect(await shown).toBe(true);
  while (existsSync(win.files[0]!)) await Bun.sleep(5);
});
