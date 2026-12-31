import { type FSWatcher, lstatSync, realpathSync, watch } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { MaskedItem } from "./evidence-archive";
import { RECALL_FILE_BYTES } from "./recall-segments";
import { fileStamp, readSavedArtifact } from "./saved-artifact";

interface Verified {
  item: MaskedItem;
  stamp: string;
  digest: string;
  partial: boolean;
}

// Watch events invalidate eagerly, but never prove that a file is unchanged.
// A metadata hit can only rule out a lexical match, never supply evidence.
export class ArchiveValidation {
  private watcher: FSWatcher | undefined;
  private readonly files = new Map<string, Verified>();
  private generation = 0;

  constructor(
    private readonly directory: string,
    start = (path: string) => watch(path, { persistent: false }),
  ) {
    try {
      this.watcher = start(directory);
      this.watcher.on("change", (_event, name) => {
        if (typeof name !== "string" || !name || name === basename(directory)) {
          this.close();
        } else if (name.endsWith(".txt")) {
          this.generation++;
          this.files.delete(name);
        }
      });
      this.watcher.on("error", () => this.close());
      this.watcher.on("close", () => this.close());
    } catch {
      // Watch limits and unsupported filesystems retain the verified-read path.
      this.close();
    }
  }

  close() {
    const watcher = this.watcher;
    this.watcher = undefined;
    this.files.clear();
    watcher?.close();
  }

  canReuse(root: string) {
    if (!this.watcher) return false;
    try {
      return realpathSync(root) === dirname(this.directory) && lstatSync(this.directory).isDirectory();
    } catch {
      return false;
    }
  }

  async read(root: string, item: MaskedItem, digest: (item: MaskedItem, text: string) => string) {
    const generation = this.generation;
    const name = basename(item.path);
    const local = this.watcher && (item.path === join(this.directory, name) ||
      item.path === join(root, basename(this.directory), name));
    const read = await readSavedArtifact(root, item, RECALL_FILE_BYTES, Boolean(local));
    if (local && this.watcher && generation === this.generation && read.stamp) {
      this.files.set(name, {
        item: { ...item }, stamp: read.stamp, digest: digest(item, read.text), partial: read.partial,
      });
    }
    return read;
  }

  async unchanged<T>(item: MaskedItem, misses: ReadonlyMap<string, T>) {
    const name = basename(item.path);
    const prior = this.files.get(name);
    if (!prior || prior.item.path !== item.path || prior.item.entryId !== item.entryId || prior.item.archiveId !== item.archiveId ||
        prior.item.toolName !== item.toolName || prior.item.text !== item.text) return;
    const summary = misses.get(prior.digest);
    if (!summary) return;
    const stat = await lstat(item.path, { bigint: true }).catch(() => undefined);
    if (this.files.get(name) !== prior) return;
    if (stat?.isFile() && fileStamp(stat) === prior.stamp)
      return { summary, partial: prior.partial };
    this.files.delete(name);
  }
}
