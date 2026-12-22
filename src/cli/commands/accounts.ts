import { defineCommand } from "citty";
import type { RpcClient } from "../../ipc/client.ts";
import type { LoginView, ProviderView } from "../../ipc/protocol.ts";
import {
  type AccountProviderName,
  BrowserNameSchema,
  type BrowserName,
  type LoginMethod,
  LoginMethodSchema,
  type Params,
} from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { STATUS_GLYPHS, type StatusKind } from "../glyphs.ts";
import { pick } from "../picker.ts";
import { BROWSER_LABEL } from "../../tools/browsers.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import { loginLibrespot } from "../librespot.ts";
import { readSecret, watchLines } from "../prompt.ts";
import { findLibrespot, librespotDirs } from "../../tools/librespot.ts";
import { systemToolEnv } from "../../tools/binaries.ts";

/** `wv login`, `wv logout`, `wv accounts` (PLAN §6.6, §16). */

const POLL_MS = 2000;

/** Client environment the daemon needs to open a browser on this display and reach this session's keyring. */
const ENV_KEYS = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

const PASTE_PROMPT: Record<AccountProviderName, string> = {
  "spotify-web": "Paste the sp_dc cookie of open.spotify.com (input hidden): ",
  "spotify-api": "",
  ytmusic: "Paste the Cookie header of a music.youtube.com request (input hidden): ",
};

const STATE_GLYPH: Record<ProviderView["state"], StatusKind> = {
  ok: "ok",
  expiring: "warn",
  anonymous: "info",
  "needs-login": "info",
  error: "error",
  disabled: "info",
};

