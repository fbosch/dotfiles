import { expect, test } from "bun:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isMatching, P } from "ts-pattern";
import { createClassifierRequester, type ClassifierRequestContext } from "../classifier";

// Opt in explicitly: each case sends one synthetic request using the configured account.
const imageRoute = ["typesafe/jev-1.16", "typesafe/jev-1.14", "openai/gpt-6-luna-decisions"];
const textRoute = [...imageRoute, "microsoft/microsoft-decision-1"];
for (const { kind, route } of [
  { kind: "text", route: textRoute.slice(0, 2) },
  { kind: "text", route: textRoute.slice(0, 3) },
  { kind: "text", route: textRoute },
  { kind: "image", route: imageRoute.slice(0, 2) },
  { kind: "image", route: imageRoute },
]) {
  test.skipIf(process.env.PI_TEST_LIVE_CLASSIFIER_FALLBACK !== "1")(
    `configured ${kind} fallback reaches ${route.at(-1)} after simulated outages`,
    async () => {
      const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
      const registry = new ModelRegistry(runtime);
      const input: ClassifierRequestContext = {
        state: kind === "text" ? { value: 2 } : { task: "Identify the dominant color" },
        questions: {
          check: {
            type: "bool",
            instructions: kind === "text" ? "Is the value even?" : "Is the image blue?",
            criteria: { true: "Yes", false: "No" },
          },
        },
      };
      if (kind === "image") {
        // Jev rejects small inputs. Use a 1024 × 768 solid blue PNG without native libraries.
        const data = "iVBORw0KGgoAAAANSUhEUgAABAAAAAMAAQMAAACAdIdOAAAAA1BMVEUAAP+KeNJXAAAAdklEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA7waDDwAB5QDdVAAAAABJRU5ErkJggg==";
        input.images = [{ type: "image", mimeType: "image/png", data }];
      }
      const attempts: string[] = [];
      const result = await createClassifierRequester()(registry, input, {
        fetch: async (url, init) => {
          const body: unknown = JSON.parse(String(init?.body));
          if (!isMatching({ model: P.string }, body)) throw new Error("Missing model");
          const { model } = body;
          attempts.push(model);
          if (model !== route[attempts.length - 1]) throw new Error("Unexpected classifier route");
          if (attempts.length < route.length) return new Response(null, { status: 503 });
          return fetch(url, init);
        },
      });
      expect(attempts).toEqual(route);
      if (!result.ok) throw new Error(`${result.reason} (HTTP ${result.httpStatus ?? "unknown"})`);
      const check = result.value.answers.check;
      expect(check?.type === "bool" && check.probability > 0.5).toBe(true);
    },
    10000,
  );
}
