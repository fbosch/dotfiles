import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const publisher = resolve(import.meta.dir, "../runtime-artifacts.sh");
const temporaryDirectories: string[] = [];

interface Fixture {
  configDirectory: string;
  environment: Record<string, string>;
  runtimeDirectory: string;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "ags-runtime-artifacts-"));
  temporaryDirectories.push(root);
  const configDirectory = join(root, "config");
  const runtimeDirectory = join(root, "runtime");
  const binDirectory = join(root, "bin");
  const sources = [
    "config-bundled.tsx",
    "config-about-this-pc.tsx",
  ];
  await Promise.all(
    sources.map(async (source) => {
      const path = join(configDirectory, source);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
    }),
  );
  await mkdir(runtimeDirectory, { mode: 0o700 });
  await mkdir(binDirectory);
  await writeExecutable(
    join(binDirectory, "ags"),
    `#!/usr/bin/env bash
source_path="\${@: -2:1}"
echo build >> "$AGS_CONFIG_DIR/builds"
output_path="\${@: -1}"
if [[ "\${FAIL_ABOUT_THIS_PC:-}" == "1" && "$source_path" == *config-about-this-pc.tsx ]]; then
  exit 1
fi
printf '#!/usr/bin/env bash\n' > "$output_path"
chmod 755 "$output_path"
`,
  );
  await writeExecutable(join(binDirectory, "ags-bundle-runtime"), "#!/usr/bin/env bash\n");
  return {
    configDirectory,
    runtimeDirectory,
    environment: {
      ...process.env,
      AGS_CONFIG_DIR: configDirectory,
      XDG_CACHE_HOME: join(root, "cache"),
      PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
      XDG_RUNTIME_DIR: runtimeDirectory,
    },
  };
}

function runPublisher(fixture: Fixture, command: string) {
  return Bun.spawnSync({
    cmd: ["bash", "-c", `source "$1"; ${command}`, "runtime-artifacts-test", publisher],
    env: fixture.environment,
  });
}

function outputLines(output: Uint8Array): string[] {
  return new TextDecoder().decode(output).trim().split("\n");
}

async function session(fixture: Fixture): Promise<string> {
  const result = runPublisher(fixture, 'publish_runtime_artifacts session || exit 1; echo "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"');
  expect(result.exitCode).toBe(0);
  return outputLines(result.stdout)[0];
}

async function builds(fixture: Fixture): Promise<number> {
  return outputLines(await Bun.file(join(fixture.configDirectory, "builds")).bytes()).length;
}

test("fresh sessions reuse both bundles and invalidate on source, dependency and tool changes", async () => {
  const fixture = await createFixture();
  const root = fixture.configDirectory;
  const styles = join(root, "styles");
  const dependency = join(root, "node_modules", "xstate");
  await mkdir(styles);
  await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { xstate: "5" } }));
  await mkdir(dependency, { recursive: true });
  const css = join(styles, "theme.scss");
  await writeFile(css, "red");
  const first = await session(fixture);
  const second = await session(fixture);
  expect(await builds(fixture)).toBe(2);
  expect(second).not.toBe(first);
  const bundle = "ags-bundled-executable";
  expect((await stat(join(first, bundle))).ino).not.toBe((await stat(join(second, bundle))).ino);
  await writeFile(css, "tan");
  await session(fixture);
  expect(await builds(fixture)).toBe(4);
  await writeFile(join(dependency, "index.js"), "export {};");
  await session(fixture);
  expect(await builds(fixture)).toBe(6);
  await writeExecutable(join(dirname(root), "bin", "ags-bundle-runtime"), "#!/bin/sh\\nexit 0\\n");
  await session(fixture);
  expect(await builds(fixture)).toBe(8);
});

test("batched validation detects same-size edits even with the original timestamp", async () => {
  const fixture = await createFixture();
  const root = join(fixture.configDirectory, "components");
  await mkdir(root);
  await Promise.all(Array.from({ length: 110 }, (_, i) =>
    writeFile(join(root, `component-${i}.ts`), "before"),
  ));
  const source = join(root, "component-99.ts");
  const stamp = new Date("2025-01-01T00:00:00Z");
  await utimes(source, stamp, stamp);
  await session(fixture);
  await session(fixture);
  expect(await builds(fixture)).toBe(2);
  await writeFile(source, "edited");
  await utimes(source, stamp, stamp);
  await session(fixture);
  expect(await builds(fixture)).toBe(4);
});