function clientEnv(
  env: Record<string, string | undefined>,
): NonNullable<Params<"providers.login.begin">["env"]> {
  const out: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  for (const k of ENV_KEYS) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

/** The `wv login` flags that pick what to log in to. */
export interface LoginFlags {
  api?: boolean;
  web?: boolean;
  librespot?: boolean;
  method?: string;
  browser?: string;
  profile?: string;
}

/** What `wv login <service>` logs in to: a provider, or librespot's own Spotify login (no provider, no daemon). */
export function loginTarget(name: string, f: LoginFlags): AccountProviderName | "librespot" {
  const picked = [f.api && "--api", f.web && "--web", f.librespot && "--librespot"].filter(Boolean);
  if (picked.length > 1) throw new CliError(`use only one of ${picked.join(", ")}`, Exit.usage);
  switch (name) {
    case "spotify":
      if (!f.librespot) return f.api ? "spotify-api" : "spotify-web";
      for (const flag of ["method", "browser", "profile"] as const)
        if (f[flag] !== undefined)
          throw new CliError(
            `--${flag} doesn't apply to --librespot (it logs in through Spotify's own page)`,
            Exit.usage,
          );
      return "librespot";
    case "ytmusic":
    case "youtube-music":
      if (picked.length > 0)
        throw new CliError("--api/--web/--librespot only apply to spotify", Exit.usage);
      return "ytmusic";
    default:
      throw new CliError(`unknown service ${name}; expected spotify or ytmusic`, Exit.usage);
  }
}

/** Open a URL in the user's browser, best effort (it's printed too, for SSH sessions). */
function openUrl(url: string) {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  if (!Bun.which(opener)) return;
  try {
    Bun.spawn([opener, url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  } catch {
    // Printing the URL is enough.
  }
}

function since(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

async function waitForLogin(
  ctx: CliContext,
  client: RpcClient,
  first: LoginView,
): Promise<LoginView> {
  let view = first;
  let stopLines = () => {};
  const cancel = () =>
    void client.call("providers.login.cancel", { loginId: first.loginId }).catch(() => {});
  process.once("SIGINT", cancel);
  try {
    if (view.method === "oauth") {
      // Over SSH the browser can't reach this machine's loopback server; the user pastes where it ended up.
      stopLines = watchLines((line) => {
        if (!/^https?:\/\//.test(line)) return;
        void client
          .call("providers.login.complete", { loginId: first.loginId, url: line })
          .catch((e: unknown) => ctx.out.error(`wv: ${(e as Error).message}`));
      });
    }
    while (view.state === "pending") {
      view = await client.call("providers.login.poll", { loginId: first.loginId, waitMs: POLL_MS });
    }
    return view;
  } finally {
    stopLines();
    process.off("SIGINT", cancel);
  }
}

const SITE: Record<AccountProviderName, string> = {
  "spotify-web": "open.spotify.com",
  "spotify-api": "",
  ytmusic: "music.youtube.com",
};

/** Ask which browser to read the login from; null when there's nobody to ask. */
async function askBrowser(
  ctx: CliContext,
  provider: AccountProviderName,
  browsers: BrowserName[],
): Promise<BrowserName | null> {
  if (ctx.out.json || !process.stdin.isTTY || !process.stderr.isTTY) return null;
  const chosen = await pick(
    `Which browser are you logged in to ${SITE[provider]} with?`,
    browsers.map((b) => ({ label: BROWSER_LABEL[b], value: b })),
  );
  if (!chosen) throw new CliError("login canceled", Exit.error);
  return chosen;
}

/** The browsers the daemon found when it couldn't tell which one to use. */
function ambiguousBrowsers(e: unknown): BrowserName[] | null {
  if (!(e instanceof RpcError) || e.code !== RpcCode.AMBIGUOUS) return null;
  return (e.data as { choices: BrowserName[] }).choices;
}

export const login = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "login", description: "Log in to Spotify or YouTube Music" },
    args: {
      service: { type: "positional", required: true, description: "spotify or ytmusic" },
      api: {
        type: "boolean",
        description: "Spotify: the official Web API (OAuth, needs a Client ID)",
      },
      web: { type: "boolean", description: "Spotify: the web player session (default)" },
      librespot: {
        type: "boolean",
        description: "Spotify: log in librespot, the unofficial engine that plays Spotify in wv",
      },
      method: { type: "string", description: "browser, import or paste" },
      browser: {
        type: "string",
        description: "browser to use instead of your default one (chrome, firefox, …)",
      },
      profile: { type: "string", description: "browser profile name or path (import)" },
      open: { type: "boolean", default: true, description: "open the OAuth page in a browser" },
    },
    async run({ args }) {
      const target = loginTarget(args.service, args);
      if (target === "librespot") {
        const { user } = await loginLibrespot({
          ctx,
          binary: () => findLibrespot(systemToolEnv(ctx.paths.binDir)),
          systemCacheDir: librespotDirs(ctx.paths).systemCacheDir,
          openBrowser: (url) => {
            if (args.open) openUrl(url);
          },
        });
        if (ctx.out.json) return ctx.out.data({ provider: "librespot", user });
        ctx.out.print(
          `librespot logged in${user ? ` as ${user}` : ""}; turn it on with wv config set sources.spotify.engine librespot`,
        );
        return;
      }
      const provider = target;
      let method: LoginMethod | undefined;
      if (args.method !== undefined) {
        if (
          !LoginMethodSchema.options.includes(args.method as LoginMethod) ||
          args.method === "oauth"
        )
          throw new CliError(
            `unknown --method ${args.method}; expected browser, import or paste`,
            Exit.usage,
          );
        if (provider === "spotify-api")
          throw new CliError("--method doesn't apply to --api (it always uses OAuth)", Exit.usage);
        method = args.method as LoginMethod;
      }
      let browser: BrowserName | undefined;
      if (args.browser !== undefined) {
        if (!BrowserNameSchema.options.includes(args.browser as BrowserName))
          throw new CliError(
            `unknown --browser ${args.browser}; expected ${BrowserNameSchema.options.join(", ")}`,
            Exit.usage,
          );
        browser = args.browser as BrowserName;
      }
      const params: Params<"providers.login.begin"> = { provider, env: clientEnv(ctx.env) };
      if (method) params.method = method;
      if (browser) params.browser = browser;
      if (args.profile) params.profile = args.profile;
      if (method === "paste") {
        const secret = await readSecret(PASTE_PROMPT[provider]);
        if (!secret) throw new CliError("login canceled", Exit.error);
        params.secret = secret;
      }

      await withDaemon(ctx, async (client) => {
        /** One try; `others` are the browsers left to offer when it fails. */
        const attempt = async (): Promise<{ view: LoginView; others: BrowserName[] }> => {
          const first = await client.call("providers.login.begin", params);
          if (first.warning && !ctx.out.json)
            ctx.out.error(`${ctx.out.style("yellow", "warning:")} ${first.warning}`);
          if (!ctx.out.json && first.state === "pending") {
            if (first.method === "oauth" && first.url) {
              ctx.out.info(`Open this page to approve wv:\n  ${first.url}`);
              if (args.open) openUrl(first.url);
            }
            if (first.message) ctx.out.info(first.message);
          }
          return {
            view: await waitForLogin(ctx, client, first),
            others: first.otherBrowsers ?? [],
          };
        };
        let r = await attempt().catch(async (e: unknown) => {
          const found = ambiguousBrowsers(e);
          const chosen = found && (await askBrowser(ctx, provider, found));
          if (!found || !chosen) throw e;
          params.browser = chosen;
          return { ...(await attempt()), others: found.filter((b) => b !== chosen) };
        });
        while (r.view.state === "failed" && r.others.length > 0) {
          const chosen = await (async () => {
            if (!ctx.out.json) ctx.out.error(`wv: ${r.view.error ?? "the login failed"}`);
            return askBrowser(ctx, provider, r.others);
          })();
          if (!chosen) {
            throw new CliError(
              `login failed; other browsers here: ${r.others.join(", ")} (--browser NAME)`,
              Exit.authRequired,
              { provider, error: r.view.error, otherBrowsers: r.others },
            );
          }
          params.browser = chosen;
          const others = r.others.filter((b) => b !== chosen);
          r = { ...(await attempt()), others };
        }
        const { view } = r;
        if (view.state !== "done") {
          throw new CliError(
            view.state === "canceled"
              ? "login canceled"
              : `login failed: ${view.error ?? "unknown error"}`,
            Exit.authRequired,
            { provider },
          );
        }
        if (ctx.out.json) return ctx.out.data({ ...view });
        ctx.out.print(
          `Logged in to ${provider} as ${view.account?.name ?? "unknown"}; pulling the library in the background`,
        );
      });
    },
  });

export const logout = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "logout",
      description: "Forget a login (spotify logs out of both Spotify providers)",
    },
    args: {
      provider: {
        type: "positional",
        required: true,
        description: "spotify, spotify-web, spotify-api or ytmusic",
      },
    },
    run: ({ args }) => {
      const targets: Record<string, AccountProviderName[]> = {
        spotify: ["spotify-web", "spotify-api"],
        "spotify-web": ["spotify-web"],
        "spotify-api": ["spotify-api"],
        ytmusic: ["ytmusic"],
      };
      const ids = targets[args.provider];
      if (!ids) throw new CliError(`unknown provider ${args.provider}`, Exit.usage);
      return withDaemon(ctx, async (client) => {
        const views: ProviderView[] = [];
        for (const provider of ids) views.push(await client.call("providers.logout", { provider }));
        if (ctx.out.json) return ctx.out.data({ providers: views });
        for (const v of views) ctx.out.print(`Logged out of ${v.id}`);
      });
    },
  });

export const accounts = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "accounts", description: "Account providers, their login state and roles" },
    run: () =>
      withDaemon(ctx, async (client) => {
        const { providers } = await client.call("providers.list", {});
        if (ctx.out.json) return ctx.out.data({ providers });
        const icons = (await ctx.config()).ui.icons;
        for (const p of providers) {
          const glyph = STATUS_GLYPHS[icons][STATE_GLYPH[p.state]];
          const who = p.account ? p.account.name : "";
          const roles = p.roles.length > 0 ? p.roles.join(", ") : "";
          const synced = p.syncedAt ? `synced ${since(p.syncedAt)}` : "";
          const head = `${glyph} ${p.id.padEnd(12)} ${p.state.padEnd(11)} ${who}`;
          const tail = [roles, synced].filter(Boolean).join(" · ");
          ctx.out.print(`${head}${tail ? `  ${ctx.out.style("dim", tail)}` : ""}`);
          if (p.message)
            ctx.out.print(`    ${ctx.out.style(p.state === "error" ? "red" : "dim", p.message)}`);
        }
      }),
  });
