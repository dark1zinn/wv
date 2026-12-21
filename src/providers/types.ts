/** Provider-facing types (PLAN §6.1). Grows with the providers; only what's implemented lives here. */

export type ProviderId = "local" | "spotify-web" | "spotify-api" | "ytmusic";

export interface AudioFormat {
  codec?: string;
  bitrateKbps?: number;
  container?: string;
}

/** Something an engine can play. */
export type Playable =
  | { kind: "file"; path: string }
  | {
      kind: "url";
      url: string;
      headers?: Record<string, string>;
      expiresAt?: number;
      format?: AudioFormat;
    }
  | { kind: "connect"; uri: string; deviceId: string };