test("benchmark details distinguish rebuilding from restoring a verified generation", async () => {
  const fixture = await createFixture();
  fixture.environment.HYPR_STARTUP_BENCHMARK_SESSION = "fixture";
  const first = await session(fixture);
  const second = await session(fixture);
  const miss = await Bun.file(join(first, "cache-timing")).text();
  const hit = await Bun.file(join(second, "cache-timing")).text();
  expect(miss).toContain("cache-hit=0\n");
  expect(miss).toMatch(/^cache\.rebuild-publication=\d+$/m);
  expect(hit).toContain("cache-hit=1\n");
  for (const phase of ["entry", "finish"]) {
    expect(hit).toMatch(new RegExp(`^boundary\\.bun-${phase}=\\d+\\.\\d+$`, "m"));
  }
  for (const phase of ["traversal", "hashing", "verification", "publication"]) {
    expect(hit).toMatch(new RegExp(`^cache\\.${phase}=\\d+$`, "m"));
  }
  expect(await builds(fixture)).toBe(2);
});

test("changes to symlinked entrypoints and external design tokens invalidate the pair", async () => {
  const fixture = await createFixture();
  const root = dirname(fixture.configDirectory);
  const source = join(root, "project", ".config", "ags");
  const shared = join(root, "project", "design-system");
  await mkdir(source, { recursive: true });
  await mkdir(shared);
  const entry = join(source, "config-bundled.tsx");
  const link = join(fixture.configDirectory, "config-bundled.tsx");
  await rm(link);
  await writeFile(entry, "before");
  await symlink(entry, link);
  await session(fixture);
  await writeFile(entry, "after");
  await session(fixture);
  await writeFile(join(shared, "tokens.json"), "{}");
  await session(fixture);
  expect(await builds(fixture)).toBe(6);
});

test("incomplete builds and damaged caches are not reused", async () => {
  const fixture = await createFixture();
  fixture.environment.FAIL_ABOUT_THIS_PC = "1";
  await session(fixture);
  delete fixture.environment.FAIL_ABOUT_THIS_PC;
  await session(fixture);
  expect(await builds(fixture)).toBe(4);
  const cache = join(fixture.environment.XDG_CACHE_HOME, "ags-session");
  const entry = join(cache, "ags-bundled-executable");
  await writeFile(entry, "corrupt");
  const clean = await session(fixture);
  expect(await builds(fixture)).toBe(6);
  expect(await Bun.file(join(clean, "ags-bundled-executable")).text()).toContain("#!/usr/bin/env bash");
  await rm(entry);
  const evidence = join(fixture.runtimeDirectory, "evidence");
  await writeFile(evidence, "untouched");
  await symlink(evidence, entry);
  await session(fixture);
  expect(await builds(fixture)).toBe(8);
  expect(await Bun.file(evidence).text()).toBe("untouched");
});

test("concurrent session requests publish one build and two isolated copies", async () => {
  const fixture = await createFixture();
  const processes = Array.from({ length: 2 }, () => Bun.spawn({
    cmd: ["bash", publisher, "session"],
    env: fixture.environment,
    stdout: "pipe",
  }));
  expect(await Promise.all(processes.map((p) => p.exited))).toEqual([0, 0]);
  expect(await builds(fixture)).toBe(2);
  const paths = await Promise.all(processes.map((p) => new Response(p.stdout).text()));
  expect(new Set(paths).size).toBe(2);
});
test("session publication owns immutable paths and artifact permissions", async () => {
  const fixture = await createFixture();

  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts session || exit 1
printf '%s\n' \
  "$AGS_BUNDLED_EXECUTABLE_PATH" \
  "$AGS_ABOUT_THIS_PC_EXECUTABLE_PATH" \
  "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR" \
  "$RUNTIME_ARTIFACT_BUNDLED_HOST_READY"`,
  );

  expect(result.exitCode).toBe(0);
  const [bundledHost, aboutThisPC, generation, bundledHostReady] = outputLines(result.stdout);
  expect(generation).toMatch(/ags-runtime-session-[A-Za-z0-9]+$/);
  expect(dirname(generation)).toBe(fixture.runtimeDirectory);
  expect(bundledHost).toBe(join(generation, "ags-bundled-executable"));
  expect(aboutThisPC).toBe(join(generation, "ags-about-this-pc-executable"));
  expect(bundledHostReady).toBe("true");
  expect((await stat(bundledHost)).mode & 0o111).not.toBe(0);
  expect((await stat(aboutThisPC)).mode & 0o111).not.toBe(0);
});

test("source-host cleanup removes its complete generation", async () => {
  const fixture = await createFixture();
  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts source-host || exit 1
generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
[[ -d "$generation" ]] || exit 1
cleanup_runtime_artifacts
printf '%s\n' "$generation" "$RUNTIME_ARTIFACT_BUNDLED_HOST_READY"`,
  );

  expect(result.exitCode).toBe(0);
  const [generation, bundledHostReady] = outputLines(result.stdout);
  expect(dirname(generation)).toBe(fixture.runtimeDirectory);
  expect(await readdir(fixture.runtimeDirectory)).not.toContain(generation.split("/").at(-1));
  expect(bundledHostReady).toBe("false");
});

