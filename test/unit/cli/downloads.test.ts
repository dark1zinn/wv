import { expect, test } from "bun:test";
import {
  applyEvent,
  countsLine,
  type DownloadEvent,
  enqueueRequest,
  enqueueSummary,
  followState,
  formatSpeed,
  isActive,
  jobLine,
  mergeList,
  parseFormat,
  parseIds,
  parseLimit,
  parseStatuses,
  sortJobs,
} from "../../../src/cli/downloads.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";
import { createOut } from "../../../src/cli/output.ts";
import type { DownloadView, TrackInfo } from "../../../src/ipc/protocol.ts";

const out = createOut(
  { json: false, color: "never", quiet: false, verbose: false, noDaemon: false },
  { stdout: { write: () => true }, stderr: { write: () => true }, env: {} },
);

const NOW = 1_800_000_000_000;

const track: TrackInfo = {
  id: 7,
  title: "Windowlicker",
  artists: ["Aphex Twin"],
  album: "Windowlicker",
  year: 1999,
  durationMs: 366_000,
  source: "ytmusic",
  path: null,
  services: ["ytmusic"],
  local: false,
  liked: [],
  confidence: null,
};

function job(id: number, over: Partial<DownloadView> = {}): DownloadView {
  return {
    id,
    trackId: 7,
    track,
    status: "queued",
    format: "opus",
    progress: 0,
    speedBps: null,
    etaS: null,
    attempts: 0,
    error: null,
    path: null,
    nextAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function event(id: number, over: Partial<DownloadEvent> = {}): DownloadEvent {
  const { track: _, ...rest } = job(id, over);
  return rest;
}

function usage(fn: () => unknown): CliError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exit).toBe(Exit.usage);
    return e as CliError;
  }
  throw new Error("expected a usage error");
}

test("enqueueRequest maps each mode to one request", () => {
  expect(enqueueRequest({ query: "windowlicker", track: true, source: "ytmusic" })).toEqual({
    query: "windowlicker",
    kinds: ["track"],
    source: "ytmusic",
  });
  expect(enqueueRequest({ query: "selected ambient", album: true, artist: true })).toEqual({
    query: "selected ambient",
    kinds: ["album", "artist"],
  });
  expect(enqueueRequest({ query: "", playlist: " Chill " })).toEqual({ playlist: "Chill" });
  expect(enqueueRequest({ query: "", liked: true, service: "spotify" })).toEqual({
    liked: true,
    service: "spotify",
  });
  expect(enqueueRequest({ query: "", liked: true })).toEqual({ liked: true });
  expect(enqueueRequest({ query: "", current: true })).toEqual({ current: true });
});

test("enqueueRequest rejects zero or several modes and misplaced flags", () => {
  usage(() => enqueueRequest({ query: "" }));
  usage(() => enqueueRequest({ query: "x", current: true }));
  usage(() => enqueueRequest({ query: "", liked: true, playlist: "Chill" }));
  usage(() => enqueueRequest({ query: "", playlist: "  " }));
  usage(() => enqueueRequest({ query: "", current: true, album: true }));
  usage(() => enqueueRequest({ query: "", playlist: "Chill", source: "local" }));
  usage(() => enqueueRequest({ query: "x", service: "spotify" }));
  usage(() => enqueueRequest({ query: "", liked: true, service: "tidal" }));
  usage(() => enqueueRequest({ query: "x", source: "spotify" }));
});

test("flag parsers accept valid values and reject the rest", () => {
  expect(parseFormat(undefined)).toBeUndefined();
  expect(parseFormat("m4a")).toBe("m4a");
  usage(() => parseFormat("flac"));
  expect(parseStatuses("queued, failed,queued")).toEqual(["queued", "failed"]);
  usage(() => parseStatuses("queued,paused"));
  usage(() => parseStatuses(","));
  expect(parseLimit("50")).toBe(50);
  usage(() => parseLimit("0"));
  usage(() => parseLimit("2.5"));
  expect(parseIds(["3", "12", "3"])).toEqual([3, 12]);
  usage(() => parseIds(["0"]));
  usage(() => parseIds(["-1"]));
  usage(() => parseIds(["1e3"]));
});

test("enqueueSummary: counts, skip reasons and nothing new", () => {
  expect(enqueueSummary({ ids: [1, 2, 3], skipped: { downloaded: 2, active: 1 } }, out)).toBe(
    "queued 3 downloads (2 already downloaded, 1 already queued) · wv downloads --follow",
  );
  expect(enqueueSummary({ ids: [4], skipped: { downloaded: 0, active: 0 } }, out)).toBe(
    "queued 1 download · wv downloads --follow",
  );
  expect(enqueueSummary({ ids: [], skipped: { downloaded: 5, active: 0 } }, out)).toBe(
    "nothing new to download (5 already downloaded)",
  );
  expect(enqueueSummary({ ids: [], skipped: { downloaded: 0, active: 0 } }, out)).toBe(
    "nothing new to download",
  );
});

