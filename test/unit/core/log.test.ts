import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, redact, redactText, rotatingFileSink } from "../../../src/core/log.ts";

describe("redaction", () => {
  test("drops values of secret keys at any depth", () => {
    expect(
      redact({
        headers: { Authorization: "Bearer abc", Cookie: "sp_dc=x", accept: "json" },
        refresh_token: "r",
      }),
    ).toEqual({
      headers: { Authorization: "[redacted]", Cookie: "[redacted]", accept: "json" },
      refresh_token: "[redacted]",
    });
  });

  test("scrubs secret query params but keeps the rest of the URL", () => {
    expect(redactText("GET https://x.googlevideo.com/videoplayback?expire=1&sig=AAA&n=b#t")).toBe(
      "GET https://x.googlevideo.com/videoplayback?expire=1&sig=[redacted]&n=b#t",
    );
    expect(redactText("http://127.0.0.1:8000/callback?code=abc&state=s")).toBe(
      "http://127.0.0.1:8000/callback?code=[redacted]&state=s",
    );
  });

  test("scrubs headers, bearer tokens and session cookies inside free text", () => {
    expect(redactText("Cookie: sp_dc=abc; other=1")).toBe("Cookie: [redacted]");
    expect(redactText("token Bearer eyJ.abc-def")).toBe("token Bearer [redacted]");
    expect(redactText("jar SAPISID=xyz; __Secure-3PAPISID=q; PREF=1")).toBe(
      "jar SAPISID=[redacted]; __Secure-3PAPISID=[redacted]; PREF=1",
    );
  });

  test("errors keep message and stack, redacted", () => {
    const out = redact(new Error("failed https://a/b?token=t")) as { message: string };
    expect(out.message).toBe("failed https://a/b?token=[redacted]");
  });
});

describe("logger", () => {
  test("writes NDJSON with bindings, filters below level, redacts fields", () => {
    const lines: string[] = [];
    const log = createLogger({
      level: "info",
      sinks: [{ write: (l) => lines.push(l) }],
      now: () => 0,
    }).child({ mod: "t" });
    log.debug("hidden");
    log.info("hi", { cookie: "c", n: 1 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      t: "1970-01-01T00:00:00.000Z",
      level: "info",
      msg: "hi",
      mod: "t",
      cookie: "[redacted]",
      n: 1,
    });
  });

  test("file sink rotates past maxBytes and keeps N files", () => {
    const dir = mkdtempSync(join(tmpdir(), "wv-log-"));
    const file = join(dir, "wvd.log");
    const sink = rotatingFileSink(file, 100, 2);
    const line = `${"x".repeat(59)}\n`; // 60 bytes: two never fit in 100
    for (let i = 0; i < 4; i++) sink.write(line);
    expect(readFileSync(file, "utf8")).toBe(line);
    expect(readFileSync(`${file}.1`, "utf8")).toBe(line);
    expect(existsSync(`${file}.2`)).toBe(true);
    expect(existsSync(`${file}.3`)).toBe(false);
  });
});