test("session publication keeps the source fallback when About This PC bundling fails", async () => {
  const fixture = await createFixture();
  fixture.environment.FAIL_ABOUT_THIS_PC = "1";

  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts session || exit 1
printf '%s\n' \
  "$RUNTIME_ARTIFACT_WARNING" \
  "$RUNTIME_ARTIFACT_BUNDLED_HOST_READY" \
  "$AGS_ABOUT_THIS_PC_EXECUTABLE_PATH"`,
  );

  expect(result.exitCode).toBe(0);
  const [warning, bundledHostReady, aboutThisPC] = outputLines(result.stdout);
  expect([warning, bundledHostReady]).toEqual([
    "Failed to build About This PC; source fallback will be used",
    "true",
  ]);
  expect(await Bun.file(aboutThisPC).exists()).toBe(false);
});

test("a new session publication cannot replace another host generation", async () => {
  const fixture = await createFixture();
  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts session || exit 1
first_generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
first_bundled="$AGS_BUNDLED_EXECUTABLE_PATH"
first_about="$AGS_ABOUT_THIS_PC_EXECUTABLE_PATH"
publish_runtime_artifacts session || exit 1
printf '%s\n' \
  "$first_generation" \
  "$first_bundled" \
  "$first_about" \
  "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"`,
  );

  expect(result.exitCode).toBe(0);
  const [firstGeneration, firstBundled, firstAbout, secondGeneration] = outputLines(result.stdout);
  expect(secondGeneration).not.toBe(firstGeneration);
  expect(await Bun.file(firstBundled).exists()).toBe(true);
  expect(await Bun.file(firstAbout).exists()).toBe(true);
});

test("a failed strict bundle leaves the previous generation intact", async () => {
  const fixture = await createFixture();
  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts bundle || exit 1
first_generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
first_about="$AGS_ABOUT_THIS_PC_EXECUTABLE_PATH"
export FAIL_ABOUT_THIS_PC=1
if publish_runtime_artifacts bundle; then
  exit 1
fi
printf '%s\n' "$first_generation" "$first_about" "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"`,
  );

  expect(result.exitCode).toBe(0);
  const [firstGeneration, firstAbout, failedGeneration] = outputLines(result.stdout);
  expect(await Bun.file(firstAbout).exists()).toBe(true);
  expect((await stat(firstGeneration)).isDirectory()).toBe(true);
  expect(failedGeneration).toBe(firstGeneration);
});

test("rejects a shared runtime directory before publishing files", async () => {
  const fixture = await createFixture();
  const evidence = join(fixture.runtimeDirectory, "evidence");
  await writeFile(evidence, "preserve");
  await chmod(fixture.runtimeDirectory, 0o755);

  const result = runPublisher(fixture, "publish_runtime_artifacts session");

  expect(result.exitCode).not.toBe(0);
  expect(await Bun.file(evidence).text()).toBe("preserve");
  expect(new TextDecoder().decode(result.stderr)).toBe("");
});

test("normalizes a trailing slash before cleaning a source-host generation", async () => {
  const fixture = await createFixture();
  fixture.environment.XDG_RUNTIME_DIR = `${fixture.runtimeDirectory}/`;
  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts source-host || exit 1
generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
cleanup_runtime_artifacts
printf '%s\n' "$generation" "$XDG_RUNTIME_DIR"`,
  );

  expect(result.exitCode).toBe(0);
  const [generation, normalizedRuntimeDirectory] = outputLines(result.stdout);
  expect(normalizedRuntimeDirectory).toBe(fixture.runtimeDirectory);
  expect(await Bun.file(generation).exists()).toBe(false);
});

