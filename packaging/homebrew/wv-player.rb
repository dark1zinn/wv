# This repository is the tap: HomebrewFormula links to this directory (docs/install/homebrew.md, docs/releasing.md).
# scripts/release-publish.ts updates the version and hashes.
# The command is `wv`. homebrew-core's `wv` formula (a Microsoft Word converter) installs other commands (wvWare,
# wvHtml, ...), so both can be installed side by side.
class WvPlayer < Formula
  desc "Terminal music player: Spotify and YouTube Music metadata, mpv playback"
  homepage "https://github.com/dark1zinn/wv"
  version "0.1.2"
  license "Apache-2.0"

  depends_on "ffmpeg"
  depends_on "mpv"

  on_macos do
    on_arm do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-darwin-arm64.tar.gz"
      sha256 "6c14e9d6c66cd1adc7906d4271d2b5e9c3d4958321c101e98e23c82310db6bf2"
    end
    on_intel do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-darwin-x64.tar.gz"
      sha256 "f8054a810e92148d5dda1aec90ffd54a2640c474841ef2e78713092c617db053"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-linux-arm64.tar.gz"
      sha256 "d5fa640e5519281c5a6552dc50db641e4833e167bd8e49ef3c6f7ee559c93530"
    end
    on_intel do
      url "https://github.com/dark1zinn/wv/releases/download/v#{version}/wv-player-#{version}-linux-x64.tar.gz"
      sha256 "d058de09dd35eaeec168ac3ed7fa7ee30b4cb8631e771eae257d65c11c6e63de"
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
