{
  description = "wv-player: terminal music player (the `wv` command)";

  inputs = {
    nixpkgs.url = "https://flakehub.com/f/NixOS/nixpkgs/0.1"; # unstable Nixpkgs
    bun = {
      url = "github:Daste745/nix-bun";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    inputs:

    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      forEachSupportedSystem =
        f:
        inputs.nixpkgs.lib.genAttrs supportedSystems (
          system:
          f {
            inherit system;
            pkgs = import inputs.nixpkgs { inherit system; };
            bun = inputs.bun.packages.${system}."1.5.0";
          }
        );

      # Bun.secrets dlopens libsecret and glib for the OS keyring.
      keyringLibs = pkgs: [
        pkgs.libsecret
        pkgs.glib
      ];
    in
    {
      packages = forEachSupportedSystem (
        { pkgs, bun, ... }:
        let
          inherit (pkgs) lib;
          version = (lib.importJSON ./package.json).version;

          # Fixed-output: `bun install` may use the network, and the result is pinned by hash. Every platform's
          # OpenTUI native package is installed so one hash fits every system. Update the hash after changing
          # bun.lock: set it to lib.fakeHash, build, and copy the hash Nix reports.
          nodeModules = pkgs.stdenvNoCC.mkDerivation {
            pname = "wv-player-node-modules";
            inherit version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./package.json
                ./bun.lock
              ];
            };
            nativeBuildInputs = [ bun ];
            impureEnvVars = lib.fetchers.proxyImpureEnvVars;
            dontConfigure = true;
            buildPhase = ''
              runHook preBuild
              export HOME=$TMPDIR
              bun install --frozen-lockfile --ignore-scripts --no-progress --cpu='*' --os='*' --backend=copyfile
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p $out
              cp -R node_modules $out/
              runHook postInstall
            '';
            dontFixup = true;
            outputHashMode = "recursive";
            outputHashAlgo = "sha256";
            outputHash = "sha256-qwdzmkUCONYa5MKBKl+pMTaL6l2tAoQlpcT+Ozhyo08=";
          };

          runtimePath = lib.makeBinPath [
            pkgs.mpv
            pkgs.ffmpeg
            pkgs.yt-dlp
            pkgs.nodejs_24
          ];
        in
        {
          default = pkgs.stdenvNoCC.mkDerivation {
            pname = "wv-player";
            inherit version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./package.json
                ./bun.lock
                ./bunfig.toml
                ./tsconfig.json
                ./src
                ./scripts/build.ts
                ./packaging/systemd/wv.service
                ./LICENSE
                ./README.md
                ./CHANGELOG.md
              ];
            };

            nativeBuildInputs = [
              bun
              pkgs.makeBinaryWrapper
              pkgs.installShellFiles
            ]
            ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.patchelf;

            # Stripping or rewriting the executable would cut off the program Bun appends to it; the rpath below
            # is set by hand instead.
            dontStrip = true;
            dontPatchELF = true;
            dontConfigure = true;

            buildPhase = ''
              runHook preBuild
              export HOME=$TMPDIR
              cp -R ${nodeModules}/node_modules .
              chmod -R u+w node_modules
              bun scripts/build.ts
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              target=$(bun -e 'process.stdout.write(`''${process.platform}-''${process.arch}`)')
              install -Dm755 dist/wv-$target $out/libexec/wv-player/wv
              ${lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
                # The keyring libraries are found without LD_LIBRARY_PATH, so the daemon has them under systemd too.
                patchelf --add-rpath ${lib.makeLibraryPath (keyringLibs pkgs)} $out/libexec/wv-player/wv
              ''}
              # The daemon and `wv daemon install-service` inherit this PATH.
              makeBinaryWrapper $out/libexec/wv-player/wv $out/bin/wv --prefix PATH : ${runtimePath}

              mkdir -p $out/share/systemd/user
              substitute packaging/systemd/wv.service $out/share/systemd/user/wv.service \
                --replace-fail /usr/bin/wv $out/bin/wv
              installShellCompletion --cmd wv \
                --bash <($out/bin/wv completions bash) \
                --zsh <($out/bin/wv completions zsh) \
                --fish <($out/bin/wv completions fish)
              install -Dm644 LICENSE README.md CHANGELOG.md -t $out/share/doc/wv-player
              runHook postInstall
            '';

            meta = {
              description = "Terminal music player: Spotify and YouTube Music metadata, mpv playback, local library";
              homepage = "https://github.com/dark1zinn/wv";
              license = lib.licenses.asl20;
              mainProgram = "wv";
              platforms = supportedSystems;
            };
          };
        }
      );

      devShells = forEachSupportedSystem (
        {
          pkgs,
          system,
          bun,
        }:
        {
          default = pkgs.mkShellNoCC {
            packages = [
              bun
              inputs.self.formatter.${system}
              # External tools wv drives at runtime
              pkgs.mpv
              pkgs.ffmpeg
              pkgs.nodejs_24
              pkgs.yt-dlp
              # Signs and verifies the spotify-web manifest release asset
              pkgs.minisign
            ];
            LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath (keyringLibs pkgs);
          };
        }
      );

      formatter = forEachSupportedSystem ({ pkgs, ... }: pkgs.nixfmt-tree);
    };
}
