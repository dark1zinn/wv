import { copyFile, mkdir, open, rename as fsRename, rm } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

/** Where downloads land under `library.root` (PLAN §9.4 "atomically renames it into library.root using library.template"). */

export interface PathFields {
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  year: number | null;
  track: number | null;
  disc: number | null;
}

/** Most filesystems cap a name at 255 bytes; the rest is headroom for " (2)" suffixes and temp names. */
const MAX_COMPONENT_BYTES = 200;
/** Stands in for a placeholder with no value until the literal text around it is cleaned up; never survives sanitizing. */
const EMPTY = "\0";
const SEPARATORS = "\\s\\-–—_.,;:·";

/**
 * library.template → relative path with `.${ext}` appended (`ext` without its dot, e.g. "opus"). Placeholders:
 * {title} {artist} {album_artist} {album} {year} {track} {disc}, with zero padding like {track:02}.
 * Throws on unknown placeholders and on templates that would escape the library root.
 */
export function renderTemplate(template: string, f: PathFields, ext: string): string {
  if (template.startsWith("/")) throw new Error(`library template must be relative: ${template}`);
  const segments = template.split("/");
  if (segments.some((s) => s.trim() === ".." || s.trim() === "."))
    throw new Error(`library template must stay inside the library: ${template}`);
  const title = sanitize(f.title) || "Unknown Title";
  const values: Record<string, string | number | null> = {
    title,
    artist: sanitize(f.artist) || "Unknown Artist",
    album_artist: sanitize(f.albumArtist) || "Unknown Artist",
    album: sanitize(f.album) || "Unknown Album",
    year: f.year,
    track: f.track,
    disc: f.disc,
  };
  const parts: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const rendered = segment.replace(/\{([^{}]*)\}/g, (whole, inner: string) => {
      const m = /^(\w+)(?::0(\d+))?$/.exec(inner);
      if (!m || !Object.hasOwn(values, m[1] as string))
        throw new Error(`unknown placeholder ${whole} in library template`);
      const v = values[m[1] as string];
      if (v === null || v === undefined) return EMPTY;
      return m[2] ? String(v).padStart(Number(m[2]), "0") : String(v);
    });
    const last = i === segments.length - 1;
    const name = sanitize(dropEmpty(rendered));
    if (!last) {
      // A directory level that renders to nothing ("{year}/…" without a year) is skipped, not left as "".
      if (name) parts.push(capBytes(name, MAX_COMPONENT_BYTES));
      continue;
    }
    const suffix = `.${ext}`;
    parts.push(capBytes(name || title, MAX_COMPONENT_BYTES - byteLength(suffix)) + suffix);
  }
  return parts.join("/");
}

/** Remove each empty placeholder with the brackets around it and the separator joining it to its neighbours. */
function dropEmpty(s: string): string {
  if (!s.includes(EMPTY)) return s;
  const sep = `[${SEPARATORS}]*`;
  return s
    .replace(new RegExp(`[(\\[{]\\s*${EMPTY}\\s*[)\\]}]`, "g"), EMPTY)
    .replace(new RegExp(`^${sep}${EMPTY}${sep}`), "")
    .replace(new RegExp(`${sep}${EMPTY}${sep}$`), "")
    .replace(new RegExp(`(${sep})${EMPTY}(${sep})`, "g"), (_, a: string, b: string) =>
      a.length >= b.length ? a : b,
    )
    .replaceAll(EMPTY, "");
}

/** One path component safe on ext4, NTFS, exFAT and APFS: no separators, reserved characters or control codes. */
function sanitize(s: string): string {
  return s
    .replace(/[/\\:*?"<>|]/g, "_")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Truncate to at most `max` UTF-8 bytes on a code point boundary. */
function capBytes(s: string, max: number): string {
  if (byteLength(s) <= max) return s;
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = byteLength(ch);
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  // Truncation can expose a trailing space or dot, which Windows filesystems strip silently.
  return out.replace(/[.\s]+$/, "");
}

/** A free path for `rel` under `root`: `rel` itself, or "name (2).ext", "name (3).ext"… Returns it relative. */
export function freePath(root: string, rel: string, exists: (abs: string) => boolean): string {
  if (!exists(join(root, rel))) return rel;
  const dir = dirname(rel);
  const ext = extname(rel);
  const stem = basename(rel, ext);
  for (let n = 2; ; n++) {
    const suffix = ` (${n})${ext}`;
    const name = capBytes(stem, MAX_COMPONENT_BYTES - byteLength(suffix)) + suffix;
    const candidate = dir === "." ? name : join(dir, name);
    if (!exists(join(root, candidate))) return candidate;
  }
}

/** Seam for tests: cross-filesystem moves can't be produced on demand. */
export interface MoveIo {
  rename(src: string, dest: string): Promise<void>;
}

/**
 * Move `src` to `dest` atomically: rename, or (across filesystems, EXDEV) copy to a temp name in dest's directory,
 * fsync, then rename. Creates parent dirs. Never leaves a partial `dest`. Replaces an existing `dest`.
 */
export async function moveAtomic(
  src: string,
  dest: string,
  io: MoveIo = { rename: fsRename },
): Promise<void> {
  const dir = dirname(dest);
  await mkdir(dir, { recursive: true });
  try {
    await io.rename(src, dest);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
  }
  // Hidden temp name: a library scan running meanwhile must not pick up the half-copied file.
  const tmp = join(dir, `.${basename(dest)}.${process.pid}.${Date.now().toString(36)}.part`);
  try {
    await copyFile(src, tmp);
    const fh = await open(tmp, "r+");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    await io.rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  await rm(src, { force: true });
}
