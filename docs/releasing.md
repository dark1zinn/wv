# Releasing wv

A release is two steps. Pushing a tag `vX.Y.Z` makes GitHub Actions build, test and package every platform into a
**draft** release. Then you sign and publish it from your machine with one command; the minisign key never leaves it.

## Once

- **minisign key** at `~/.minisign/wv.key`. Its public half is `packaging/minisign.pub` and `RELEASE_PUBLIC_KEY` in
  `src/providers/spotify-web/manifest-store.ts`; wv rejects anything signed with another key.
- **GitHub access** for the publish script, one of:
  - `gh auth login` (the script runs `gh auth token`), or
  - a token in `GH_TOKEN`, or
  - a token stored for `github.com` in git's credential helper (the script asks `git credential fill`).

  A fine-grained token needs "Contents: read and write" on `dark1zinn/wv`; a classic token needs `repo`.

- **AUR**: an account with your SSH key, and the package created by the first push of
  `ssh://aur@aur.archlinux.org/wv-player-bin.git`.
- **Homebrew tap**: a repository `dark1zinn/homebrew-wv` (users run `brew install dark1zinn/wv/wv-player`).
- `nix develop` (or direnv) provides Bun and minisign.

## 1. Prepare

1. Set `version` in `package.json` to `X.Y.Z`.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, add a new empty `## [Unreleased]`
   above it, and update the links at the bottom. The release notes are this section; the release workflow fails
   without it.
3. If `bun.lock` changed since the last release, update the Nix dependency hash: set `outputHash` in `flake.nix` to
   `lib.fakeHash`, run `nix build .#default`, and put in the hash Nix reports.
4. If OpenTUI was upgraded, update `BUNDLED_SOURCES` in `scripts/release-lib.ts`; a test says when it doesn't match. A
   new dependency without a license file needs its text in `packaging/licenses/`; the build says so.
5. Run `bun check && bun lint && bun fmt --check && bun test`, commit, and push. Wait for CI to pass.

## 2. Tag

```sh
git tag -a vX.Y.Z -m "wv X.Y.Z"
git push origin vX.Y.Z
gh run watch                     # pick the Release run
```

The workflow checks the tag against `package.json` and the changelog, builds Linux x64 and arm64 and macOS arm64 and
x64 with upstream Bun, smoke-tests each archive (play a generated tone through mpv with no sound device), and creates
the draft with:

- `wv-player-X.Y.Z-{linux-x64,linux-arm64,darwin-arm64,darwin-x64}.tar.gz`
- `source-ffmpeg-*.tar.xz` and `source-opentui-*.tar.gz`: the executables contain FFmpeg under the LGPL (inside
  OpenTUI), which asks for its source next to them
- `SHA256SUMS`
- `spotify-web-manifest.json`

Download an archive from the draft and try it, if you like: `gh release download vX.Y.Z -p '*linux-x64*'`.

## 3. Sign and publish

From the tagged commit:

```sh
bun scripts/release-publish.ts --dry-run     # everything but uploading and publishing
bun scripts/release-publish.ts               # for real
```

The script:

1. downloads the draft's assets into `dist/publish/vX.Y.Z/`,
2. checks every archive against `SHA256SUMS`,
3. signs `SHA256SUMS` and `spotify-web-manifest.json` with minisign (it asks for the key's password twice; use
   `--key <path>` for a key elsewhere),
4. verifies both signatures against wv's release key,
5. uploads `SHA256SUMS.minisig` and `spotify-web-manifest.json.minisig`, downloads them again and re-verifies,
6. writes the new version and hashes into `packaging/aur/PKGBUILD`, `packaging/aur/.SRCINFO` and
   `packaging/homebrew/wv-player.rb`,
7. publishes the release as the latest one and checks that `releases/latest` points at it: `wv update-manifests`
   downloads `releases/latest/download/spotify-web-manifest.json` and its signature from there.

It stops at the first problem and publishes nothing. Running it again is safe while the release is a draft.

## 4. Packages

```sh
git add packaging && git commit -m "packaging: wv-player X.Y.Z" && git push

# AUR
git clone ssh://aur@aur.archlinux.org/wv-player-bin.git /tmp/aur-wv
cp packaging/aur/PKGBUILD packaging/aur/.SRCINFO /tmp/aur-wv/
git -C /tmp/aur-wv commit -am "X.Y.Z" && git -C /tmp/aur-wv push

# Homebrew tap
git clone git@github.com:dark1zinn/homebrew-wv.git /tmp/tap-wv
mkdir -p /tmp/tap-wv/Formula && cp packaging/homebrew/wv-player.rb /tmp/tap-wv/Formula/
git -C /tmp/tap-wv add Formula && git -C /tmp/tap-wv commit -m "wv-player X.Y.Z" && git -C /tmp/tap-wv push
```

On an Arch machine, `makepkg --printsrcinfo` in the AUR checkout should print the `.SRCINFO` you copied, and
`brew audit --strict dark1zinn/wv/wv-player` checks the formula (after `brew trust dark1zinn/wv`; ignore its complaint
that `version` is redundant, the download addresses are built from it). Nix users build from the tagged source and need
nothing.

## When something fails

- **The workflow failed before the draft:** fix it, then move the tag: `git tag -d vX.Y.Z`,
  `git push origin :refs/tags/vX.Y.Z`, tag again and push. A failed job can also be re-run from the Actions page when
  the failure wasn't in the code.
- **A draft exists but is wrong:** `gh release delete vX.Y.Z --yes`, then move the tag as above.
- **After publishing:** don't change the archives; release `X.Y.Z+1`.

## Manifest updates without a release

The spotify-web manifest can change without a new wv. Edit `src/providers/spotify-web/manifest.json`, commit, then
replace the latest release's copy:

```sh
bun scripts/sign-manifest.ts                 # dist/spotify-web-manifest.json and .minisig
gh release upload vX.Y.Z dist/spotify-web-manifest.json dist/spotify-web-manifest.json.minisig --clobber
```

Users get it with `wv update-manifests`.