for (const publish of [true, false]) {
  test(`parallel launcher ${publish ? "releases the verified host" : "cancels a failed build"}`, async () => {
    const fixture = await createFixture();
    const root = dirname(fixture.configDirectory);
    await mkdir(join(root, ".config"));
    await symlink(fixture.configDirectory, join(root, ".config/ags"));
    await symlink(dirname(publisher), join(fixture.configDirectory, "scripts"));
    await writeExecutable(join(root, "bin", "ags-session-bootstrap"), `#!/usr/bin/env bash
set -eu
read -r signal
[[ "$signal" == ready ]]
flock -n "$XDG_RUNTIME_DIR/ags-runtime-artifacts.lock" true
test -x "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR/ags-bundled-executable"
touch "$HOME/imported"
`);
    await writeExecutable(join(root, "bin", "ags"), `#!/usr/bin/env bash
if [[ "$1" == list ]]; then
  [[ ! -f "$HOME/imported" ]] || echo ags-bundled
  exit 0
fi
[[ "$PUBLISH" == true ]] || exit 1
printf '%s\\n' '#!/usr/bin/env -S LD_PRELOAD=/fixture /fixture/gjs -m' > "\${@: -1}"
chmod 700 "\${@: -1}"
`);
    const result = Bun.spawnSync({
      cmd: ["timeout", "5s", "bash", resolve(dirname(publisher), "../start-daemons.sh")],
      env: { ...fixture.environment, HOME: root, PUBLISH: String(publish) },
    });
    expect(result.exitCode).toBe(publish ? 0 : 1);
    expect(await Bun.file(join(root, "imported")).exists()).toBe(publish);
    const files = await readdir(fixture.runtimeDirectory);
    expect(files.filter(name => name.startsWith("ags-runtime-session-"))).toEqual([]);
  });
}

test("the host owner removes its generation after the host exits", async () => {
  const fixture = await createFixture();
  const owner = resolve(import.meta.dir, "../run-runtime-artifact-host.sh");
  const ownedResult = Bun.spawnSync({
    cmd: [
      "bash",
      "-c",
      `source "$1"; configure_runtime_artifacts session || exit 1
generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
"$2" "$generation" "$AGS_CONFIG_DIR" bash -c 'test "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR" = "$1"' host "$generation" || exit 1
printf '%s\\n' "$generation"`,
      "runtime-artifacts-owner-test",
      publisher,
      owner,
    ],
    env: fixture.environment,
  });

  expect(ownedResult.exitCode).toBe(0);
  expect((await stat(owner)).mode & 0o100).not.toBe(0);
  const [generation] = outputLines(ownedResult.stdout);
  expect(await Bun.file(generation).exists()).toBe(false);
});

test("successful bundle publication retains only the latest generation", async () => {
  const fixture = await createFixture();
  const result = runPublisher(
    fixture,
    `publish_runtime_artifacts bundle || exit 1
first_generation="$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"
publish_runtime_artifacts bundle || exit 1
printf '%s\n' "$first_generation" "$AGS_RUNTIME_ARTIFACT_GENERATION_DIR"`,
  );

  expect(result.exitCode).toBe(0);
  const [firstGeneration, secondGeneration] = outputLines(result.stdout);
  expect(await Bun.file(firstGeneration).exists()).toBe(false);
  expect((await stat(secondGeneration)).isDirectory()).toBe(true);
  const generations = (await readdir(fixture.runtimeDirectory)).filter((entry) =>
    entry.startsWith("ags-runtime-bundle-"),
  );
  expect(generations).toHaveLength(1);
});

test("publication rejects a symlink lock without truncating its target", async () => {
  const fixture = await createFixture();
  const evidence = join(fixture.runtimeDirectory, "evidence");
  await writeFile(evidence, "preserve");
  await symlink(evidence, join(fixture.runtimeDirectory, "ags-runtime-artifacts.lock"));

  const result = runPublisher(fixture, "publish_runtime_artifacts session");

  expect(result.exitCode).not.toBe(0);
  expect(await Bun.file(evidence).text()).toBe("preserve");
});

