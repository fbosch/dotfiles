import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pi = Bun.which("pi");
for (const timing of ["early", "late"]) test.skipIf(pi === null)(
  `installed Pi keeps warm skills and search with ${timing} recommendations`,
  () => {
    const root = mkdtempSync(join(tmpdir(), "pi-skill-runtime-"));
    try {
      const agentDir = join(root, "agent");
      const project = join(root, "project");
      const addSkill = (dir: string, name: string) => {
        const path = join(dir, "skills", name);
        mkdirSync(path, { recursive: true });
        writeFileSync(
          join(path, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name} specialized workflow\n---\nSKILL_BODY_SENTINEL: Instructions.\n`,
        );
      };
      addSkill(agentDir, "global-warm");
      addSkill(agentDir, "global-cold");
      addSkill(join(project, ".pi"), "local-warm");
      addSkill(join(project, ".pi"), "xstate");
      addSkill(join(project, ".pi"), "explicit-only");
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          classifier: { toolDiscovery: { enabled: false } },
          skillTweaks: { warmSkills: ["global-warm"], disableModelInvocation: ["explicit-only"] },
        }),
      );
      writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({}));
      const output = execFileSync(
        pi ?? "pi",
        [
          "--approve",
          "--no-extensions",
          "--no-session",
          "--no-prompt-templates",
          "--no-themes",
          "--offline",
          "--provider",
          "advisory-test",
          "--model",
          "fixture",
          "--api-key",
          "runtime-fixture-not-a-real-key",
          "-e",
          resolve(import.meta.dir, "fixtures/runtime.ts"),
          "-p",
          "Verify skill filtering without generating a model response.",
        ],
        {
          cwd: project,
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, ADVICE_TIMING: timing },
          encoding: "utf8",
          timeout: 30000,
        },
      );
      const line = output.split("\n").find((item) => item.startsWith("SKILL_RUNTIME_CHECK "));
      expect(line).toBeDefined();
      const report = JSON.parse(line?.slice("SKILL_RUNTIME_CHECK ".length) ?? "{}");
      expect(report.coldVisible).toBe(false);
      expect(report.globalColdVisible).toBe(false);
      expect(report.globalWarmVisible).toBe(true);
      expect(report.localWarmVisible).toBe(false);
      expect(report.explicitOnlyVisible).toBe(false);
      expect(report.structuredColdVisible).toBe(false);
      expect(report.structuredGlobalColdVisible).toBe(false);
      expect(report.structuredWarmVisible).toBe(true);
      expect(report.optionsColdVisible).toBe(false);
      expect(report.firstHadAdvice).toBe(timing === "early");
      expect(report.adviceCount).toBe(1);
      expect(report.classifierCandidates).toContain("xstate");
      expect(report.classifierCandidates).toContain("global-cold");
      expect(report.classifierCandidates).not.toContain("explicit-only");
      expect(report.recommendations).toContain('name="xstate"');
      expect(report.recommendations).toContain("/skills/xstate/SKILL.md");
      expect(report.recommendations).toContain('description="xstate specialized workflow"');
      expect(report.recommendations).not.toContain("SKILL_BODY_SENTINEL");
      expect(report.structuredRecommendation).toBe(true);
      expect(report.recommendationEntries).toEqual([{ skills: ["xstate"] }]);
      expect(report.userOnlyEntryInModelContext).toBe(false);
      expect(report.searchResult).toContain("- xstate:");
      expect(report.searchResult).toContain("Ranking source: lexical");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  40000,
);
