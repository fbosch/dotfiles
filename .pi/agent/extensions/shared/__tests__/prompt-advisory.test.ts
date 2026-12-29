import { expect, test } from "bun:test";
import { isAcknowledgement, withinAdvisoryBudget } from "../prompt-advisory";

test("short questions, identifiers and instructions remain eligible", () => {
  for (const prompt of ["done?", "go ahead and build", "@done", "issue-42", "compile", "yes\ncheck it"]) {
    expect(isAcknowledgement(prompt)).toBe(false);
  }
  for (const prompt of ["done", "OK!", "  go ahead. ", "færdig"]) {
    expect(isAcknowledgement(prompt)).toBe(true);
  }
});

test("an exhausted budget skips work and an unresponsive request cannot block submission", async () => {
  let started = false;
  await withinAdvisoryBudget(0, async () => { started = true; });
  expect(started).toBe(false);
  let cancelled = false;
  const result = await withinAdvisoryBudget(10, signal => {
    signal.addEventListener("abort", () => { cancelled = true; });
    return new Promise<never>(() => {});
  });
  expect(result).toBeUndefined();
  expect(cancelled).toBe(true);
});
