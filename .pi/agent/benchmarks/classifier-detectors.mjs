import { deepStrictEqual, ok } from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createSanitizer } from "@link-foundation/sensitive-data-sanitizer";

// A separate, offline process keeps profiler hooks away from Pi sessions.
const require = createRequire(import.meta.resolve("@link-foundation/sensitive-data-sanitizer"));
const { secretLintProfiler } = await import(pathToFileURL(require.resolve("@secretlint/profiler")).href);
const enable = secretLintProfiler.setEnabled.bind(secretLintProfiler);
const options = { publicKnowledge: false, inlineAllow: false };
const normal = createSanitizer(options);
const rules = new Map();
const traced = createSanitizer({
  ...options,
  debug(event) {
    if (event.event !== "gitleaks-rule") return;
    const row = rules.get(event.rule) ?? { id: event.rule, count: 0, duration: 0 };
    row.count++;
    row.duration += event.ms;
    rules.set(event.rule, row);
  },
});
const round = value => Math.round(value * 1000) / 1000;
const total = rows => round(rows.reduce((sum, row) => sum + row.duration, 0));
function top(rows) {
  const aggregate = new Map();
  for (const { id, count, duration } of rows) {
    const key = id.split("#")[0];
    const current = aggregate.get(key) ?? { count: 0, duration: 0 };
    current.count += count;
    current.duration += duration;
    aggregate.set(key, current);
  }
  return [...aggregate].sort((a, b) => b[1].duration - a[1].duration).slice(0, 10)
    .map(([id, row]) => [id, row.count, round(row.duration)]);
}

async function run(values, profile) {
  rules.clear();
  enable(false);
  if (profile) {
    enable(true);
    // The sanitizer disables the upstream profiler before every lint call.
    // Override that switch for this one measured pass, not any detector rules.
    secretLintProfiler.setEnabled = () => {};
  }
  try {
    const detector = profile ? traced : normal;
    const output = [];
    const start = performance.now();
    for (const value of values) output.push((await detector.sanitize(value)).text);
    const ms = round(performance.now() - start);
    if (!profile) return { output, ms };
    const stats = secretLintProfiler.getStats();
    const group = name => stats.filter(row => row.type === "@core>" + name);
    const lint = group("lint");
    ok(lint.length, "Missing Secretlint profile");
    const gitleaks = [...rules.values()];
    return { output, ms, profile: {
      lintMs: total(lint), lintCalls: lint.reduce((sum, row) => sum + row.count, 0),
      setupMs: total(group("setup-rules")), keywordMs: total(group("keyword-scan")),
      gitleaksMs: total(gitleaks), gitleaks: top(gitleaks),
      secretlint: top([...group("rule-handler"), ...group("pattern"), ...group("setup-rule")]),
    } };
  } finally {
    secretLintProfiler.setEnabled = enable;
    enable(false);
  }
}

async function measure(values) {
  const first = await run(values, false);
  const rounds = [];
  for (let i = 0; i < 7; i++) {
    const a = await run(values, i % 2 === 0);
    const b = await run(values, i % 2 !== 0);
    // Do not include scanned strings in assertion output or the report.
    ok(a.output.every((text, index) => text === b.output[index]), "Profiler changed redaction");
    deepStrictEqual(a.output.length, b.output.length);
    const [instrumented, plain] = i % 2 ? [b, a] : [a, b];
    rounds.push({ plain: plain.ms, profiled: instrumented.ms, ...instrumented.profile });
  }
  return { strings: values.length, chars: values.join("").length, firstMs: first.ms, rounds };
}

let body = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) body += chunk;
const { cached, uncached } = JSON.parse(body);
const result = { runtime: process.versions.bun ?? process.version, cached: await measure(cached),
  uncached: await measure(uncached) };
// Sample the uninstrumented policy separately. Only aggregate code locations
// leave this process; never write a CPU profile or emit regexes or input data.
async function sample(values, repeats) {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 500 });
    await session.post("Profiler.start");
    for (let i = 0; i < repeats; i++) await run(values, false);
    const { profile } = await session.post("Profiler.stop");
    const parents = new Map();
    const nodes = new Map(profile.nodes.map(node => [node.id, node]));
    for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
    const counts = new Map();
    for (const id of profile.samples) {
      let node = nodes.get(id);
      let label = "other";
      while (node) {
        const { functionName, url, lineNumber } = node.callFrame;
        if (url.includes("/sensitive-data-sanitizer/src/")) {
          label = url.split("/").at(-1) + ":" + (lineNumber + 1) + " " + functionName;
          break;
        }
        if (url.includes("/@secretlint/")) {
          label = "Secretlint";
          break;
        }
        node = nodes.get(parents.get(node.id));
      }
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([label, hits]) => [label, round(100 * hits / profile.samples.length)]);
  } finally {
    session.disconnect();
  }
}
// Measure construction separately from matching. Only the four known pattern
// families are counted, and the original constructor performs every operation.
async function nameCosts(values) {
  const original = globalThis.RegExp;
  const totals = new Map();
  const baseline = await run(values, false);
  globalThis.RegExp = new Proxy(original, {
    construct(target, args, receiver) {
      const pattern = args[0];
      let id;
      if (typeof pattern === "string" && pattern.includes("\\p{Lu}")) {
        if (pattern.includes("[Mm]y")) id = "self-introduction";
        else if (pattern.includes("Dear|Hi|Hello")) id = "salutation";
        else if (pattern.includes("Warm[")) id = "sign-off";
        else if (pattern.includes('{1,3})"?') && pattern.includes("@")) id = "mail-display-name";
      }
      if (!id) return Reflect.construct(target, args, receiver);
      const start = performance.now();
      const regex = Reflect.construct(target, args, receiver);
      const row = totals.get(id) ?? { id, count: 0, duration: 0 };
      row.count++;
      row.duration += performance.now() - start;
      totals.set(id, row);
      return regex;
    },
  });
  try {
    const measured = await run(values, false);
    ok(measured.output.every((text, index) => text === baseline.output[index]), "Timing changed output");
    return { plain: baseline.ms, measured: measured.ms, constructors: top([...totals.values()]) };
  } finally {
    globalThis.RegExp = original;
  }
}
result.names = { cached: await nameCosts(cached), uncached: await nameCosts(uncached) };
if (!process.versions.bun) {
  result.cpu = { cached: await sample(cached, 7), uncached: await sample(uncached, 2) };
}
console.log(JSON.stringify(result));
