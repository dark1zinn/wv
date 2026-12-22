# This repository is the tap: HomebrewFormula links to this directory (docs/install/homebrew.md, docs/releasing.md).
# scripts/release-publish.ts updates the version and hashes.
# The command is `wv`. homebrew-core's `wv` formula (a Microsoft Word converter) installs other commands (wvWare,
# wvHtml, ...), so both can be installed side by side.
class WvPlayer < Formula
  desc "Terminal music player: Spotify and YouTube Music metadata, mpv playback"
  homepage "https://github.com/dark1zinn/wv"
  version "0.1.0"
  license "Apache-2.0"

  depends_on "ffmpeg"
  depends_on "mpv"

  on_macos do
    on_arm do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-darwin-arm64.tar.gz"
      sha256 "abe8f1bc657e6b946f04a9599ad4f67118db96acb03af07eba6d44010f82b8cb"
    end
    on_intel do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-darwin-x64.tar.gz"
      sha256 "8b74fb607ee8cd35c4c45d6afcef37a82d1afca26b49cd7e1b16ccf33b4f7aa2"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-linux-arm64.tar.gz"
      sha256 "9df0dff4afd4a1ab6fde3bf8f44c65ee944ccc4744bc5cac4f423e35f35edc13"
    end
    on_intel do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-linux-x64.tar.gz"
      sha256 "efd64a7df777b44f21e4e165e0020b34e4eed4a522d96ef6babbb50d9bebbbff"
    end
  end

  def install
    bin.install "wv"
    bash_completion.install "completions/wv.bash" => "wv"
    zsh_completion.install "completions/_wv"
    fish_completion.install "completions/wv.fish"
    pkgshare.install "completions/wv-completions.nu"
    doc.install "README.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES.md"
  end

  def caveats
    <<~EOS
      yt-dlp (downloads, some streams) is optional: `brew install yt-dlp`, or let `wv doctor --fix` install it.
      macOS support is experimental. Start the daemon at login with `brew services start wv-player`.
    EOS
  end

  # `wv daemon stop` exits cleanly and the daemon stays stopped; only crashes restart it.
  service do
    run [opt_bin/"wv", "daemon"]
    keep_alive successful_exit: false
    environment_variables PATH: std_service_path_env
    process_type :interactive
    error_log_path var/"log/wv-player.log"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/wv --version")
  end
end
