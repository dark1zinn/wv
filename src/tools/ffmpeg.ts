import { open } from "node:fs/promises";

/**
 * ffmpeg retagging of downloaded tracks (PLAN §9.4 "retags the file with canonical metadata"). Audio is always stream
 * copied. Text tags travel through an ffmetadata document on stdin, not argv: an embedded Ogg cover is a base64 string
 * that easily exceeds Linux's 128 KiB per-argument limit. ffmpeg's mp4 and id3v2 muxers can't write iTunes freeform
 * atoms or USLT frames, so those are patched into the file after ffmpeg exits.
 */

export interface TrackTags {
  title: string;
  artists: string[];
  album: string | null;
  albumArtist: string | null;
  year: number | null;
  trackNo: number | null;
  discNo: number | null;
  isrc: string | null;
}

export interface ReplayGain {
  /** dB relative to ffmpeg's ReplayGain reference. */
  gainDb: number;
  /** Linear sample peak, 1 = full scale. */
  peak: number;
}

export type FfmpegErrorKind = "no-space" | "failed" | "canceled";

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly kind: FfmpegErrorKind,
  ) {
    super(message);
    this.name = "FfmpegError";
  }
}

export type RetagFormat = "opus" | "m4a" | "mp3";

const MUXER: Record<RetagFormat, string> = { opus: "opus", m4a: "ipod", mp3: "mp3" };
const STDERR_TAIL_LINES = 5;

/** ffmpeg `-af replaygain` over the whole file → track gain (dB, -18 LUFS reference as ffmpeg computes) and peak. */
export async function measureReplayGain(o: {
  ffmpeg: string;
  file: string;
  signal?: AbortSignal;
}): Promise<ReplayGain> {
  // The filter reports its result at info level, so this is the one invocation that can't run at `-loglevel error`.
  const stderr = await run(
    o.ffmpeg,
    [
      "-nostats",
      "-loglevel",
      "info",
      "-i",
      o.file,
      "-map",
      "0:a:0",
      "-af",
      "replaygain",
      "-f",
      "null",
      "-",
    ],
    o.signal,
  );
  const gain = /track_gain = ([+-]?[\d.]+) dB/.exec(stderr)?.[1];
  const peak = /track_peak = ([\d.]+)/.exec(stderr)?.[1];
  if (gain === undefined || peak === undefined)
    throw new FfmpegError(`ffmpeg printed no ReplayGain result: ${tail(stderr)}`, 0, "failed");
  return { gainDb: Number(gain), peak: Number(peak) };
}

/**
 * Write `input` with canonical tags, cover, lyrics and ReplayGain into `output` (same container/codec; stream copy,
 * never re-encode audio). Overwrites `output`. Every tag, picture and chapter `input` carried is dropped.
 */
