import { expect, test } from "bun:test";
import { skipReason } from "../../extensions/agent-routing/policy";
import { cases, distribution } from "../advisory-pairs";
import { SKILL_SELECTION_BENCHMARK_CATALOG } from "../skill-selection-fixtures";

test("the paired corpus has 50 distinct eligible prompts with explicit quality denominators", () => {
  expect(cases).toHaveLength(50);
  expect(new Set(cases.map(item => item.name)).size).toBe(50);
  expect(new Set(cases.map(item => item.request)).size).toBe(50);
  expect(cases.filter(item => item.delegate === true)).toHaveLength(17);
  expect(cases.filter(item => item.delegate === false)).toHaveLength(10);
  const names = new Set(SKILL_SELECTION_BENCHMARK_CATALOG.map(skill => skill.name));
  for (const item of cases) {
    expect(skipReason(item.request)).toBeUndefined();
    for (const name of item.relevant) expect(names.has(name)).toBe(true);
  }
});

test("latency summary uses the median and nearest-rank p95 without inventing missing samples", () => {
  expect(distribution([])).toEqual({ count: 0, median: null, p95: null });
  expect(distribution([4, 1, 2, 3])).toEqual({ count: 4, median: 2.5, p95: 4 });
  expect(distribution(Array.from({ length: 50 }, (_, i) => i + 1)))
    .toEqual({ count: 50, median: 25.5, p95: 48 });
});
