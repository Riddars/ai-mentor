import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Header, Pax } from "tar";
import { githubRequest } from "@/lib/github/api";
import { projectExclusion } from "@/lib/curator/snapshot-policy";
import { DEFAULT_LIMITS } from "./workspace";

interface Entry { path: string; size?: number; mode: string; sha: string; type: string }
export class SnapshotBlocked extends Error {
  constructor(reason: string) { super("incomplete_snapshot: " + reason); }
}

/** Pin every read to a Git object. Never label a truncated listing or a missing blob complete. */
export async function downloadTextSnapshot(base: string, sha: string, token: string, dest: string, signal?: AbortSignal) {
  const { tree, truncated } = await githubRequest<{ tree: Entry[]; truncated: boolean }>(
    `${base}/git/trees/${sha}?recursive=1`, { token, signal });
  if (truncated !== false) throw new SnapshotBlocked("GitHub returned an incomplete tree");
  const files = tree.filter(e => e.type === "blob" && /^100(644|755)$/.test(e.mode) && !projectExclusion(e.path, e.size ?? 0));
  if (!files.length) throw new SnapshotBlocked("no eligible project files");
  let bytes = 0;
  for (const { path, size, sha: blob } of files) {
    if (path.split("/").some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part)) ||
        !/^[a-f0-9]{40}$/.test(blob)) throw new SnapshotBlocked("unsafe tree entry");
    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > DEFAULT_LIMITS.maxFileBytes)
      throw new SnapshotBlocked("invalid or oversized file: " + path);
    bytes += size;
  }
  if (bytes > DEFAULT_LIMITS.maxTotalBytes || files.length > DEFAULT_LIMITS.maxFiles)
    throw new SnapshotBlocked(`selected files exceed extraction limits: ${files.length} files, ${bytes} bytes`);

  const tar = await open(dest, "wx", 0o600);
  try {
    for (const entry of files) {
      const blob = await githubRequest<{ encoding: string; content: string }>(`${base}/git/blobs/${entry.sha}`, { token, signal });
      if (blob.encoding !== "base64") throw new Error("Missing Git blob: " + entry.path);
      const body = Buffer.from(blob.content, "base64");
      const oid = createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
      if (body.length !== entry.size || oid !== entry.sha) throw new Error("Git blob mismatch: " + entry.path);
      const path = "snapshot/" + entry.path;
      const header = new Header({ path, type: "File", size: body.length, mode: 0o600 });
      const block = Buffer.alloc(512);
      if (header.encode(block)) await tar.writeFile(new Pax({ path }).encode());
      await tar.writeFile(block);
      await tar.writeFile(body);
      await tar.writeFile(Buffer.alloc((512 - body.length % 512) % 512));
    }
    await tar.writeFile(Buffer.alloc(1024));
  } finally { await tar.close(); }
}
