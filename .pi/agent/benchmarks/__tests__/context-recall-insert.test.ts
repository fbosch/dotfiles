import { expect, test } from "bun:test";
import { bulk, concurrent, singles, transactions } from "../context-recall-insert";

test("incremental inserts measure newly indexed and duplicate content separately", async () => {
  const results = await singles(1024, [0, 5], 3);
  expect(results.map(r => [r.size, r.insertMs.count, r.duplicateMs.count])).toEqual([[0, 3, 3], [5, 3, 3]]);
  expect((await bulk(10, 1024)).diskBytes).toBeGreaterThan(0);
});

test("SQL replay commits partial batches and validates the FTS postings", async () => {
  const result = await transactions(10, 1024, [1, 8, 32]);
  expect(result.runs.map(r => [r.width, r.transactionMs.count])).toEqual([[1, 10], [8, 2], [32, 1]]);
});

test("recall returns the same source while the writer adds unrelated results", async () => {
  const result = await concurrent(10, 1024);
  expect(result.idleRecallMs.count).toBe(12);
  expect(result.busyRecallMs.count).toBeGreaterThan(0);
});