export async function retag(o: {
  ffmpeg: string;
  input: string;
  output: string;
  format: RetagFormat;
  tags: TrackTags;
  /** JPEG or PNG file. */
  cover?: string | null;
  /** LRC or plain text. */
  lyrics?: string | null;
  replayGain?: ReplayGain | null;
  signal?: AbortSignal;
}): Promise<void> {
  const { format, tags } = o;
  const cover = o.cover ? await readCover(o.cover) : null;
  const lyrics = o.lyrics ? o.lyrics.replace(/\r\n?/g, "\n") : null;
  const meta: [string, string][] = [["title", tags.title]];
  if (tags.artists.length > 0) meta.push(["artist", tags.artists.join("; ")]);
  const albumArtist = tags.albumArtist || tags.artists[0];
  if (albumArtist) meta.push(["album_artist", albumArtist]);
  if (tags.album) meta.push(["album", tags.album]);
  if (tags.year !== null) meta.push(["date", String(tags.year)]);
  if (tags.trackNo !== null) meta.push(["track", String(tags.trackNo)]);
  if (tags.discNo !== null) meta.push(["disc", String(tags.discNo)]);
  const rg: [string, string][] = o.replayGain
    ? [
        ["REPLAYGAIN_TRACK_GAIN", formatGain(o.replayGain.gainDb)],
        ["REPLAYGAIN_TRACK_PEAK", o.replayGain.peak.toFixed(6)],
      ]
    : [];
  // Tags each muxer can't write itself, patched in after ffmpeg exits.
  const freeform: [string, string][] = [];
  let uslt: Buffer | null = null;

  const args = ["-loglevel", "error", "-y", "-i", o.input];
  if (cover && format !== "opus") args.push("-f", cover.demuxer, "-i", o.cover as string);
  const metaInput = cover && format !== "opus" ? 2 : 1;
  args.push("-f", "ffmetadata", "-i", "pipe:0", "-map", "0:a:0");
  if (cover && format !== "opus") args.push("-map", "1:v:0", "-disposition:v:0", "attached_pic");
  args.push("-c", "copy", "-map_metadata", String(metaInput), "-map_metadata:s", "-1");
  args.push("-map_chapters", "-1");

  if (format === "opus") {
    // The Ogg muxer takes no picture stream; Vorbis comments carry the cover as a FLAC picture block instead.
    if (tags.isrc) meta.push(["ISRC", tags.isrc]);
    if (lyrics) meta.push(["LYRICS", lyrics]);
    meta.push(...rg);
    if (cover) meta.push(["METADATA_BLOCK_PICTURE", flacPictureBlock(cover).toString("base64")]);
  } else if (format === "m4a") {
    if (lyrics) meta.push(["lyrics", lyrics]);
    if (tags.isrc) freeform.push(["ISRC", tags.isrc]);
    freeform.push(...rg);
  } else {
    if (tags.isrc) meta.push(["TSRC", tags.isrc]);
    meta.push(...rg);
    args.push("-id3v2_version", "3", "-write_id3v1", "0");
    if (cover) args.push("-metadata:s:v:0", "comment=Cover (front)");
    if (lyrics) {
      uslt = id3UsltFrame(lyrics);
      // Reserve exactly the frame's size as tag padding, so the frame drops in without shifting the audio.
      args.push("-metadata_header_padding", String(uslt.length));
    }
  }
  args.push("-f", MUXER[format], o.output);

  await run(o.ffmpeg, args, o.signal, new Blob([ffmetadata(meta)]));
  if (freeform.length > 0) await patch(() => appendMp4Freeform(o.output, freeform));
  if (uslt) await patch(() => fillId3Padding(o.output, uslt));
}

/** "+6.40 dB" / "-7.30 dB", as ReplayGain readers expect. */
function formatGain(db: number): string {
  const r = Math.round(db * 100) / 100 || 0;
  return `${r >= 0 ? "+" : ""}${r.toFixed(2)} dB`;
}

function ffmetadata(entries: [string, string][]): string {
  const esc = (s: string) => s.replace(/[=;#\\\n]/g, "\\$&");
  return `;FFMETADATA1\n${entries.map(([k, v]) => `${esc(k)}=${esc(v)}\n`).join("")}`;
}

async function run(
  bin: string,
  args: string[],
  signal: AbortSignal | undefined,
  stdin?: Blob,
): Promise<string> {
  if (signal?.aborted) throw new FfmpegError("ffmpeg canceled", null, "canceled");
  let proc: Bun.Subprocess<Blob | "ignore", "ignore", "pipe">;
  try {
    proc = Bun.spawn([bin, "-nostdin", "-hide_banner", ...args], {
      stdin: stdin ?? "ignore",
      stdout: "ignore",
      stderr: "pipe",
      signal,
      killSignal: "SIGKILL",
    });
  } catch (e) {
    throw new FfmpegError(`can't run ${bin}: ${(e as Error).message}`, null, "failed");
  }
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (signal?.aborted) throw new FfmpegError("ffmpeg canceled", null, "canceled");
  if (code !== 0) {
    const kind = /No space left on device/i.test(stderr) ? "no-space" : "failed";
    throw new FfmpegError(`ffmpeg exited with code ${code}: ${tail(stderr)}`, code, kind);
  }
  return stderr;
}

function tail(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-STDERR_TAIL_LINES).join("\n") || "(no output)";
}

/** Post-ffmpeg patches fail like ffmpeg would, so callers classify one error type. */
async function patch(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof FfmpegError) throw e;
    const err = e as NodeJS.ErrnoException;
    throw new FfmpegError(err.message, null, err.code === "ENOSPC" ? "no-space" : "failed");
  }
}

// ---- Cover image ------------------------------------------------------------------------------------------------

interface Cover {
  data: Buffer;
  mime: "image/jpeg" | "image/png";
  demuxer: "jpeg_pipe" | "png_pipe";
  width: number;
  height: number;
  /** Bits per pixel. */
  depth: number;
  /** Palette size for indexed images, else 0. */
  colors: number;
}

