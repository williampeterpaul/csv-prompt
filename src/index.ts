#!/usr/bin/env bun
import { parseCommand, type Command } from "./cli";
import { readTable, writeTable } from "./table";
import { openStore } from "./store";
import { run, ERROR_COLUMN, type Progress, type Report } from "./run";
import { httpStep } from "./steps/http";
import { llmStep } from "./steps/llm";
import { loadSchema } from "./schema";
import type { Step } from "./step";
import type { Table } from "./table";
import { ConfigError } from "./errors";

async function main(argv: readonly string[]): Promise<number> {
  const command = await parseCommand(argv);
  if (command.kind === "help") {
    process.stdout.write(command.text);
    return 0;
  }

  const input = await readTable(command.input);
  const step = await buildStep(command, input);
  const store = openStore(command.store, { create: !command.dryRun });

  // Ctrl-C once: start nothing new, let requests in flight finish (they're paid for), write the output.
  // Twice: cancel the requests in flight too. Three times: exit now.
  const stop = new AbortController();
  const abort = new AbortController();
  const progress = progressBar();
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts++;
    if (interrupts === 1) {
      stop.abort();
      progress.say("Stopping after the requests in flight (Ctrl-C again to cancel them)");
    } else if (interrupts === 2) abort.abort();
    else process.exit(130);
  });

  let report: Report;
  try {
    report = await run(input, step, store, { ...command, stop: stop.signal, abort: abort.signal, onProgress: progress.update });
  } finally {
    progress.clear();
    store.close();
  }

  if (command.dryRun) {
    log(...dryRun(input, report));
    return 0;
  }
  await writeTable(command.output, report.output);
  log(...summary(command, input, report));
  return report.interrupted ? 130 : report.errors.size > 0 ? 1 : 0;
}

async function buildStep(command: Exclude<Command, { kind: "help" }>, input: Table): Promise<Step<unknown>> {
  if (command.kind === "http") return httpStep(command.step);
  const { schema, inputs, ...options } = command.step;
  return llmStep({
    ...options,
    schema: await loadSchema(schema),
    inputs: inputs ?? input.headers.filter((h) => h !== ERROR_COLUMN),
  }) as Step<unknown>;
}

function dryRun(input: Table, report: Report): string[] {
  const { unique, stored } = report.requests;
  const lines = [`Dry run: ${count(input.rows.length, "row")}, ${count(unique, "request")}: ${stored} stored, ${unique - stored} to send`];
  for (const req of report.preview) {
    lines.push(`  ${req.method} ${req.url}`, `    headers: ${Object.keys(req.headers).join(", ")}`);
    if (req.body !== undefined) lines.push(`    body: ${clip(req.body, 400)}`);
  }
  if (unique - stored > report.preview.length) lines.push(`  …and ${count(unique - stored - report.preview.length, "more request")}`);
  for (const [error, rows] of [...report.errors].filter(([e]) => e !== "Not sent")) lines.push(`  ${count(rows, "row")}: ${error}`);
  return lines;
}

function summary(command: Exclude<Command, { kind: "help" }>, input: Table, report: Report): string[] {
  const { unique, stored, sent, attempts, failed } = report.requests;
  const lines = [
    `${count(input.rows.length, "row")}, ${count(unique, "request")}: ${stored} stored, ${sent} sent` +
      (attempts > sent ? ` (${count(attempts, "attempt")})` : "") +
      (failed > 0 ? `, ${failed} failed` : ""),
  ];

  const errors = [...report.errors].sort((a, b) => b[1] - a[1]);
  for (const [error, rows] of errors.slice(0, 5)) lines.push(`  ${count(rows, "row")}: ${clip(error, 300)}`);
  if (errors.length > 5) lines.push(`  …and ${count(errors.length - 5, "other error")} (see the ${ERROR_COLUMN} column)`);

  for (const [column, rows] of report.missing) {
    if (rows === 0) continue;
    const pointer = command.kind === "http" ? ` (${command.step.extract[column]})` : "";
    lines.push(`  "${column}"${pointer} wasn't in ${rows} of ${count(report.answered, "response")}`);
  }

  const { usage } = report;
  if (usage.input > 0 || usage.output > 0) {
    lines.push(`  ${usage.input.toLocaleString("en")} input + ${usage.output.toLocaleString("en")} output tokens` + (usage.cost === undefined ? "" : `, $${usage.cost.toFixed(4)}`));
  }
  if (command.kind === "llm") {
    const other = usage.models.filter((m) => !m.startsWith(command.step.model));
    if (other.length > 0) lines.push(`  Asked for ${command.step.model}, but ${other.join(", ")} answered`);
  }

  if (report.stopped) lines.push(`Stopped early: ${report.stopped}`);
  if (report.interrupted) lines.push("Interrupted: rerun to send the rest");
  if (command.output !== "-") lines.push(`→ ${command.output}`);
  return lines;
}

/** A progress bar on stderr, only when it's a terminal. */
function progressBar() {
  const tty = Boolean(process.stderr.isTTY);
  const start = Date.now();
  let shown = false;
  return {
    update({ settled, total, failed }: Progress) {
      if (!tty) return;
      const width = 30;
      const filled = Math.round((settled / total) * width);
      const elapsed = (Date.now() - start) / 1000;
      const eta = settled < total ? `  ETA ${duration((elapsed / settled) * (total - settled))}` : "";
      process.stderr.write(`\r  ${"█".repeat(filled)}${"░".repeat(width - filled)} ${settled}/${total}${failed ? `  ${failed} failed` : ""}${eta}\x1b[K`);
      shown = true;
    },
    say(message: string) {
      process.stderr.write(`${shown ? "\n" : ""}${message}\n`);
    },
    clear() {
      if (shown) process.stderr.write("\r\x1b[K");
    },
  };
}

function duration(seconds: number): string {
  return seconds < 60 ? `${Math.ceil(seconds)}s` : `${Math.floor(seconds / 60)}m${String(Math.ceil(seconds % 60)).padStart(2, "0")}s`;
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString("en")} ${noun}${n === 1 ? "" : "s"}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function log(...lines: string[]): void {
  process.stderr.write(lines.map((line) => `${line}\n`).join(""));
}

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  log(`Error: ${error.message}`);
  process.exitCode = 2;
}