test("startup lock preparation rejects a symlink without truncating its target", async () => {
  const fixture = await createFixture();
  const evidence = join(fixture.runtimeDirectory, "startup-evidence");
  const lock = join(fixture.runtimeDirectory, "ags-bundled-start.lock");
  await writeFile(evidence, "preserve");
  await symlink(evidence, lock);

  const result = runPublisher(
    fixture,
    `require_private_runtime_directory || exit 1
prepare_runtime_lock "$XDG_RUNTIME_DIR/ags-bundled-start.lock"`,
  );

  expect(result.exitCode).not.toBe(0);
  expect(await Bun.file(evidence).text()).toBe("preserve");
});

test("concurrent first publication serializes through the shared lock", async () => {
  const fixture = await createFixture();
  const command = `source "$1"; publish_runtime_artifacts source-host`;
  const processes = Array.from({ length: 2 }, () =>
    Bun.spawn({
      cmd: ["bash", "-c", command, "runtime-artifacts-concurrency-test", publisher],
      env: fixture.environment,
      stderr: "pipe",
      stdout: "pipe",
    }),
  );

  const exitCodes = await Promise.all(processes.map((process) => process.exited));
  expect(exitCodes).toEqual([0, 0]);
});

test("the first and cached session run the decoded module with AGS's GJS and GTK runtime", async () => {
  const fixture = await createFixture();
  const root = dirname(fixture.configDirectory);
  const map = "//# sourceMappingURL=data:application/json;base64,e30=";
  const payload = `const example = \`\n${map}\n\`;\nprint('ready');\n`;
  const encoded = btoa(`#!/usr/bin/env -S ags run\n${payload}${map}\n`);
  const gtk = "/nix/store/0123456789abcdef0123456789abcdef-gtk4-layer-shell-1/lib/libgtk4-layer-shell.so";
  const gjs = "/nix/store/0123456789abcdef0123456789abcdef-gjs-1/bin/gjs";
  const wrapper = [
    "#!/bin/bash",
    'file="${XDG_RUNTIME_DIR:-/tmp}/IyEvdX-ags.js"',
    "",
    "/bin/cat <<EOF | /bin/base64 --decode > $file",
    encoded,
    "EOF",
    "",
    `LD_PRELOAD="${gtk}" ${gjs} -m $file $@`,
  ].join("\n");
  await writeFile(join(root, "wrapper"), wrapper);
  await writeExecutable(join(root, "bin", "ags"), `#!/usr/bin/env bash
echo build >> "$AGS_CONFIG_DIR/builds"
cp "$AGS_CONFIG_DIR/../wrapper" "\${@: -1}"
chmod 755 "\${@: -1}"
`);
  for (const dir of [await session(fixture), await session(fixture)]) {
    const host = join(dir, "ags-bundled-executable");
    expect(await Bun.file(host).text()).toBe(`#!/usr/bin/env -S LD_PRELOAD=${gtk} ${gjs} -m\n${payload}`);
    expect((await stat(host)).mode & 0o777).toBe(0o700);
    expect(await Bun.file(join(dir, "ags-about-this-pc-executable")).text()).toBe(wrapper);
  }
  expect(await builds(fixture)).toBe(2);
});

test("the launcher checks the running instance even on an idle Hyprland socket", async () => {
  const fixture = await createFixture();
  const root = dirname(fixture.configDirectory);
  await mkdir(join(root, ".config"));
  await symlink(fixture.configDirectory, join(root, ".config/ags"));
  await symlink(dirname(publisher), join(fixture.configDirectory, "scripts"));
  await writeExecutable(join(root, "bin", "ags"), '#!/bin/sh\n[ "$1" = list ] || exit 1\necho ags-bundled\n');
  const directory = join(fixture.runtimeDirectory, "hypr/idle");
  await mkdir(directory, { recursive: true });
  const listener = Bun.listen({
    unix: join(directory, ".socket2.sock"),
    socket: { data() {} },
  });
  try {
    const result = Bun.spawnSync({
      cmd: ["timeout", "2s", "bash", resolve(dirname(publisher), "../start-daemons.sh")],
      env: { ...fixture.environment, HOME: root, HYPRLAND_INSTANCE_SIGNATURE: "idle" },
    });
    expect(result.exitCode).toBe(0);
    expect(await Bun.file(join(fixture.runtimeDirectory, "ags-daemons.log")).text())
      .toContain("Bundled daemon already running: ags-bundled");
  } finally {
    listener.stop(true);
  }
});