async function readCover(path: string): Promise<Cover> {
  const data = Buffer.from(await Bun.file(path).arrayBuffer());
  const info = data[0] === 0xff && data[1] === 0xd8 ? jpegInfo(data) : pngInfo(data);
  if (!info) throw new FfmpegError(`cover ${path} is not a readable JPEG or PNG`, null, "failed");
  return { data, ...info };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngInfo(b: Buffer): Omit<Cover, "data"> | null {
  if (b.length < 33 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (b.toString("latin1", 12, 16) !== "IHDR") return null;
  const bitDepth = b[24] as number;
  const colorType = b[25] as number;
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  let colors = 0;
  if (colorType === 3) {
    // Palette entries are 8-bit RGB whatever the index width; the PLTE chunk length gives their count.
    for (let off = 8; off + 8 <= b.length;) {
      const len = b.readUInt32BE(off);
      const type = b.toString("latin1", off + 4, off + 8);
      if (type === "PLTE") colors = len / 3;
      if (type === "PLTE" || type === "IDAT") break;
      off += 12 + len;
    }
  }
  return {
    mime: "image/png",
    demuxer: "png_pipe",
    width: b.readUInt32BE(16),
    height: b.readUInt32BE(20),
    depth: colorType === 3 ? 24 : bitDepth * (channels ?? 0),
    colors,
  };
}

function jpegInfo(b: Buffer): Omit<Cover, "data"> | null {
  let off = 2;
  while (off + 4 <= b.length) {
    if (b[off] !== 0xff) return null;
    const marker = b[off + 1] as number;
    if (marker === 0xff) {
      off++; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null; // image data before any frame header
    const len = b.readUInt16BE(off + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof && off + 10 <= b.length) {
      return {
        mime: "image/jpeg",
        demuxer: "jpeg_pipe",
        width: b.readUInt16BE(off + 7),
        height: b.readUInt16BE(off + 5),
        depth: (b[off + 4] as number) * (b[off + 9] as number),
        colors: 0,
      };
    }
    off += 2 + len;
  }
  return null;
}

/** FLAC METADATA_BLOCK_PICTURE body (no block header), type 3 = front cover; what Vorbis comments embed as base64. */
function flacPictureBlock(c: Cover): Buffer {
  const mime = Buffer.from(c.mime, "latin1");
  const head = Buffer.alloc(8 + mime.length + 4 + 16 + 4);
  let off = head.writeUInt32BE(3, 0);
  off = head.writeUInt32BE(mime.length, off);
  off += mime.copy(head, off);
  off = head.writeUInt32BE(0, off); // empty description
  off = head.writeUInt32BE(c.width, off);
  off = head.writeUInt32BE(c.height, off);
  off = head.writeUInt32BE(c.depth, off);
  off = head.writeUInt32BE(c.colors, off);
  head.writeUInt32BE(c.data.length, off);
  return Buffer.concat([head, c.data]);
}

// ---- MP4 freeform atoms -----------------------------------------------------------------------------------------

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function mp4Box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(8 + body.length), Buffer.from(type, "latin1"), body]);
}

/** `----` atom in the com.apple.iTunes namespace: where iTunes, Picard and ffmpeg's demuxer keep non-standard tags. */
function freeformAtom(name: string, value: string): Buffer {
  return mp4Box(
    "----",
    mp4Box("mean", u32(0), Buffer.from("com.apple.iTunes", "latin1")),
    mp4Box("name", u32(0), Buffer.from(name, "utf8")),
    mp4Box("data", u32(1), u32(0), Buffer.from(value, "utf8")), // type 1 = UTF-8
  );
}

interface BoxRef {
  start: number;
  size: number;
  /** 8, or 16 with a 64-bit size. */
  header: number;
}

function boxAt(b: Buffer, off: number, end: number): BoxRef & { type: string } {
  if (off + 8 > end) throw new FfmpegError("malformed MP4 box", null, "failed");
  let size = b.readUInt32BE(off);
  let header = 8;
  if (size === 1) {
    size = Number(b.readBigUInt64BE(off + 8));
    header = 16;
  } else if (size === 0) size = end - off;
  if (size < header || off + size > end) throw new FfmpegError("malformed MP4 box", null, "failed");
  return { start: off, size, header, type: b.toString("latin1", off + 4, off + 8) };
}

