/** Bytes hashed from each end of a file by `quickHash`. */
const HASH_SPAN = 64 * 1024;

/**
 * sha1 over the first and last 64 KiB plus the size: cheap, and stable across renames and moves. The library scan
 * pairs vanished and new files by it, so every writer of `local_files.quick_hash` must use this.
 */
export async function quickHash(path: string, size: number): Promise<string> {
  const file = Bun.file(path);
  const h = new Bun.CryptoHasher("sha1");
  if (size <= 2 * HASH_SPAN) {
    h.update(await file.arrayBuffer());
  } else {
    h.update(await file.slice(0, HASH_SPAN).arrayBuffer());
    h.update(await file.slice(size - HASH_SPAN, size).arrayBuffer());
  }
  h.update(String(size));
  return h.digest("hex");
}
