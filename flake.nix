{
  description = "Pika Pi runtime environments and NixOS modules";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { self, nixpkgs, ... }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
      forSystems = nixpkgs.lib.genAttrs systems;
      linuxSandboxEnv = pkgs: pkgs.lib.optionalAttrs pkgs.stdenv.isLinux (
        let
          cgroupJoin = pkgs.runCommandCC "pika-cgroup-join" { } ''
            mkdir -p "$out/bin"
            "$CC" -std=c17 -O2 -Wall -Wextra -Werror ${./sandbox/cgroup-join.c} -o "$out/bin/pika-cgroup-join"
          '';
        in {
          PIKA_BWRAP = "${pkgs.bubblewrap}/bin/bwrap";
          PIKA_CGROUP_JOIN = "${cgroupJoin}/bin/pika-cgroup-join";
          PIKA_SANDBOX_PROBE = "${pkgs.coreutils}/bin/true";
          PIKA_SANDBOX_PROBE_CLOSURE = "${pkgs.closureInfo { rootPaths = [ pkgs.coreutils ]; }}/store-paths";
        });
      sandboxWrapperFlags = pkgs: env: pkgs.lib.escapeShellArgs (pkgs.lib.flatten (pkgs.lib.mapAttrsToList
        (name: value: [ "--set" name value ]) env));
      foregroundSandboxEnv = pkgs:
        let
          bash = if pkgs.stdenv.isDarwin then pkgs.bash.overrideAttrs (previous: {
            configureFlags = (previous.configureFlags or []) ++ [
              "--disable-job-control"
              "--disable-net-redirections"
              "ac_cv_lib_dl_dlopen=no"
              "ac_cv_func_dlopen=no"
              "ac_cv_func_dlclose=no"
              "ac_cv_func_dlsym=no"
            ];
          }) else pkgs.bash;
          shellPackages = [ bash ] ++ pkgs.lib.optionals pkgs.stdenv.isLinux (
            with pkgs; [ coreutils diffutils findutils gnugrep gnused ]
          );
        in {
          PIKA_FOREGROUND_BASH = "${bash}/bin/bash";
          PIKA_FOREGROUND_CURL = pkgs.lib.getExe pkgs.curl;
          PIKA_FOREGROUND_SHELL_CLOSURE = "${pkgs.closureInfo { rootPaths = shellPackages; }}/store-paths";
          PIKA_FOREGROUND_EGRESS_CLOSURE = "${pkgs.closureInfo { rootPaths = [ (pkgs.lib.getBin pkgs.curl) ]; }}/store-paths";
        } // linuxSandboxEnv pkgs // pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
          PIKA_FOREGROUND_CAT = "${pkgs.coreutils}/bin/cat";
          PIKA_FOREGROUND_SHELL_PATH = pkgs.lib.makeBinPath shellPackages;
        };
      definitions = {
        orchestrator = ./nix/profiles/orchestrator.nix;
        correctness = ./nix/profiles/correctness.nix;
        tests = ./nix/profiles/tests.nix;
      };
    in {
      nixosModules = {
        central = { lib, pkgs, ... }: {
          imports = [ ./nix/modules/central.nix ];
          services.pika-pi.central.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.central;
        };
        project-executor = { lib, pkgs, ... }: {
          imports = [ ./nix/modules/project-executor.nix ];
          services.pika-pi.project-executor.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.project-executor;
        };
        project-service = { config, lib, pkgs, ... }: let
          packages = self.packages.${pkgs.stdenv.hostPlatform.system};
        in {
          imports = [ ./nix/modules/project-service.nix ];
          environment.systemPackages = lib.mkIf config.services.pika-pi.project-service.enable [ packages.device-subscription ];
          services.pika-pi.project-service = {
            package = lib.mkDefault packages.project-service;
            webPackage = lib.mkDefault packages.web;
            snapshotExecutable = lib.mkDefault "${packages.pika-pi}/bin/pika-pi-review-snapshot";
          };
        };
        device = { config, lib, pkgs, ... }: let
          packages = self.packages.${pkgs.stdenv.hostPlatform.system};
          cfg = config.services.pika-pi.device;
        in {
          imports = [ ./nix/modules/device.nix ];
          options.services.pika-pi.device = {
            piReviewProfiles = lib.mkOption {
              type = lib.types.listOf (lib.types.enum [ "orchestrator" "correctness" "tests" ]);
              default = [];
              description = "Packaged Pi review profiles run by this Device.";
            };
            allowFixtureReviews = lib.mkEnableOption "deterministic model responses for packaged review tests";
          };
          config = {
            environment.systemPackages = lib.mkIf cfg.enable [ packages.device-subscription ];
            assertions = lib.optional cfg.enable {
              assertion = cfg.enrollmentOnly || cfg.allowFixtureReviews || lib.all (profile: cfg.profiles.${profile}.modelBroker) cfg.piReviewProfiles;
              message = "Packaged Pi review profiles require the model broker. Configure services.pika-pi.device.modelConfigFile and modelTokenFile, or set allowFixtureReviews for a test Device.";
            };
            services.pika-pi.device = {
              package = lib.mkDefault packages.device;
              profiles = lib.genAttrs cfg.piReviewProfiles (profile: {
                argv = [ (lib.getExe packages.${profile}) "--device-review" ];
                runtimePackages = [ packages.${profile} ];
                modelBroker = lib.mkDefault (cfg.modelConfigFile != null);
                implementationGroupPlan = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.modelBroker);
                reviewSession = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.modelBroker);
                reviewWait = lib.mkDefault (profile == "orchestrator" && cfg.profiles.${profile}.reviewSession);
                reviewTranscript = lib.mkDefault (profile != "orchestrator" && cfg.profiles.${profile}.modelBroker);
                reviewSnapshotOnly = lib.mkDefault true;
                reviewGroundedSynthesis = lib.mkDefault (profile == "orchestrator");
                deviceTimings = true;
              });
            };
          };
        };
      };

      checks = nixpkgs.lib.genAttrs [ "aarch64-linux" "x86_64-linux" ] (system:
        let pkgs = import nixpkgs { inherit system; };
        in {
          device-vm = pkgs.testers.runNixOSTest (import ./nix/tests/device-vm.nix { pika = self; });
          device-cancel-vm = pkgs.testers.runNixOSTest (import ./nix/tests/device-vm.nix {
            pika = self;
            cancellationOnly = true;
          });
          project-service-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-service-vm.nix { pika = self; });
          project-pi-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix { pika = self; });
          project-pi-parallel-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix {
            pika = self;
            parallelReview = true;
          });
          project-pi-parallel-restart-vm = pkgs.testers.runNixOSTest (import ./nix/tests/project-pi-vm.nix {
            pika = self;
            parallelReview = true;
            restartDuringReview = true;
          });
        });

      devShells = forSystems (system:
        let pkgs = import nixpkgs { inherit system; };
        in {
          default = pkgs.mkShell ({
            packages = with pkgs; [ nodejs_24 yarn-berry_4 cargo rustc rustfmt clippy git sqlite ];
            PIKA_TEST_DEVICE_NODE_CLOSURE = "${pkgs.closureInfo { rootPaths = [ pkgs.nodejs_24 ]; }}/store-paths";
          } // foregroundSandboxEnv pkgs);
        });
      packages = forSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          src = pkgs.lib.fileset.toSource {
            root = ./pi-runtime;
            fileset = pkgs.lib.fileset.unions [
              ./pi-runtime/config.ts
              ./pi-runtime/delegation.ts
              ./pi-runtime/sessions.ts
              ./pi-runtime/runtime.ts
              ./pi-runtime/telemetry.ts
              ./pi-runtime/model-requests.ts
              ./pi-runtime/model-budget.ts
              ./pi-runtime/model-pipe.mjs
              ./pi-runtime/central-client.mjs
              ./pi-runtime/review.ts
              ./pi-runtime/review-session.ts
              ./pi-runtime/device-review.ts
              ./pi-runtime/group-plan.ts
              ./pi-runtime/project-turn.ts
              ./pi-runtime/project-entry.mjs
              ./pi-runtime/source-snapshot.ts
              ./pi-runtime/roles.toml
              ./pi-runtime/package.json
              ./pi-runtime/yarn.lock
              ./pi-runtime/.yarnrc.yml
              ./pi-runtime/skills
            ];
          };
          package = builtins.fromJSON (builtins.readFile ./pi-runtime/package.json);
          yarn = pkgs.yarn-berry_4-fetcher;
          yarnOfflineCache = yarn.fetchYarnBerryDeps {
            yarnLock = ./pi-runtime/yarn.lock;
            hash = "sha256-RHjMmweaL33UU0Y0xHlN3NXwzus8MujkSlp9NDxulRE=";
          };
          runtimeFor = { nodejs, piSdkVersion }:
            assert package.dependencies."@earendil-works/pi-coding-agent" == piSdkVersion;
            pkgs.stdenvNoCC.mkDerivation {
              pname = "pika-pi-runtime";
              version = "1";
              inherit src yarnOfflineCache;
              nativeBuildInputs = [ nodejs yarn.yarnBerryConfigHook ];
              env.YARN_ENABLE_SCRIPTS = "0";
              dontBuild = true;
              installPhase = ''
                runHook preInstall
                mkdir -p "$out"
                cp -R node_modules skills config.ts delegation.ts sessions.ts runtime.ts telemetry.ts model-requests.ts model-budget.ts model-pipe.mjs central-client.mjs review.ts review-session.ts device-review.ts group-plan.ts project-turn.ts project-entry.mjs source-snapshot.ts roles.toml package.json "$out/"
                runHook postInstall
              '';
            };
          roleSettings = (builtins.fromTOML (builtins.readFile ./pi-runtime/roles.toml)).roles;
          rolePackage = profile: definition:
            let
              settings = import definition { inherit pkgs; };
              runtime = runtimeFor settings.runtime;
              node = settings.runtime.nodejs;
              inherit (settings) role description;
              executable = "${node}/bin/node";
              manifest = pkgs.writeText "pika-pi-${profile}.json" (builtins.toJSON {
                version = 1;
                inherit profile role executable description;
                definitionPath = "nix/profiles/${profile}.nix";
                definitionSource = builtins.readFile definition;
                flakeSource = builtins.readFile ./flake.nix;
                flakeLockSource = builtins.readFile ./flake.lock;
                nodeVersion = node.version;
                piSdkVersion = settings.runtime.piSdkVersion;
                inherit system;
                inherit (roleSettings.${role}) skills;
                sessionTools = roleSettings.${role}.tools;
                reviewTools = roleSettings.${role}.review_tools;
                tools = roleSettings.${role}.tools ++ roleSettings.${role}.review_tools;
                args = [ "--experimental-import-meta-resolve" "bin/pika-pi-runtime" ];
                runtime = "${runtime}";
              });
            in pkgs.runCommand "pika-pi-${profile}" {
              meta.mainProgram = "pika-pi-runtime";
            } ''
              mkdir -p "$out/bin" "$out/share/pika-pi"
              substitute ${./nix/role-entry.mjs} "$out/bin/pika-pi-runtime" \
                --replace-fail '@executable@' '${executable}' \
                --replace-fail '@profile@' '${profile}' \
                --replace-fail '@role@' '${role}' \
                --replace-fail '@runtime@' '${runtime}'
              chmod +x "$out/bin/pika-pi-runtime"
              substitute ${manifest} "$out/share/pika-pi/runtime.json" \
                --replace-fail '"bin/pika-pi-runtime"' "\"$out/bin/pika-pi-runtime\""
            '';
          cliSettings = import definitions.orchestrator { inherit pkgs; };
          cliRuntime = runtimeFor cliSettings.runtime;
          device-subscription = pkgs.runCommand "pika-pi-device-subscription" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "pika-pi-device-subscription";
          } ''
            mkdir -p "$out/bin" "$out/lib" "$out/libexec"
            cp ${./pi-runtime/device-subscription.mjs} "$out/lib/device-subscription.mjs"
            cp ${./pi-runtime/device-codex-credential.mjs} "$out/lib/device-codex-credential.mjs"
            ln -s ${cliRuntime}/node_modules "$out/lib/node_modules"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/pika-pi-device-subscription" \
              --add-flags "$out/lib/device-subscription.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/libexec/pika-pi-device-codex-credential" \
              --add-flags "$out/lib/device-codex-credential.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          '';
          webYarnOfflineCache = yarn.fetchYarnBerryDeps {
            yarnLock = ./web/yarn.lock;
            missingHashes = ./web/missing-hashes.json;
            hash = "sha256-VSYWs6ZwVkXzZsz6UL+BZ1EbS3G7eHl5S7wcq7npS0k=";
          };
          webAssets = pkgs.stdenvNoCC.mkDerivation {
            pname = "pika-pi-web";
            version = "1";
            src = pkgs.lib.fileset.toSource {
              root = ./web;
              fileset = pkgs.lib.fileset.unions [
                ./web/src ./web/.storybook ./web/index.html ./web/central.html ./web/vite.config.ts
                ./web/vitest.config.ts ./web/tsconfig.json ./web/package.json ./web/yarn.lock ./web/.yarnrc.yml
              ];
            };
            yarnOfflineCache = webYarnOfflineCache;
            missingHashes = ./web/missing-hashes.json;
            nativeBuildInputs = [ pkgs.nodejs_24 pkgs.yarn-berry_4 yarn.yarnBerryConfigHook ];
            buildPhase = ''
              runHook preBuild
              yarn build
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R dist/. "$out/"
              runHook postInstall
            '';
          };
          designCatalog = pkgs.stdenvNoCC.mkDerivation {
            pname = "pika-pi-design-catalog";
            version = "1";
            src = pkgs.lib.fileset.toSource {
              root = ./web;
              fileset = pkgs.lib.fileset.unions [
                ./web/src ./web/.storybook ./web/vite.config.ts
                ./web/tsconfig.json ./web/package.json ./web/yarn.lock ./web/.yarnrc.yml
              ];
            };
            yarnOfflineCache = webYarnOfflineCache;
            missingHashes = ./web/missing-hashes.json;
            nativeBuildInputs = [ pkgs.nodejs_24 pkgs.yarn-berry_4 yarn.yarnBerryConfigHook ];
            buildPhase = ''
              runHook preBuild
              yarn build-storybook
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp -R storybook-static/. "$out/"
              runHook postInstall
            '';
          };
          centralBinary = pkgs.rustPlatform.buildRustPackage {
            pname = "pika-pi-central";
            version = "0.1.0";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./central/Cargo.toml
                ./central/Cargo.lock
                ./central/migrations
                ./central/src
                ./central/tests
                ./domain/Cargo.toml
                ./domain/src
                ./queue/Cargo.toml
                ./queue/migrations
                ./queue/src
              ];
            };
            cargoRoot = "central";
            buildAndTestSubdir = "central";
            cargoLock.lockFile = ./central/Cargo.lock;
            meta.mainProgram = "pika-pi-central";
          };
          central = pkgs.runCommand "${centralBinary.name}-with-web" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            passthru.unwrapped = centralBinary;
            inherit (centralBinary) meta;
          } ''
            mkdir -p "$out/bin"
            makeWrapper ${pkgs.lib.getExe centralBinary} "$out/bin/pika-pi-central" \
              --set-default PIKA_CENTRAL_WEB_ROOT ${webAssets}
          '';
          projectPi = pkgs.runCommand "pika-pi-project-runtime" { nativeBuildInputs = [ pkgs.makeWrapper ]; } ''
            mkdir -p "$out/bin" "$out/lib/pika-pi/pi-runtime" "$out/lib/pika-pi/sandbox" "$out/lib/pika-pi/cli"
            cp ${./pi-runtime/project-broker.mjs} "$out/lib/pika-pi/pi-runtime/project-broker.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/pika-pi/pi-runtime/model-pipe.mjs"
            cp ${./sandbox/cgroup.mjs} "$out/lib/pika-pi/sandbox/cgroup.mjs"
            cp ${./cli/foreground-egress.mjs} "$out/lib/pika-pi/cli/foreground-egress.mjs"
            cp ${./cli/foreground-webfetch.mjs} "$out/lib/pika-pi/cli/foreground-webfetch.mjs"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/pika-pi-project-turn" \
              --add-flags "--experimental-import-meta-resolve ${cliRuntime}/project-entry.mjs" \
              --set PIKA_PROJECT_BASH ${pkgs.bash}/bin/bash
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/pika-pi-project-broker" \
              --add-flags "$out/lib/pika-pi/pi-runtime/project-broker.mjs"
          '';
          projectPiClosure = pkgs.closureInfo { rootPaths = [ projectPi pkgs.bash pkgs.git pkgs.coreutils ]; };
          projectPiEgressClosure = pkgs.closureInfo { rootPaths = [ pkgs.curl ]; };
          projectService = pkgs.rustPlatform.buildRustPackage {
            pname = "pika-pi-service";
            version = "0.1.0";
            passthru.projectPi = projectPi;
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./service/Cargo.toml
                ./service/Cargo.lock
                ./service/src
                ./domain/Cargo.toml
                ./domain/src
              ];
            };
            cargoRoot = "service";
            buildAndTestSubdir = "service";
            cargoLock.lockFile = ./service/Cargo.lock;
            nativeBuildInputs = [ pkgs.makeWrapper ];
            nativeCheckInputs = [ pkgs.git pkgs.sqlite ];
            postInstall = ''
              wrapProgram "$out/bin/pika-pi-service" \
                --set-default PIKA_IMPLEMENTATION_MODEL_GATEWAY_SUBSCRIPTION_HELPER ${device-subscription}/libexec/pika-pi-device-codex-credential \
                --set-default PIKA_PROJECT_PI_RUNTIME ${projectPi}/bin/pika-pi-project-turn \
                --set-default PIKA_PROJECT_PI_BROKER ${projectPi}/bin/pika-pi-project-broker \
                --set-default PIKA_PROJECT_PI_RUNTIME_CLOSURE ${projectPiClosure}/store-paths \
                ${pkgs.lib.optionalString pkgs.stdenv.isLinux "--set-default PIKA_PROJECT_PI_EGRESS_CLOSURE ${projectPiEgressClosure}/store-paths --set-default PIKA_BWRAP ${pkgs.bubblewrap}/bin/bwrap --set-default PIKA_CGROUP_JOIN ${(linuxSandboxEnv pkgs).PIKA_CGROUP_JOIN}"} \
                --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git pkgs.sqlite ]}
            '' + pkgs.lib.optionalString pkgs.stdenv.isDarwin ''
              install -Dm644 ${./nix/examples/macos/pika-pi-project-service.plist} \
                "$out/share/pika-pi/pika-pi-project-service.plist"
            '';
            meta.mainProgram = "pika-pi-service";
          };
          deviceDelegated = pkgs.writeShellScript "pika-pi-device-delegated" (builtins.readFile ./nix/device-delegated.sh);
          device = pkgs.runCommand "pika-pi-device" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "pika-pi-device";
          } ''
            mkdir -p "$out/bin" "$out/lib/pika-pi/device" "$out/lib/pika-pi/sandbox" "$out/lib/pika-pi/pi-runtime"
            ln -s ${deviceDelegated} "$out/bin/pika-pi-device-delegated"
            cp ${./device/daemon.mjs} "$out/lib/pika-pi/device/daemon.mjs"
            cp ${./device/cleanup-outbox.mjs} "$out/lib/pika-pi/device/cleanup-outbox.mjs"
            cp ${./device/model-broker.mjs} "$out/lib/pika-pi/device/model-broker.mjs"
            cp ${./device/runtime-checkpoints.mjs} "$out/lib/pika-pi/device/runtime-checkpoints.mjs"
            cp ${./device/lease.mjs} "$out/lib/pika-pi/device/lease.mjs"
            cp ${./device/sandbox.mjs} "$out/lib/pika-pi/device/sandbox.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/pika-pi/pi-runtime/model-pipe.mjs"
            cp ${./pi-runtime/telemetry.ts} "$out/lib/pika-pi/pi-runtime/telemetry.ts"
            cp ${./pi-runtime/device-subscription.mjs} "$out/lib/pika-pi/pi-runtime/device-subscription.mjs"
            ln -s ${cliRuntime}/node_modules "$out/lib/pika-pi/pi-runtime/node_modules"
            cp ${./sandbox/cgroup.mjs} "$out/lib/pika-pi/sandbox/cgroup.mjs"
            cp ${./sandbox/launch.mjs} "$out/lib/pika-pi/sandbox/launch.mjs"
            cp ${./sandbox/inputs.mjs} "$out/lib/pika-pi/sandbox/inputs.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/pika-pi-device" \
              --add-flags "$out/lib/pika-pi/device/daemon.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt \
              ${pkgs.lib.optionalString pkgs.stdenv.isLinux "--set-default PIKA_BWRAP ${pkgs.bubblewrap}/bin/bwrap"} \
              ${sandboxWrapperFlags pkgs (removeAttrs (linuxSandboxEnv pkgs) [ "PIKA_BWRAP" ])}
          '';
          limaDeviceRuntime = modelBroker:
            let
              roles = builtins.mapAttrs rolePackage definitions;
              profiles = pkgs.writeText "pika-pi-lima-profiles.json" (builtins.toJSON
                (builtins.mapAttrs (_: role: {
                  argv = [ (pkgs.lib.getExe role) "--device-review" ];
                  inherit modelBroker;
                  deviceTimings = true;
                  timeoutMs = 120000;
                  runtimePathsFile = "${pkgs.closureInfo { rootPaths = [ role ]; }}/store-paths";
                  resources = {
                    cpuPercent = 100;
                    memoryBytes = 536870912;
                    maxProcesses = 64;
                  };
                }) roles));
              name = "pika-pi-lima-device-runtime" + pkgs.lib.optionalString modelBroker "-metered";
            in pkgs.runCommand name { meta.mainProgram = "pika-pi-device"; } ''
              mkdir -p "$out/bin" "$out/share/pika-pi"
              ln -s ${device}/bin/pika-pi-device "$out/bin/pika-pi-device"
              ln -s ${device}/bin/pika-pi-device-delegated "$out/bin/pika-pi-device-delegated"
              ln -s ${profiles} "$out/share/pika-pi/profiles.json"
            '';
          project-executor = pkgs.runCommand "pika-pi-project-executor" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "pika-pi-project-executor";
          } ''
            mkdir -p "$out/bin" "$out/lib/pika-pi/device"
            cp ${./device/project-executor.mjs} "$out/lib/pika-pi/device/project-executor.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/pika-pi-project-executor" \
              --add-flags "$out/lib/pika-pi/device/project-executor.mjs" \
              --set-default NODE_EXTRA_CA_CERTS ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
          '';
          installForegroundFiles = pkgs.lib.concatMapStringsSep "\n" (file: ''
            cp ${file} "$out/lib/pika-pi/${baseNameOf (dirOf file)}/${baseNameOf file}"
          '') [
            ./cli/foreground-egress.mjs
            ./cli/foreground-shell.mjs
            ./cli/foreground-webfetch.mjs
            ./device/sandbox.mjs
            ./device/runtime-checkpoints.mjs
            ./device/lease.mjs
            ./sandbox/cgroup.mjs
            ./sandbox/inputs.mjs
            ./sandbox/launch.mjs
          ];
          limaForegroundRuntime = pkgs.runCommand "pika-pi-lima-foreground-runtime" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "pika-pi-foreground-lima-guest";
          } ''
            mkdir -p "$out/bin" "$out/lib/pika-pi/"{cli,device,sandbox,pi-runtime}
            ln -s ${deviceDelegated} "$out/bin/pika-pi-device-delegated"
            ${installForegroundFiles}
            cp ${./cli/foreground-lima-guest.mjs} "$out/lib/pika-pi/cli/foreground-lima-guest.mjs"
            cp ${./pi-runtime/model-pipe.mjs} "$out/lib/pika-pi/pi-runtime/model-pipe.mjs"
            makeWrapper ${pkgs.nodejs_24}/bin/node "$out/bin/pika-pi-foreground-lima-guest" \
              --add-flags "$out/lib/pika-pi/cli/foreground-lima-guest.mjs" \
              --set-default PIKA_BWRAP ${pkgs.bubblewrap}/bin/bwrap \
              ${sandboxWrapperFlags pkgs (removeAttrs (foregroundSandboxEnv pkgs) [ "PIKA_BWRAP" ])}
          '';
          cli = pkgs.runCommand "pika-pi-cli" {
            nativeBuildInputs = [ pkgs.makeWrapper ];
            meta.mainProgram = "pika-pi";
          } ''
            mkdir -p "$out/bin" "$out/lib/pika-pi/cli" "$out/lib/pika-pi/device" "$out/lib/pika-pi/sandbox"
            cp ${./cli/pika-pi.mjs} "$out/lib/pika-pi/cli/pika-pi.mjs"
            cp ${./cli/central-review.mjs} "$out/lib/pika-pi/cli/central-review.mjs"
            cp ${./cli/review-snapshot.mjs} "$out/lib/pika-pi/cli/review-snapshot.mjs"
            cp ${./cli/project-review-snapshot.mjs} "$out/lib/pika-pi/cli/project-review-snapshot.mjs"
            cp ${./cli/foreground.mjs} "$out/lib/pika-pi/cli/foreground.mjs"
            cp ${./cli/foreground-lima.mjs} "$out/lib/pika-pi/cli/foreground-lima.mjs"
            ${installForegroundFiles}
            ln -s ${cliRuntime} "$out/lib/pika-pi/pi-runtime"
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/pika-pi" \
              --add-flags "--experimental-import-meta-resolve $out/lib/pika-pi/cli/pika-pi.mjs" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git ]} \
              ${sandboxWrapperFlags pkgs (foregroundSandboxEnv pkgs)}
            makeWrapper ${cliSettings.runtime.nodejs}/bin/node "$out/bin/pika-pi-review-snapshot" \
              --add-flags "$out/lib/pika-pi/cli/project-review-snapshot.mjs" \
              --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git ]}
          '';
        in {
          default = rolePackage "orchestrator" definitions.orchestrator;
          pika-pi = cli;
          inherit central device device-subscription project-executor;
          project-service = projectService;
          web = webAssets;
          design-catalog = designCatalog;
        }
          // pkgs.lib.optionalAttrs pkgs.stdenv.isLinux {
            lima-device-runtime = limaDeviceRuntime false;
            lima-device-runtime-metered = limaDeviceRuntime true;
            lima-foreground-runtime = limaForegroundRuntime;
          }
          // builtins.mapAttrs rolePackage definitions);
    };
}
