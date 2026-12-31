import { ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = "@link-foundation/sensitive-data-sanitizer";
const installed = join(root, "node_modules", pkg);
const inventory = join(root, "patches", "agent");
const row = readFileSync(join(inventory, "targets.tsv"), "utf8").split("\n")
  .find(line => line.startsWith(`package\t${pkg}\t`));
ok(row, "Missing sanitizer patch metadata");
const [, , patch, target, before, after] = row.split("\t");
const digest = dir => createHash("sha256").update(readFileSync(join(dir, target))).digest("hex");
const current = digest(installed);
ok(current === before || current === after, "Unknown sanitizer version");

// Keep both copies disposable and under the same dependency tree. Never
// reverse a patch in the installed package or Bun's shared cache.
const scratch = mkdtempSync(join(root, ".sanitizer-compare-"));
try {
  const alternate = join(scratch, "node_modules", pkg);
  cpSync(installed, alternate, { recursive: true });
  execFileSync("patch", ["-p1", "--batch", "--fuzz=0", ...(current === after ? ["-R"] : []),
    "-i", join(inventory, patch)], { cwd: scratch });
  ok(digest(alternate) === (current === after ? before : after), "Unexpected patch output");
  const load = async dir => {
    const { createSanitizer } = await import(pathToFileURL(join(dir, "src/index.js")).href);
    return createSanitizer({ publicKnowledge: false, inlineAllow: false });
  };
  const original = await load(current === before ? installed : alternate);
  const optimized = await load(current === before ? alternate : installed);
  const fixtures = [
    "My name is Jane Doe. Call me Anne-Marie.",
    "Dear Søren Jensen,\nHello Zoë!\nHi Team,",
    "Thanks -Jon\nBest regards,\n--Meg C.",
    "Bob Stone <bob.stone@example.com>",
    "Call me Jean Dupont. My name is Søren Jensen.",
    "Dear Team,\nThanks -Everyone", "No names here", "",
    "I am called Jane Doe.\nRegards,\nJane Doe",
    "API key: synthetic-test-only", "Contact: demo@example.com",
    "Hi A" + "æ".repeat(4096) + "!",
  ];
  let body = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) body += chunk;
  const { cached, uncached } = JSON.parse(body);
  const measure = async (engine, values) => {
    const output = [];
    const start = performance.now();
    for (const text of values) output.push((await engine.sanitize(text)).text);
    return { ms: performance.now() - start, output };
  };
  const check = (a, b) => ok(a.length === b.length && a.every((t, i) => t === b[i]), "Redaction changed");
  const compare = async values => {
    const rounds = [];
    for (let i = 0; i < 7; i++) {
      const first = await measure(i % 2 ? optimized : original, values);
      const second = await measure(i % 2 ? original : optimized, values);
      check(first.output, second.output);
      rounds.push(i % 2 ? [second.ms, first.ms] : [first.ms, second.ms]);
    }
    const median = i => Number(rounds.map(r => r[i]).sort((a, b) => a - b)[3].toFixed(2));
    return { strings: values.length, originalMs: median(0), optimizedMs: median(1) };
  };
  const checks = [...fixtures, ...fixtures.slice().reverse()];
  const expected = await measure(original, checks);
  const actual = await measure(optimized, checks);
  check(expected.output, actual.output);
  for (const i of [0, 1, 2, 3]) ok(expected.output[i] !== checks[i], "Inactive name fixture");
  console.log(JSON.stringify({ runtime: process.versions.bun ?? process.version, fixtures: checks.length,
    cached: await compare(cached), uncached: await compare(uncached) }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
