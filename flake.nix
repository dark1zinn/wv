{
  description = "A Nix-flake-based Bun development environment";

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
          }
        );
    in
    {
      devShells = forEachSupportedSystem (
        { pkgs, system }:
        {
          default = pkgs.mkShellNoCC {
            packages = [
              inputs.bun.packages.${system}."1.5.0"
              inputs.self.formatter.${system}
              # External tools wv drives at runtime
              pkgs.mpv
              pkgs.ffmpeg
              pkgs.nodejs_24
              pkgs.yt-dlp
              # Signs and verifies the spotify-web manifest release asset
              pkgs.minisign
            ];
            # Bun.secrets dlopens libsecret and glib for the OS keyring.
            LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [
              pkgs.libsecret
              pkgs.glib
            ];
          };
        }
      );

      formatter = forEachSupportedSystem ({ pkgs, ... }: pkgs.nixfmt-tree);
    };
}