test("formatSpeed uses decimal units", () => {
  expect(formatSpeed(512)).toBe("512 B/s");
  expect(formatSpeed(850_400)).toBe("850 kB/s");
  expect(formatSpeed(1_234_567)).toBe("1.2 MB/s");
});

test("jobLine shows what each status needs", () => {
  const running = job(12, { status: "running", progress: 0.429, speedBps: 1_200_000, etaS: 13 });
  expect(jobLine(running, out, "unicode", 3, NOW)).toBe(
    " 12  ↓ Windowlicker — Aphex Twin  opus  42%  1.2 MB/s  ETA 0:13",
  );
  expect(jobLine(job(3, { status: "running", progress: 0 }), out, "ascii", 0, NOW)).toBe(
    "3  -> Windowlicker — Aphex Twin  opus  0%",
  );
  expect(jobLine(job(5), out, "unicode", 0, NOW)).toBe("5  ○ Windowlicker — Aphex Twin  opus");
  expect(jobLine(job(5, { attempts: 1, nextAt: NOW + 90_000 }), out, "unicode", 0, NOW)).toBe(
    "5  ○ Windowlicker — Aphex Twin  opus  retry in 1:30",
  );
  // A wait that has already passed isn't shown.
  expect(jobLine(job(5, { attempts: 1, nextAt: NOW - 1 }), out, "unicode", 0, NOW)).toBe(
    "5  ○ Windowlicker — Aphex Twin  opus",
  );
  expect(
    jobLine(job(6, { status: "failed", error: "HTTP 403", attempts: 3 }), out, "unicode", 0, NOW),
  ).toBe("6  ✗ Windowlicker — Aphex Twin  opus  HTTP 403 (3 attempts)");
  const done = job(7, {
    status: "done",
    format: "mp3",
    path: "/music/Aphex Twin/Windowlicker (1999)/01 - Windowlicker.mp3",
  });
  expect(jobLine(done, out, "unicode", 0, NOW)).toBe(
    "7  ✓ Windowlicker — Aphex Twin  mp3  /music/Aphex Twin/Windowlicker (1999)/01 - Windowlicker.mp3",
  );
  expect(jobLine(job(8, { track: null, trackId: 41 }), out, "unicode", 0, NOW)).toBe(
    "8  ○ track #41  opus",
  );
});

test("countsLine and sortJobs put active work first", () => {
  expect(countsLine({ queued: 5, running: 2, done: 30, failed: 1, canceled: 0 })).toBe(
    "2 running · 5 queued · 1 failed · 30 done",
  );
  expect(countsLine({ queued: 0, running: 0, done: 0, failed: 0, canceled: 0 })).toBe(
    "no downloads",
  );
  const order = sortJobs([
    job(9, { status: "done" }),
    job(8, { status: "queued" }),
    job(7, { status: "failed" }),
    job(6, { status: "running" }),
    job(5, { status: "queued" }),
  ]).map((j) => j.id);
  expect(order).toEqual([6, 8, 5, 7, 9]);
});

test("applyEvent tells status changes from progress ticks and keeps titles", () => {
  const state = followState();
  mergeList(state, {
    jobs: [job(1)],
    counts: { queued: 1, running: 0, done: 0, failed: 0, canceled: 0 },
  });
  expect(applyEvent(state, event(1, { status: "running", updatedAt: NOW + 1 }))).toBe("status");
  expect(state.counts).toMatchObject({ queued: 0, running: 1 });
  expect(state.jobs.get(1)!.track?.title).toBe("Windowlicker");
  expect(
    applyEvent(state, event(1, { status: "running", progress: 0.5, updatedAt: NOW + 2 })),
  ).toBe("progress");
  expect(state.jobs.get(1)!.progress).toBe(0.5);
  // An event older than what's known (a list fetched meanwhile) changes nothing.
  expect(applyEvent(state, event(1, { status: "queued", updatedAt: NOW }))).toBe("stale");
  expect(state.jobs.get(1)!.status).toBe("running");
  expect(applyEvent(state, event(1, { status: "done", updatedAt: NOW + 3 }))).toBe("status");
  expect(isActive(state.counts)).toBe(false);
});

test("a job first seen in an event gets its title and true counts from the next list", () => {
  const state = followState();
  expect(applyEvent(state, event(2, { status: "running", updatedAt: NOW + 5 }))).toBe("new");
  expect(state.jobs.get(2)!.track).toBeNull();
  // The list was read before the event: its job is older, but its title still fills in.
  mergeList(state, {
    jobs: [job(2, { status: "queued", updatedAt: NOW })],
    counts: { queued: 0, running: 1, done: 4, failed: 0, canceled: 0 },
  });
  expect(state.jobs.get(2)).toMatchObject({ status: "running", track: { title: "Windowlicker" } });
  expect(state.counts).toEqual({ queued: 0, running: 1, done: 4, failed: 0, canceled: 0 });
  mergeList(state, {
    jobs: [job(2, { status: "done", updatedAt: NOW + 9 })],
    counts: { queued: 0, running: 0, done: 5, failed: 0, canceled: 0 },
  });
  expect(state.jobs.get(2)!.status).toBe("done");
  expect(isActive(state.counts)).toBe(false);
});
