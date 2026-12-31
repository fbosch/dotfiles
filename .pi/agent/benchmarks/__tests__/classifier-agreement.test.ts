import { expect, test } from "bun:test";
import { agreement } from "../classifier-agreement";

test("agreement requires both the same skill set and delegation decision, not just role fit", () => {
  const reference = { suggest: true, skills: "a,b", role: "review", benefit: 0.75, ms: 100 };
  expect(agreement([
    [reference, { ...reference, role: "analyze" }],
    [reference, { ...reference, skills: "a" }],
    [reference, { ...reference, suggest: false, benefit: 0 }],
  ])).toMatchObject({
    pairs: 3, both: 1, routing: 2, skills: 2, specialist: 2, meanBenefitDelta: 0.25,
  });
  expect(agreement([])).toMatchObject({ pairs: 0, meanBenefitDelta: null });
});
