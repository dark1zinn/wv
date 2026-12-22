# Nix

The flake builds wv from source for `x86_64-linux`, `aarch64-linux` and `aarch64-darwin` (experimental). The package
finds mpv, ffmpeg, yt-dlp, Node.js and libsecret on its own; nothing else has to be installed. It includes completions
for bash, zsh and fish, and a systemd user unit.

Flakes have to be enabled: `experimental-features = nix-command flakes` in `nix.conf`.

## Try it

```sh
nix run github:dark1zinn/wv                  # the full-screen interface
nix run github:dark1zinn/wv -- doctor        # any command, after --
nix shell github:dark1zinn/wv                # a shell with wv in it
```

`github:dark1zinn/wv/v0.1.0` picks a release instead of the newest code.

## Install into your profile

```sh
nix profile install github:dark1zinn/wv
nix profile upgrade wv                       # update
nix profile remove wv                        # remove
```

## As a flake input

Add wv to your flake's inputs:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    wv.url = "github:dark1zinn/wv/v0.1.0";
    # Optional: use your nixpkgs, so mpv and ffmpeg aren't downloaded twice.
    wv.inputs.nixpkgs.follows = "nixpkgs";
  };
}
```

The package is `wv.packages.<system>.default`.

### NixOS

```nix
{
  outputs =
    { nixpkgs, wv, ... }:
    {
      nixosConfigurations.my-machine = nixpkgs.lib.nixosSystem {
        system = "x86_64-linux";
        modules = [
          ./configuration.nix
          (
            { pkgs, ... }:
            let
              wv-player = wv.packages.${pkgs.stdenv.hostPlatform.system}.default;
            in
            {
              environment.systemPackages = [ wv-player ];

              # Optional: start the daemon at login.
              systemd.packages = [ wv-player ];
              systemd.user.services.wv.wantedBy = [ "default.target" ];
            }
          )
        ];
      };
    };
}
```

### home-manager

Pass the flake's inputs to your modules with `extraSpecialArgs = { inherit inputs; };`, then:

```nix
{ inputs, pkgs, ... }:
let
  wv-player = inputs.wv.packages.${pkgs.stdenv.hostPlatform.system}.default;
in
{
  home.packages = [ wv-player ];

  # Optional: start the daemon at login.
  systemd.user.services.wv = {
    Unit.Description = "wv music player daemon";
    Service = {
      ExecStart = "${wv-player}/bin/wv daemon";
      Restart = "on-failure";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Optional: settings. wv then can't change them itself (`wv config set`, the Settings view).
  xdg.configFile."wv/config.toml".source = (pkgs.formats.toml { }).generate "wv-config.toml" {
    ui.keymap = "vim";
    ui.icons = "unicode";
  };
}
```

### In a development shell or another package

```nix
pkgs.mkShell {
  packages = [ wv.packages.${pkgs.stdenv.hostPlatform.system}.default ];
}
```

## Update

```sh
nix flake update wv          # with a release in the URL, change the version there first
sudo nixos-rebuild switch    # or: home-manager switch
wv daemon restart
```

## Flakes not enabled?

```sh
nix --extra-experimental-features 'nix-command flakes' run github:dark1zinn/wv
```
