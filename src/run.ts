/**
 * The engine. A run has four stages:
 * 1. plan: build each row's request and fingerprint it; identical requests are sent once.
 * 2. acquire: send the requests the store doesn't have yet, retrying per the transport's
 *    policy, and store each usable response as it arrives.
 * 3. derive: every output column is extracted from a stored response. Nothing else feeds it,
 *    so a rerun gives the same output, and a changed extraction needs no requests.
 * 4. compose: the output table, in input order, with `_error` last.
 */
import PQueue from "p-queue";
import { setTimeout as sleep } from "node:timers/promises";
import { cell, type HttpRequest, type HttpResponse, type Row, type Step, type Usage } from "./step";
import type { Table } from "./table";
import type { Store } from "./store";
import { fingerprint } from "./fingerprint";
import { send, classify, backoffMs } from "./transport";
import { ConfigError, HttpError, InvalidResponse, TransportError } from "./errors";

/** Why a row has no output, or "" if it has. Rows that failed in an earlier step pass through unsent. */
export const ERROR_COLUMN = "_error";

export interface RunOptions {
  readonly concurrency: number;
  /** Requests started per second, retries included. */
  readonly rate: number;
  /** Attempts after the first. */
  readonly retries: number;
  readonly timeoutMs: number;
  /** Send every request again, even if a response is stored. */
  readonly refresh?: boolean;
  /** Plan only: send nothing and store nothing. */
  readonly dryRun?: boolean;
  /** Start no more requests; requests in flight finish and are stored, since they're already paid for. */
  readonly stop?: AbortSignal;
  /** Cancel requests in flight too. */
  readonly abort?: AbortSignal;
  readonly onProgress?: (progress: Progress) => void;
}

export interface Progress {
  readonly settled: number;
  readonly total: number;
  readonly failed: number;
}

export interface Report {
  readonly output: Table;
  /** Distinct requests, and how they were resolved. */
  readonly requests: {
    readonly unique: number;
    readonly stored: number;
    readonly sent: number;
    readonly attempts: number;
    readonly failed: number;
  };
  /** The first requests sent, or to be sent in a dry run. */
  readonly preview: readonly HttpRequest[];
  /** Rows per error message. */
  readonly errors: ReadonlyMap<string, number>;
  /** Rows with a response. */
  readonly answered: number;
  /** Per output column: rows whose response didn't have it. */
  readonly missing: ReadonlyMap<string, number>;
  /** Metered usage of the responses received in this run, usable or not. */
  readonly usage: RunUsage;
  /** Why the run ended early, if something other than an interrupt ended it. */
  readonly stopped?: string;
  readonly interrupted: boolean;
}

export interface RunUsage extends Omit<Usage, "model"> {
  /** The models that answered. */
  readonly models: readonly string[];
}

type Plan = { readonly error: string } | { readonly key: string };
type Outcome<P> = { readonly payload: P } | { readonly error: string };

