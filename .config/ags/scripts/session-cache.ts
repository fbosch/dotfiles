// Called under the runtime publisher's flock. Only a complete, verified pair is reusable.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const names = ["ags-bundled-executable", "ags-about-this-pc-executable"];
const uid = userInfo().uid;

function fingerprint(config: string) {
  const hash = new Bun.CryptoHasher("sha256");
  const seen = new Set<string>();
  function include(path: string) {
    hash.update(path + "\0");
    if (!existsSync(path)) {
      hash.update("missing\0");
      return;
    }
    const actual = realpathSync.native(path);
    hash.update(actual + "\0");
    if (seen.has(actual) || actual.startsWith("/nix/store/")) return;
    seen.add(actual);
    const info = lstatSync(actual);
    if (info.isFile()) {
      hash.update(Bun.SHA256.hash(readFileSync(actual)));
    } else if (info.isDirectory()) {
      for (const child of readdirSync(actual).sort()) {
        if (!["__tests__", "__benchmarks__", ".git"].includes(child)) include(join(actual, child));
      }
    } else {
      throw new Error("Unsupported bundle input: " + actual);
    }
  }

  include(import.meta.path);
  include(join(import.meta.dir, "runtime-artifacts.sh"));
  for (const tool of ["ags", "ags-bundle-runtime"]) {
    const executable = Bun.which(tool);
    if (!executable) throw new Error("Missing executable: " + tool);
    include(executable);
  }
  // Stow links individual files. Resolution can start at either source root.
  const source = dirname(realpathSync.native(join(config, "config-bundled.tsx")));
  for (const root of new Set([config, source])) {
    for (const name of [
      "config-bundled.tsx",
      "config-about-this-pc.tsx",
      "components",
      "services",
      "styles",
      "tsconfig.json",
      "package.json",
      "bun.lock",
    ]) {
      include(join(root, name));
    }
    include(resolve(root, "../../design-system/tokens.json"));
    const pkg = join(root, "package.json");
    const dependencies = existsSync(pkg)
      ? Object.keys(JSON.parse(readFileSync(pkg, "utf8")).dependencies ?? {})
      : [];
    for (const name of new Set(["ags", "gnim", ...dependencies.sort()]))
      include(join(root, "node_modules", name));
  }
  return hash.digest("hex");
}

function readPrivate(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== uid || info.mode & 0o077) throw new Error("Unsafe cache entry");
  return readFileSync(path);
}

function publish(path: string, data: Uint8Array | string) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function manifest(key: string, blobs: Uint8Array[]) {
  return [key, ...blobs.map((blob) => Bun.SHA256.hash(blob, "hex"))].join("\n");
}

function main(config: string, generation: string, previous: string) {
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ags-session");
  if (!isAbsolute(cache)) return;
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const dir = lstatSync(cache);
  if (!dir.isDirectory() || dir.uid !== uid || dir.mode & 0o077) return;
  const key = fingerprint(config);
  if (previous) {
    // Don't publish under the wrong key if sources changed during compilation.
    if (previous !== key) return;
    const blobs = names.map((name) => readFileSync(join(generation, name)));
    names.forEach((name, i) => publish(join(cache, name), blobs[i]));
    publish(join(cache, "manifest"), manifest(key, blobs));
    return;
  }

  try {
    const saved = readPrivate(join(cache, "manifest")).toString();
    if (saved.startsWith(key + "\n")) {
      const blobs = names.map((name) => readPrivate(join(cache, name)));
      if (saved === manifest(key, blobs)) {
        names.forEach((name, i) => {
          const output = join(generation, name);
          writeFileSync(output, blobs[i], { mode: 0o700 });
          chmodSync(output, 0o700);
        });
        console.log("hit");
        return;
      }
    }
  } catch {
    // Missing or damaged entries are cache misses. The publisher builds both files.
  }
  console.log(key);
}

try {
  main(resolve(Bun.argv[2]), Bun.argv[3], Bun.argv[4]);
} catch (error) {
  console.error("AGS session cache unavailable:", error);
  process.exitCode = 1;
}
