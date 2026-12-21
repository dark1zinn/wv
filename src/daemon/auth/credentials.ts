import * as v from "valibot";
import type { Cookie } from "../../tools/cookies.ts";

/** Stored credential shapes (keyring JSON, PLAN §6.6, §22). Parsed on load so a corrupt entry reads as "logged out". */

export const CookiesSchema = v.array(
  v.object({
    name: v.string(),
    value: v.string(),
    domain: v.string(),
    path: v.string(),
    expires: v.number(),
    secure: v.boolean(),
    httpOnly: v.boolean(),
  }),
);

export const SpotifyApiTokensSchema = v.object({
  clientId: v.string(),
  accessToken: v.string(),
  refreshToken: v.string(),
  expiresAt: v.number(),
  issuedAt: v.number(),
  scope: v.string(),
});

export function parseCookies(json: string): Cookie[] | null {
  try {
    const r = v.safeParse(CookiesSchema, JSON.parse(json));
    return r.success ? r.output : null;
  } catch {
    return null;
  }
}

export function parseTokens(json: string): v.InferOutput<typeof SpotifyApiTokensSchema> | null {
  try {
    const r = v.safeParse(SpotifyApiTokensSchema, JSON.parse(json));
    return r.success ? r.output : null;
  } catch {
    return null;
  }
}