export async function run<P>(input: Table, step: Step<P>, store: Store, options: RunOptions): Promise<Report> {
  check(input, step);

  // 1. Plan.
  const plans: Plan[] = [];
  const requests = new Map<string, { readonly req: HttpRequest; readonly identity: string }>();
  for (const row of input.rows) {
    const upstream = row[ERROR_COLUMN];
    if (upstream) {
      plans.push({ error: upstream });
      continue;
    }
    try {
      const req = step.request(row);
      const { key, identity } = fingerprint(req);
      if (!requests.has(key)) requests.set(key, { req, identity });
      plans.push({ key });
    } catch (error) {
      plans.push({ error: message(error) });
    }
  }

  // A stored response counts only if it's still usable.
  const outcomes = new Map<string, Outcome<P>>();
  if (!options.refresh) {
    for (const key of requests.keys()) {
      const exchange = store.get(key);
      if (!exchange) continue;
      try {
        outcomes.set(key, { payload: step.decode(exchange.response) });
      } catch {
        // Decoding changed since it was stored: ask again.
      }
    }
  }
  const stored = outcomes.size;
  const toSend = [...requests.keys()].filter((key) => !outcomes.has(key));

  // 2. Acquire.
  const usage = { input: 0, output: 0, cost: undefined as number | undefined };
  const models = new Set<string>();
  const tally = { sent: 0, attempts: 0, failed: 0 };
  let stopped: string | undefined;
  if (!options.dryRun && toSend.length > 0) {
    const halt = new AbortController();
    const stopSignals = [halt.signal, options.stop, options.abort].filter((s) => s !== undefined);
    const stop = AbortSignal.any(stopSignals);
    const queue = new PQueue({ concurrency: options.concurrency, intervalCap: options.rate, interval: 1000, strict: true });

    // Throttling (429, 503) pauses every request, not just the one that was told to wait.
    let resumeAt = 0;
    let resume: ReturnType<typeof setTimeout> | undefined;
    const throttle = (ms: number) => {
      if (Date.now() + ms <= resumeAt) return;
      resumeAt = Date.now() + ms;
      queue.pause();
      clearTimeout(resume);
      resume = setTimeout(() => queue.start(), ms);
    };
    stop.addEventListener("abort", () => clearTimeout(resume));

    /**
     * Queue an attempt. Stopping takes it off the queue if it hasn't started; once
     * started, it runs to the end. (p-queue's own `signal` would also abandon running
     * attempts, dropping responses that are already paid for.)
     */
    const attempt = <T>(fn: () => Promise<T>): Promise<T> => {
      let started = false;
      const unstarted = new AbortController();
      const onStop = () => started || unstarted.abort();
      stop.addEventListener("abort", onStop, { once: true });
      return queue
        .add(() => ((started = true), fn()), { signal: unstarted.signal })
        .finally(() => stop.removeEventListener("abort", onStop));
    };

    const record = (res: HttpResponse) => {
      let u: Usage | undefined;
      try {
        u = step.usage?.(res);
      } catch {
        return; // decode reports what's wrong with the response
      }
      if (!u) return;
      usage.input += u.input;
      usage.output += u.output;
      if (u.cost !== undefined) usage.cost = (usage.cost ?? 0) + u.cost;
      if (u.model) models.add(u.model);
    };

    const acquire = async (key: string): Promise<Outcome<P> | undefined> => {
      const { req, identity } = requests.get(key)!;
      for (let retry = 0; !stop.aborted; retry++) {
        try {
          const { res, elapsedMs } = await attempt(async () => {
            tally.attempts++;
            if (retry === 0) tally.sent++;
            const started = performance.now();
            const res = await send(req, { timeoutMs: options.timeoutMs, signal: options.abort });
            return { res, elapsedMs: Math.round(performance.now() - started) };
          });
          record(res);
          const payload = step.decode(res);
          store.put(key, { request: identity, response: res, fetchedAt: new Date().toISOString(), elapsedMs });
          return { payload };
        } catch (error) {
          // Taken off the queue, or cancelled in flight: not an answer from the server.
          if (stop.aborted && !fromServer(error)) return undefined;
          const verdict = classify(error, step.idempotent);
          if (verdict.kind === "stop") {
            stopped ??= verdict.reason;
            halt.abort();
          }
          if (verdict.kind !== "retry" || retry >= options.retries || stop.aborted) return { error: message(error) };
          const wait = verdict.afterMs ?? backoffMs(retry);
          if (verdict.throttled) throttle(wait);
          else if (!(await sleep(wait, true, { signal: stop }).catch(() => false))) return undefined;
        }
      }
      return undefined;
    };

    let settled = 0;
    await Promise.all(
      toSend.map(async (key) => {
        const outcome = await acquire(key);
        if (outcome) outcomes.set(key, outcome);
        if (outcome && "error" in outcome) tally.failed++;
        options.onProgress?.({ settled: ++settled, total: toSend.length, failed: tally.failed });
      })
    );
    clearTimeout(resume);
  }

  // 3. Derive, and 4. compose.
  const interrupted = Boolean(options.stop?.aborted || options.abort?.aborted);
  const unsent = stopped ? `Not sent: ${stopped}` : interrupted ? "Interrupted" : "Not sent";
  const errors = new Map<string, number>();
  const missing = new Map(step.columns.map((c) => [c, 0]));
  let answered = 0;
  const rows = input.rows.map((row, i): Row => {
    const out: Record<string, string> = { ...row };
    for (const column of step.columns) out[column] = "";
    const plan = plans[i]!;
    const outcome = "key" in plan ? (outcomes.get(plan.key) ?? { error: unsent }) : plan;
    let error = "error" in outcome ? outcome.error : "";
    if ("payload" in outcome) {
      try {
        const values = step.extract(outcome.payload);
        answered++;
        for (const column of step.columns) {
          const value = values[column];
          if (value === undefined) missing.set(column, missing.get(column)! + 1);
          out[column] = cell(value);
        }
      } catch (e) {
        error = message(e);
      }
    }
    out[ERROR_COLUMN] = error;
    if (error) errors.set(error, (errors.get(error) ?? 0) + 1);
    return out;
  });

  return {
    output: {
      headers: [...input.headers.filter((h) => h !== ERROR_COLUMN), ...step.columns, ERROR_COLUMN],
      rows,
      bom: input.bom,
    },
    requests: { unique: requests.size, stored, ...tally },
    preview: toSend.slice(0, 3).map((key) => requests.get(key)!.req),
    errors,
    answered,
    missing,
    usage: { ...usage, models: [...models] },
    stopped,
    interrupted,
  };
}

/** Check the step against the input's columns before anything is sent. */
function check(input: Table, step: Step<unknown>): void {
  const has = new Set(input.headers);
  const absent = step.reads.filter((c) => !has.has(c));
  if (absent.length > 0) {
    throw new ConfigError(
      `${absent.map((c) => `"${c}"`).join(", ")} ${absent.length === 1 ? "isn't a column" : "aren't columns"} of the input ` +
        `(it has ${input.headers.map((c) => `"${c}"`).join(", ")})`
    );
  }
  if (step.columns.includes(ERROR_COLUMN)) throw new ConfigError(`"${ERROR_COLUMN}" is reserved for errors; name the column something else`);
  const clash = step.columns.filter((c) => has.has(c));
  if (clash.length > 0) {
    throw new ConfigError(
      `The input already has ${clash.map((c) => `"${c}"`).join(", ")}. ` +
        "Run on the original input instead: responses are stored, so a rerun only sends what's new"
    );
  }
}

function fromServer(error: unknown): boolean {
  return error instanceof HttpError || error instanceof TransportError || error instanceof InvalidResponse;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
