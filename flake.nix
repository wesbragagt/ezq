{
  description = "EZQ: virtual PipeWire sinks, each with its own parametric EQ";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.11";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      eachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      tools = pkgs: [ pkgs.pipewire pkgs.wireplumber pkgs.systemd ];
    in
    {
      packages = eachSystem (pkgs: rec {
        default = ezq;
        ezq = pkgs.stdenv.mkDerivation {
          pname = "ezq";
          version = "0.1.0";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [ ./native ./src ./assets ./package.json ];
          };

          nativeBuildInputs = [ pkgs.makeWrapper pkgs.copyDesktopItems ];

          # The plugin is copied out of the store, so it must not look for its libm there.
          env.NIX_DONT_SET_RPATH = "1";
          buildPhase = ''
            runHook preBuild
            mkdir -p build
            $CC -O2 -Wall -Wextra -Werror -fPIC -shared -fvisibility=hidden -o build/ezq_eq.so native/ezq_eq.c -lm
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            mkdir -p $out/share/ezq
            cp -r src package.json $out/share/ezq
            install -Dm444 build/ezq_eq.so $out/lib/ladspa/ezq_eq.so
            install -Dm444 assets/ezq.svg $out/share/icons/hicolor/scalable/apps/ezq.svg
            makeWrapper ${pkgs.lib.getExe pkgs.electron} $out/bin/ezq \
              --add-flags $out/share/ezq \
              --set EZQ_PLUGIN $out/lib/ladspa/ezq_eq.so \
              --prefix PATH : ${pkgs.lib.makeBinPath (tools pkgs)}
            makeWrapper ${pkgs.lib.getExe pkgs.electron} $out/bin/ezq-mcp \
              --add-flags $out/share/ezq/src/main/bridge.js \
              --set ELECTRON_RUN_AS_NODE 1 \
              --set-default EZQ_COMMAND $out/bin/ezq
            runHook postInstall
          '';

          desktopItems = [
            (pkgs.makeDesktopItem {
              name = "ezq";
              desktopName = "EZQ";
              comment = "Audio sinks with their own equalizer";
              exec = "ezq";
              icon = "ezq";
              categories = [ "AudioVideo" "Audio" "Mixer" ];
              keywords = [ "equalizer" "eq" "sink" ];
              startupWMClass = "ezq";
            })
          ];

          meta = {
            description = "Virtual PipeWire sinks, each with its own parametric EQ";
            license = pkgs.lib.licenses.mit;
            platforms = systems;
            mainProgram = "ezq";
          };
        };
      });

      apps = eachSystem (pkgs: {
        ezq-mcp = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.ezq}/bin/ezq-mcp";
          meta.description = "Connects an MCP client to EZQ";
        };
      });

      devShells = eachSystem (pkgs: {
        default = pkgs.mkShell {
          packages = tools pkgs ++ [ pkgs.nodejs_22 pkgs.electron pkgs.dbus pkgs.xorg.xorgserver ];
        };
      });
    };
}
