/** Distro-specific install commands for system dependencies (PLAN §9.3). */

export type SystemPackage = "mpv" | "ffmpeg" | "yt-dlp" | "node" | "librespot" | "libsecret";

export type Distro =
  | "arch"
  | "debian"
  | "fedora"
  | "opensuse"
  | "alpine"
  | "void"
  | "gentoo"
  | "nixos"
  | "macos"
  | "unknown";

/** Map `/etc/os-release` `ID` + `ID_LIKE` to a package-manager family. */
export function detectDistro(
  osRelease: string | null,
  platform: NodeJS.Platform = process.platform,
): Distro {
  if (platform === "darwin") return "macos";
  if (!osRelease) return "unknown";
  const field = (k: string) =>
    new RegExp(`^${k}=["']?([^"'\\n]*)`, "m").exec(osRelease)?.[1]?.toLowerCase().split(/\s+/) ??
    [];
  const ids = [...field("ID"), ...field("ID_LIKE")];
  const families: [Distro, string[]][] = [
    ["nixos", ["nixos"]],
    ["arch", ["arch", "manjaro", "endeavouros", "cachyos", "artix"]],
    ["fedora", ["fedora", "rhel", "centos", "rocky", "almalinux"]],
    ["opensuse", ["opensuse", "suse", "opensuse-tumbleweed", "opensuse-leap"]],
    ["debian", ["debian", "ubuntu", "linuxmint", "pop", "elementary"]],
    ["alpine", ["alpine"]],
    ["void", ["void"]],
    ["gentoo", ["gentoo"]],
  ];
  for (const id of ids) {
    for (const [distro, names] of families) if (names.includes(id)) return distro;
  }
  return "unknown";
}

const NAMES: Record<Distro, Partial<Record<SystemPackage, string>>> = {
  arch: { node: "nodejs" },
  debian: { node: "nodejs", libsecret: "libsecret-1-0" },
  fedora: { node: "nodejs", ffmpeg: "ffmpeg-free" },
  opensuse: { node: "nodejs", libsecret: "libsecret-1-0" },
  alpine: { node: "nodejs" },
  void: { node: "nodejs" },
  gentoo: {
    mpv: "media-video/mpv",
    ffmpeg: "media-video/ffmpeg",
    "yt-dlp": "net-misc/yt-dlp",
    node: "net-libs/nodejs",
    librespot: "media-sound/librespot",
    libsecret: "app-crypt/libsecret",
  },
  nixos: { node: "nodejs_24" },
  macos: { node: "node" },
  unknown: {},
};

const COMMANDS: Record<Exclude<Distro, "unknown">, (pkg: string) => string> = {
  arch: (p) => `sudo pacman -S ${p}`,
  debian: (p) => `sudo apt install ${p}`,
  fedora: (p) => `sudo dnf install ${p}`,
  opensuse: (p) => `sudo zypper install ${p}`,
  alpine: (p) => `sudo apk add ${p}`,
  void: (p) => `sudo xbps-install -S ${p}`,
  gentoo: (p) => `sudo emerge ${p}`,
  nixos: (p) => `nix profile install nixpkgs#${p}`,
  macos: (p) => `brew install ${p}`,
};

export function installHint(pkg: SystemPackage, distro: Distro): string {
  if (distro === "unknown") return `install ${pkg} with your package manager`;
  return COMMANDS[distro](NAMES[distro][pkg] ?? pkg);
}

export async function readOsRelease(): Promise<string | null> {
  for (const file of ["/etc/os-release", "/usr/lib/os-release"]) {
    const f = Bun.file(file);
    if (await f.exists()) return f.text();
  }
  return null;
}
