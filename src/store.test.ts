import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Exchange } from "./store";
import { ConfigError } from "./errors";

const tempDir = () => mkdtemp(join(tmpdir(), "csv-prompt-store-"));

const exchange = (body: string): Exchange => ({
  request: '{"body":null,"method":"GET","url":"https://api.example.com/x"}',
  response: { status: 200, headers: { "content-type": "application/json" }, body },
  fetchedAt: "2026-12-02T10:00:00.000Z",
  elapsedMs: 42,
});

test("keeps exchanges across runs, and a put replaces what's under the key", async () => {
  const path = join(await tempDir(), "store.sqlite");
  const first = openStore(path);
  expect(first.get("k")).toBeUndefined();
  first.put("k", exchange('{"n":1}'));
  first.close();

  const second = openStore(path);
  expect(second.get("k")).toEqual(exchange('{"n":1}'));
  second.put("k", exchange('{"n":2}'));
  expect(second.get("k")?.response.body).toBe('{"n":2}');
  second.close();
});

test("a new store is private to its owner, and a directory made for it ignores itself in git", async () => {
  const root = await tempDir();
  const path = join(root, ".csv-prompt", "store.sqlite");
  openStore(path).close();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, ".csv-prompt")).mode & 0o777).toBe(0o700);
  expect(await Bun.file(join(root, ".csv-prompt", ".gitignore")).text()).toBe("*\n");

  const flat = join(root, "flat.sqlite");
  openStore(flat).close();
  expect(existsSync(join(root, ".gitignore"))).toBe(false);
});

test("without create, a missing store reads as empty and leaves no file behind", async () => {
  const path = join(await tempDir(), "missing", "store.sqlite");
  const store = openStore(path, { create: false });
  expect(store.get("k")).toBeUndefined();
  store.close();
  expect(existsSync(path)).toBe(false);
});

test("runs in parallel can share a store", async () => {
  const path = join(await tempDir(), "store.sqlite");
  const a = openStore(path);
  const b = openStore(path);
  a.put("a", exchange("1"));
  b.put("b", exchange("2"));
  expect(a.get("b")?.response.body).toBe("2");
  expect(b.get("a")?.response.body).toBe("1");
  a.close();
  b.close();
});

test("refuses a store written by a newer version", async () => {
  const path = join(await tempDir(), "store.sqlite");
  const db = new Database(path);
  db.exec("PRAGMA user_version = 99");
  db.close();
  expect(() => openStore(path)).toThrow(ConfigError);
  expect(() => openStore(path)).toThrow("newer csv-prompt");
});

test("a file that isn't a store is a usage error, not a crash", async () => {
  const path = join(await tempDir(), "notes.txt");
  await Bun.write(path, "these are not the bytes you're looking for".repeat(100));
  expect(() => openStore(path)).toThrow(ConfigError);
});
