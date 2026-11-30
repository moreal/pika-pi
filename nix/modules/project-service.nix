{ config, lib, pkgs, utils, ... }:
let
  cfg = config.services.pika-pi.project-service;
  stateDirectory = "pika-pi-project";
  statePath = "/var/lib/${stateDirectory}";
  separate = left: right: left != right
    && !(lib.hasPrefix "${left}/" right)
    && !(lib.hasPrefix "${right}/" left);
  runtimePath = value: lib.hasPrefix "/" value
    && lib.all (part: !builtins.elem part [ "" "." ".." ]) (lib.splitString "/" (lib.removePrefix "/" value))
    && separate value "/nix/store"
    && separate value statePath;
  validToolchainName = name: builtins.match "[a-z0-9][a-z0-9_-]{0,63}" name != null;
  projectPiToolchainsFile = pkgs.writeText "pika-pi-project-toolchains.json"
    (builtins.toJSON (lib.mapAttrs
      (_: packages: "${pkgs.closureInfo { rootPaths = packages; }}/store-paths")
      cfg.projectPiToolchains));
  writablePath = value: lib.replaceStrings [ "%" ] [ "%%" ] (builtins.toJSON value);
  modelEnvironment = lib.optionalAttrs (cfg.modelGateway != null) {
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE = cfg.modelGateway.configFile;
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE = "%d/model-executor-token";
  } // lib.optionalAttrs (cfg.modelGateway != null && cfg.modelGateway.subscriptionDirectory != null) {
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_SUBSCRIPTION_DIRECTORY = cfg.modelGateway.subscriptionDirectory;
  } // lib.optionalAttrs (cfg.modelGateway != null && cfg.modelGateway.upstreamTokenFile != null) {
    PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE = "%d/model-upstream-token";
  };
  modelCredentials = [ "model-executor-token:${cfg.modelGateway.executorTokenFile}" ]
    ++ lib.optional (cfg.modelGateway.upstreamTokenFile != null) "model-upstream-token:${cfg.modelGateway.upstreamTokenFile}";
  serviceArgs = [
    "${cfg.package}/bin/pika-pi-service"
    "serve" "127.0.0.1:${toString cfg.port}"
    statePath cfg.webPackage cfg.profilesFile
  ];
  currentCgroup = ''
    group=$(${lib.getExe pkgs.gnused} -n 's/^0:://p' /proc/self/cgroup)
    case "$group/" in
      /|*//*|*/./*|*/../*) echo 'Invalid pika-pi project cgroup' >&2; exit 1 ;;
      /*) ;;
      *) echo 'Missing pika-pi project cgroup' >&2; exit 1 ;;
    esac
  '';
  checkServiceLimits = ''
    read -r quota period < "$root/cpu.max"
    read -r memory < "$root/memory.max"
    read -r swap < "$root/memory.swap.max"
    read -r tasks < "$root/pids.max"
    if ! [[ $quota =~ ^[0-9]+$ && $period =~ ^[0-9]+$ && $memory =~ ^[0-9]+$ && $tasks =~ ^[0-9]+$ && $swap == 0 ]] ||
       ! (( quota > 0 && period > 0 && quota * 100 <= period * ${toString cfg.resources.cpuPercent}
            && memory > 0 && memory <= ${toString cfg.resources.memoryBytes}
            && tasks > 0 && tasks <= ${toString cfg.resources.maxTasks} )); then
      echo 'pika-pi project cgroup limits are unavailable' >&2
      exit 1
    fi
  '';
  startDelegated = pkgs.writeShellScript "pika-pi-project-service-delegated" ''
    set -euo pipefail
    ${currentCgroup}
    case "$group" in
      /*/daemon) root=/sys/fs/cgroup''${group%/daemon} ;;
      *) echo 'pika-pi project service requires its delegated daemon subgroup' >&2; exit 1 ;;
    esac
    ${checkServiceLimits}
    for attempt in "$root"/pika-tool-*; do
      [[ -d "$attempt" ]] || continue
      printf '1\n' > "$attempt/cgroup.kill"
      for retry in {1..100}; do
        if ${pkgs.coreutils}/bin/rmdir "$attempt" 2>/dev/null; then break; fi
        ${pkgs.coreutils}/bin/sleep 0.02
      done
      if [[ -e "$attempt" ]]; then
        echo 'Could not remove an abandoned pika-pi project sandbox cgroup' >&2
        exit 1
      fi
    done
    printf '+cpu +memory +pids\n' > "$root/cgroup.subtree_control"
    export PIKA_CGROUP_ROOT="$root"
    exec ${lib.escapeShellArgs serviceArgs}
  '';
