/**
 * The response store: each request that got a usable response, and the response,
 * keyed by the request's fingerprint. It's the run's memory: a request already in
 * the store is never sent again, and every output column is derived from it.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HttpResponse } from "./step";
import { ConfigError } from "./errors";

export interface Exchange {
  /** The request's identity: canonical JSON of its method, URL and body. Headers are never stored. */
  readonly request: string;
  readonly response: HttpResponse;
  /** When the response arrived, ISO 8601. */
  readonly fetchedAt: string;
  readonly elapsedMs: number;
}

export interface Store {
  get(key: string): Exchange | undefined;
  /** Add an exchange, replacing any stored under the same key. */
  put(key: string, exchange: Exchange): void;
  close(): void;
}

/** Schema version, kept in `PRAGMA user_version`. */
const VERSION = 1;

/**
 * Open the store at `path`, creating it (and its directory) unless `create` is false,
 * in which case a store that doesn't exist yet opens empty and stays that way.
 * SQLite in WAL mode with a busy timeout, so runs in parallel can share it.
 */
export function openStore(path: string, { create = true } = {}): Store {
  if (!existsSync(path)) {
    if (!create) return empty;
    const created = mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // A directory made for the store keeps itself out of version control.
    if (created) writeFileSync(join(created, ".gitignore"), "*\n");
    // Responses can hold personal data: owner-only. SQLite gives its -wal and -shm files the same mode.
    closeSync(openSync(path, "a", 0o600));
  }

  let db: Database;
  try {
    db = new Database(path, { strict: true });
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    migrate(db, path);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Can't open the response store ${path}: ${(error as Error).message}`);
  }

  const select = db.query<StoredRow, [string]>(
    "SELECT request, status, headers, body, fetched_at, elapsed_ms FROM exchanges WHERE key = ?"
  );
  const upsert = db.query(
    `INSERT INTO exchanges (key, request, status, headers, body, fetched_at, elapsed_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET request = excluded.request, status = excluded.status, headers = excluded.headers,
       body = excluded.body, fetched_at = excluded.fetched_at, elapsed_ms = excluded.elapsed_ms`
  );
  return {
    get(key) {
      const row = select.get(key);
      if (!row) return undefined;
      return {
        request: row.request,
        response: { status: row.status, headers: JSON.parse(row.headers), body: row.body },
        fetchedAt: row.fetched_at,
        elapsedMs: row.elapsed_ms,
      };
    },
    put(key, { request, response, fetchedAt, elapsedMs }) {
      upsert.run(key, request, response.status, JSON.stringify(response.headers), response.body, fetchedAt, elapsedMs);
    },
    close() {
      db.close();
    },
  };
}

interface StoredRow {
  request: string;
  status: number;
  headers: string;
  body: string;
  fetched_at: string;
  elapsed_ms: number;
}

const empty: Store = {
  get: () => undefined,
  put: () => {
    throw new Error("This store is read-only");
  },
  close: () => {},
};

function migrate(db: Database, path: string): void {
  const version = () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version() === VERSION) return;
  // IMMEDIATE takes the write lock first, so two runs opening a new store don't both create it.
  db.exec("BEGIN IMMEDIATE");
  try {
    const found = version();
    if (found > VERSION) {
      throw new ConfigError(`${path} was written by a newer csv-prompt (store version ${found}); upgrade csv-prompt or use another --store`);
    }
    if (found < 1) {
      db.exec(`CREATE TABLE exchanges (
        key TEXT PRIMARY KEY,
        request TEXT NOT NULL,
        status INTEGER NOT NULL,
        headers TEXT NOT NULL,
        body TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        elapsed_ms INTEGER NOT NULL
      ) STRICT`);
    }
    db.exec(`PRAGMA user_version = ${VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
