import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { termKey } from "../passage-keys";
import { PassagePreparer } from "../passage-preparer";
import { lexicalTokens } from "../recall-lexical";
import { recallSegments } from "../recall-segments";

test("the worker uses the same terms, source lines and literal call handling as recall", async () => {
  const worker = new PassagePreparer();
  try {
    const text = JSON.stringify({ output: "approvedReceipt_æøå_123\nsecond row" });
    for (const literal of [false, true]) {
      const expected = recallSegments(text, literal);
      const result = await worker.prepare(text, literal);
      expect(result?.length).toBe(expected.flatMap(segment => lexicalTokens(segment.text)).length);
      expect(result?.passages).toEqual(expected.map(segment => ({
        line: segment.line, terms: [...new Set(lexicalTokens(segment.text))].map(termKey).join(" "),
      })));
    }
    expect(await worker.prepare("\n".repeat(4096), false)).toBeNull();
  } finally {
    worker.close();
  }
});

test("abort and close reject pending work without leaking replies into a later job", async () => {
  const worker = new PassagePreparer();
  try {
    const controller = new AbortController();
    const first = worker.prepare("old ".repeat(20_000), false, controller.signal);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    const next = worker.prepare("another", false);
    worker.close();
    await expect(next).rejects.toThrow("closed");
    expect(await worker.prepare("fresh", false)).toMatchObject({ length: 1 });
  } finally {
    worker.close();
  }
});

test("installed Node loads the worker and exits with an idle preparer", async () => {
  const source = `
    import { createJiti } from "jiti";
    const jiti = createJiti(import.meta.url);
    const { PassagePreparer } = await jiti.import("./extensions/context-masking/passage-preparer.ts");
    const worker = new PassagePreparer();
    const result = await worker.prepare("hello world", false);
    console.log(result.length);
  `;
  const result = await promisify(execFile)("node", ["--input-type=module", "-e", source], {
    cwd: new URL("../../../", import.meta.url), timeout: 15_000,
  });
  expect(result.stdout.trim()).toBe("2");
  expect(result.stderr).toBe("");
}, 20_000);