in
{
  options.services.pika-pi.project-service = {
    enable = lib.mkEnableOption "the pika-pi local project service";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-service.";
    };
    webPackage = lib.mkOption {
      type = lib.types.package;
      description = "Package containing the local service web assets.";
    };
    snapshotExecutable = lib.mkOption {
      type = lib.types.nonEmptyStr;
      description = "Absolute path to the committed revision snapshot command.";
    };
    user = lib.mkOption {
      type = lib.types.nonEmptyStr;
      description = "Existing unprivileged user that owns the checkout.";
    };
    project = lib.mkOption {
      type = lib.types.strMatching "[A-Za-z0-9._-]{1,128}";
      description = "Project ID registered in Central.";
    };
    port = lib.mkOption {
      type = lib.types.ints.between 1 65535;
      default = 8765;
      description = "Fixed loopback HTTP port for the local task API.";
    };
    traceViewerUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "https://jaeger.example.org/trace/{traceId}";
      description = "Optional absolute HTTPS or loopback HTTP trace viewer URL template with one {traceId} placeholder.";
    };
    checkout = lib.mkOption {
      type = lib.types.nonEmptyStr;
      description = "Absolute runtime path to the project Git checkout.";
    };
    codexHome = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to a private directory with the service user's Codex authentication.";
    };
    codexExecutable = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute path to an authenticated Codex CLI 0.172.0 or later.";
    };
    implementationBackend = lib.mkOption {
      type = lib.types.enum [ "codex" "pi" ];
      default = "codex";
      description = "Backend pinned when the project service accepts an implementation task.";
    };
    profilesFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "${pkgs.writeText "pika-pi-project-profiles.json" "{}"}";
      description = "JSON profiles for the local patch review interface.";
    };
    projectPiProfilesFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute path to trusted TOML settings and ceilings for project Pi roles.";
    };
    projectPiToolchains = lib.mkOption {
      type = lib.types.addCheck (lib.types.attrsOf (lib.types.nonEmptyListOf lib.types.package))
        (bundles: lib.all validToolchainName (builtins.attrNames bundles));
      default = {};
      example = lib.literalExpression "{ python = [ pkgs.python3 ]; }";
      description = ''
        Named, nonempty Nix package bundles available to explicitly configured project Pi roles.
        Names start with a lowercase ASCII letter or digit and contain up to 64 characters
        from lowercase ASCII letters, digits, hyphens, and underscores.
        The service receives a Nix store manifest of the bundles' closure paths.
      '';
    };
    projectPiResourceLimits = lib.mkEnableOption "delegated cgroup v2 limits for individual Pi project attempts";
    modelGateway = lib.mkOption {
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          configFile = lib.mkOption {
            type = lib.types.nonEmptyStr;
            description = "Absolute path to the trusted Responses gateway settings.";
          };
          executorTokenFile = lib.mkOption {
            type = lib.types.nonEmptyStr;
            description = "Runtime file containing the assigned Central executor credential.";
          };
          upstreamTokenFile = lib.mkOption {
            type = lib.types.nullOr lib.types.nonEmptyStr;
            default = null;
            description = "Runtime file containing the upstream Responses provider credential.";
          };
          subscriptionDirectory = lib.mkOption {
            type = lib.types.nullOr lib.types.nonEmptyStr;
            default = null;
            description = "Private runtime directory holding the project service account's Pi subscription.";
          };
        };
      });
      default = null;
      description = "Required model gateway for Pi or for implementation tasks assigned by Central.";
    };
    resources = {
      cpuPercent = lib.mkOption {
        type = lib.types.ints.between 1 100000;
        default = 200;
        description = "Combined service CPU limit as a percentage of one logical CPU.";
      };
      memoryBytes = lib.mkOption {
        type = lib.types.ints.positive;
        default = 4 * 1024 * 1024 * 1024;
        description = "Combined service memory limit in bytes. Swap is disabled for this unit.";
      };
      maxTasks = lib.mkOption {
        type = lib.types.ints.positive;
        default = 256;
        description = "Combined limit on threads and processes in the service cgroup.";
      };
      agentTimeoutMs = lib.mkOption {
        type = lib.types.ints.between 1 86400000;
        default = 1800000;
        description = "Time limit per operator, implementation, or local review agent in milliseconds.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.user != "root" && (config.users.users.${cfg.user}.uid or null) != 0;
        message = "services.pika-pi.project-service.user must be an unprivileged user.";
      }
      {
        assertion = runtimePath cfg.checkout && (cfg.codexHome == null ||
          (runtimePath cfg.codexHome && separate cfg.checkout cfg.codexHome));
        message = "The pika-pi project checkout and Codex home must be separate absolute runtime directories.";
      }
      {
        assertion = lib.all (lib.hasPrefix "/") ([ cfg.snapshotExecutable cfg.profilesFile ]
          ++ lib.optional (cfg.codexExecutable != null) cfg.codexExecutable
          ++ lib.optional (cfg.projectPiProfilesFile != null) cfg.projectPiProfilesFile);
        message = "The pika-pi executables and profile configuration must use absolute paths.";
      }
      {
        assertion = cfg.implementationBackend != "codex" || (cfg.codexExecutable != null && cfg.codexHome != null);
        message = "The Codex implementation backend requires an executable and private Codex home.";
      }
      {
        assertion = cfg.implementationBackend != "pi" || cfg.modelGateway != null;
        message = "The Pi implementation backend requires a Responses model gateway.";
      }
      {
        assertion = cfg.modelGateway == null || (
          lib.hasPrefix "/" cfg.modelGateway.configFile
          && runtimePath cfg.modelGateway.executorTokenFile
          && (
            if cfg.modelGateway.subscriptionDirectory == null then
              cfg.modelGateway.upstreamTokenFile != null && runtimePath cfg.modelGateway.upstreamTokenFile
            else
              cfg.modelGateway.upstreamTokenFile == null
              && cfg.implementationBackend == "pi"
              && runtimePath cfg.modelGateway.subscriptionDirectory
              && separate cfg.checkout cfg.modelGateway.subscriptionDirectory
          )
        );
        message = "The model gateway requires an absolute settings file and exactly one runtime model credential outside the Nix store and checkout.";
      }
    ];

    systemd.services.pika-pi-project-service = {
      description = "pika-pi local project service";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      path = [ pkgs.bubblewrap ];

      environment = {
        PIKA_PROJECT_ID = cfg.project;
        PIKA_PROJECT_ROOT = cfg.checkout;
        PIKA_PROJECT_IMPLEMENTATION_BACKEND = cfg.implementationBackend;
        PIKA_IMPLEMENTATION_MODEL = "gpt-6.2-sol";
        PIKA_IMPLEMENTATION_AGENT_TIMEOUT_MS = toString cfg.resources.agentTimeoutMs;
        PIKA_REVIEW_SNAPSHOT_EXECUTABLE = cfg.snapshotExecutable;
        PIKA_BWRAP = "${pkgs.bubblewrap}/bin/bwrap";
      } // lib.optionalAttrs (cfg.traceViewerUrl != null) {
        PIKA_TRACE_VIEWER_URL = lib.replaceStrings [ "%" ] [ "%%" ] cfg.traceViewerUrl;
      } // lib.optionalAttrs (cfg.codexHome != null) {
        CODEX_HOME = cfg.codexHome;
      } // lib.optionalAttrs (cfg.codexExecutable != null) {
        PIKA_CODEX_EXECUTABLE = cfg.codexExecutable;
      } // lib.optionalAttrs (cfg.projectPiProfilesFile != null) {
        PIKA_PROJECT_PI_PROFILES_FILE = cfg.projectPiProfilesFile;
      } // lib.optionalAttrs (cfg.projectPiToolchains != {}) {
        PIKA_PROJECT_PI_TOOLCHAINS_FILE = toString projectPiToolchainsFile;
      } // modelEnvironment;

      preStart = lib.optionalString (!cfg.projectPiResourceLimits) ''
        ${currentCgroup}
        root=/sys/fs/cgroup$group
        ${checkServiceLimits}
      '';

      serviceConfig = {
        ExecStart = utils.escapeSystemdExecArgs (if cfg.projectPiResourceLimits then [ startDelegated ] else serviceArgs);
        User = cfg.user;
        StateDirectory = stateDirectory;
        StateDirectoryMode = "0700";
        CPUQuota = "${toString cfg.resources.cpuPercent}%";
        MemoryMax = cfg.resources.memoryBytes;
        MemorySwapMax = 0;
        TasksMax = cfg.resources.maxTasks;
        KillMode = "control-group";
        OOMPolicy = "continue";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectControlGroups = !cfg.projectPiResourceLimits;
        ProtectSystem = "strict";
        ReadWritePaths = map writablePath (
          [ cfg.checkout ]
          ++ lib.optional (cfg.codexHome != null) cfg.codexHome
          ++ lib.optional (cfg.modelGateway != null && cfg.modelGateway.subscriptionDirectory != null) cfg.modelGateway.subscriptionDirectory
        );
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      } // lib.optionalAttrs cfg.projectPiResourceLimits {
        Delegate = "cpu memory pids";
        DelegateSubgroup = "daemon";
      } // lib.optionalAttrs (cfg.modelGateway != null) {
        LoadCredential = modelCredentials;
      };
    };

    systemd.services.pika-pi-project-model-check = lib.mkIf (cfg.modelGateway != null) {
      description = "Check the pika-pi implementation model provider";
      environment = { PIKA_PROJECT_ID = cfg.project; PIKA_PROJECT_ROOT = cfg.checkout; } // modelEnvironment;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${cfg.package}/bin/pika-pi-service check-model";
        User = cfg.user;
        LoadCredential = modelCredentials;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        PrivateTmp = true;
        ReadWritePaths = lib.optional (cfg.modelGateway.subscriptionDirectory != null) (writablePath "-${cfg.modelGateway.subscriptionDirectory}");
        TimeoutStartSec = "35s";
      };
    };
  };
}