function childBox(b: Buffer, parent: BoxRef, type: string, skip = 0): BoxRef {
  const end = parent.start + parent.size;
  for (let off = parent.start + parent.header + skip; off < end;) {
    const box = boxAt(b, off, end);
    if (box.type === type) return box;
    off += box.size;
  }
  throw new FfmpegError(`MP4 has no ${type} box`, null, "failed");
}

/**
 * Append freeform atoms to moov/udta/meta/ilst. ffmpeg writes moov after mdat (no faststart), so growing it moves no
 * sample data and leaves chunk offsets valid: only moov is rewritten, in place.
 */
async function appendMp4Freeform(file: string, entries: [string, string][]): Promise<void> {
  const fh = await open(file, "r+");
  try {
    const fileSize = (await fh.stat()).size;
    const head = Buffer.alloc(16);
    let moov: BoxRef | null = null;
    for (let off = 0; off < fileSize;) {
      const { bytesRead } = await fh.read(head, 0, 16, off);
      if (bytesRead < 8) throw new FfmpegError("malformed MP4 box", null, "failed");
      const short = head.readUInt32BE(0);
      const header = short === 1 ? 16 : 8;
      const size =
        short === 0 ? fileSize - off : short === 1 ? Number(head.readBigUInt64BE(8)) : short;
      if (size < header || size > fileSize - off)
        throw new FfmpegError("malformed MP4 box", null, "failed");
      if (head.toString("latin1", 4, 8) === "moov") moov = { start: off, size, header };
      off += size;
    }
    if (!moov || moov.start + moov.size !== fileSize)
      throw new FfmpegError("MP4 moov box is not at the end of the file", null, "failed");
    const buf = Buffer.alloc(moov.size);
    await fh.read(buf, 0, moov.size, moov.start);
    const root: BoxRef = { start: 0, size: moov.size, header: moov.header };
    const udta = childBox(buf, root, "udta");
    const meta = childBox(buf, udta, "meta");
    const ilst = childBox(buf, meta, "ilst", 4); // meta is a full box: version/flags precede its children
    const atoms = Buffer.concat(entries.map(([k, v]) => freeformAtom(k, v)));
    const ilstEnd = ilst.start + ilst.size;
    const out = Buffer.concat([buf.subarray(0, ilstEnd), atoms, buf.subarray(ilstEnd)]);
    for (const box of [root, udta, meta, ilst]) {
      if (box.header === 16) out.writeBigUInt64BE(BigInt(box.size + atoms.length), box.start + 8);
      else out.writeUInt32BE(box.size + atoms.length, box.start);
    }
    await fh.write(out, 0, out.length, moov.start);
  } finally {
    await fh.close();
  }
}

// ---- ID3v2.3 USLT -----------------------------------------------------------------------------------------------

/** USLT frame, UTF-16 with BOM (the only Unicode encoding ID3v2.3 has), language "XXX" (unknown), empty descriptor. */
function id3UsltFrame(lyrics: string): Buffer {
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.concat([
    Buffer.from([1]),
    Buffer.from("XXX", "latin1"),
    bom,
    Buffer.from([0, 0]),
    bom,
    Buffer.from(lyrics, "utf16le"),
  ]);
  const header = Buffer.alloc(10);
  header.write("USLT", 0, "latin1");
  header.writeUInt32BE(body.length, 4); // v2.3 frame sizes are plain, not syncsafe
  return Buffer.concat([header, body]);
}

/** Write `frame` where the ID3v2.3 tag's padding starts; the tag size stays the same. */
async function fillId3Padding(file: string, frame: Buffer): Promise<void> {
  const fh = await open(file, "r+");
  try {
    const head = Buffer.alloc(10);
    await fh.read(head, 0, 10, 0);
    if (head.toString("latin1", 0, 3) !== "ID3" || head[3] !== 3 || head[5] !== 0)
      throw new FfmpegError("mp3 has no plain ID3v2.3 tag", null, "failed");
    const size = (head[6]! << 21) | (head[7]! << 14) | (head[8]! << 7) | head[9]!;
    const tag = Buffer.alloc(size);
    await fh.read(tag, 0, size, 10);
    let off = 0;
    while (off + 10 <= size && tag[off] !== 0) off += 10 + tag.readUInt32BE(off + 4);
    if (off + frame.length > size || tag.subarray(off, off + frame.length).some((x) => x !== 0))
      throw new FfmpegError("ID3 tag has no room for the lyrics frame", null, "failed");
    await fh.write(frame, 0, frame.length, 10 + off);
  } finally {
    await fh.close();
  }
}
