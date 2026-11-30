{ config, lib, pkgs, ... }:
let
  cfg = config.services.pika-pi.device;
  limitsFor = profile: lib.filterAttrs (_: value: value != null) profile.resources;
  controllers = lib.filter (controller: lib.any
    (profile: profile.resources.${controller.limit} != null)
    (lib.attrValues cfg.profiles)) [
    { name = "cpu"; limit = "cpuPercent"; }
    { name = "memory"; limit = "memoryBytes"; }
    { name = "pids"; limit = "maxProcesses"; }
  ];
  delegatedControllers = map (controller: controller.name) controllers;
  daemon = "${cfg.package}/bin/pika-pi-device";
  boundedDaemon = pkgs.writeShellScript "pika-pi-device-delegated" (builtins.readFile ../device-delegated.sh);
  delegate = lib.concatStringsSep " " delegatedControllers;
  validToolchainCapability = label: builtins.stringLength label <= 64
    && builtins.match "toolchain[.][a-z0-9][a-z0-9_-]*([.][a-z0-9][a-z0-9_-]*)*" label != null;
  profilesFile = pkgs.writeText "pika-pi-device-profiles.json" (builtins.toJSON (lib.mapAttrs (_: profile: {
    inherit (profile) argv timeoutMs modelBroker deviceTimings;
    runtimePathsFile = "${pkgs.closureInfo { rootPaths = profile.runtimePackages; }}/store-paths";
  } // lib.optionalAttrs (limitsFor profile != {}) {
    resources = limitsFor profile;
  } // lib.optionalAttrs (profile.capabilities != []) {
    inherit (profile) capabilities;
  } // lib.optionalAttrs profile.runtimeCheckpoint {
    inherit (profile) runtimeCheckpoint;
  } // lib.optionalAttrs profile.implementationGroupPlan {
    inherit (profile) implementationGroupPlan;
  } // lib.optionalAttrs profile.reviewSession {
    inherit (profile) reviewSession;
  } // lib.optionalAttrs profile.reviewWait {
    inherit (profile) reviewWait;
  } // lib.optionalAttrs profile.reviewTranscript {
    inherit (profile) reviewTranscript;
  } // lib.optionalAttrs profile.reviewSnapshotOnly {
    inherit (profile) reviewSnapshotOnly;
  } // lib.optionalAttrs profile.reviewGroundedSynthesis {
    inherit (profile) reviewGroundedSynthesis;
  }) cfg.profiles));
  modelEnvironment = lib.optionalAttrs (cfg.modelConfigFile != null) {
    PIKA_DEVICE_MODEL_CONFIG_FILE = cfg.modelConfigFile;
  } // lib.optionalAttrs cfg.modelSubscription {
    PIKA_DEVICE_SUBSCRIPTION_DIR = "/var/lib/pika-pi-device/subscription";
  };
  modelCredentials = lib.optional (cfg.modelTokenFile != null) "model-token:${cfg.modelTokenFile}";
in
{
  options.services.pika-pi.device = {
    enable = lib.mkEnableOption "the pika-pi Device daemon";
    enrollmentOnly = lib.mkEnableOption "Device enrollment without starting workers";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-device and its Linux execution backend.";
    };
    centralUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "https://pika-pi.example.org";
      description = "HTTPS URL of the central service.";
    };
    deviceId = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = config.networking.hostName;
      description = "Stable identifier for this Device.";
    };
    capacity = lib.mkOption {
      type = lib.types.ints.between 1 256;
      default = 1;
      description = "Maximum concurrent attempts on this Device.";
    };
    enrollmentTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-enrollment-token";
      description = "Absolute runtime path to the Device enrollment token.";
    };
    modelConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Optional JSON configuration for the Device's model broker.";
    };
    modelTokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Absolute runtime path to the Device model provider token.";
    };
    modelSubscription = lib.mkEnableOption "the Device's private Pi ChatGPT subscription sign-in for review models";
    profiles = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          argv = lib.mkOption {
            type = lib.types.nonEmptyListOf lib.types.str;
            description = "Trusted command and fixed arguments for this sandbox profile.";
          };
          runtimePackages = lib.mkOption {
            type = lib.types.nonEmptyListOf lib.types.package;
            description = "Nix packages whose closures are made visible inside the sandbox.";
          };
          timeoutMs = lib.mkOption {
            type = lib.types.ints.between 1 3600000;
            default = 120000;
            description = "Maximum duration of each attempt in milliseconds.";
          };
          capabilities = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [];
            example = [ "toolchain.rust" "toolchain.node" ];
            description = "Extra toolchain capability labels advertised for this sandbox profile.";
          };
          resources = {
            cpuPercent = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 6400);
              default = null;
              description = "Maximum CPU time for each attempt as a percentage of one logical CPU.";
            };
            memoryBytes = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 9007199254740991);
              default = null;
              description = "Maximum memory in bytes for each attempt. Swap is disabled when this is set.";
            };
            maxProcesses = lib.mkOption {
              type = lib.types.nullOr (lib.types.ints.between 1 65535);
              default = null;
              description = "Maximum number of tasks, including processes and threads, for each attempt.";
            };
          };
          modelBroker = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Connect this profile to the Device's metered model pipe.";
          };
          runtimeCheckpoint = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable the runtime checkpoint pipe for jobs that require it.";
          };
          implementationGroupPlan = lib.mkEnableOption "implementation group planning through the metered model pipe";
          reviewSession = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Enable cross-Device Pi review sessions through the metered model pipe.";
          };
          reviewWait = lib.mkEnableOption "durable review waits for this Pi review session runtime";
          reviewTranscript = lib.mkEnableOption "private reviewer transcript recording through the metered model pipe";
          reviewSnapshotOnly = lib.mkEnableOption "review of a pinned source snapshot without a patch";
          reviewGroundedSynthesis = lib.mkEnableOption "review synthesis grounded in declared reviewer evidence";
          deviceTimings = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Include Device input and workspace timings in attempt results.";
          };
        };
      });
      default = {};
      description = "Sandbox profiles available on this Device, keyed by the Central profile ID.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "https://" cfg.centralUrl && cfg.centralUrl != "https://";
        message = "services.pika-pi.device.centralUrl must be an HTTPS URL.";
      }
      {
        assertion = lib.hasPrefix "/" cfg.enrollmentTokenFile && !(lib.hasPrefix "/nix/store/" cfg.enrollmentTokenFile);
        message = "services.pika-pi.device.enrollmentTokenFile must be an absolute runtime path outside the Nix store.";
      }
      {
        assertion = cfg.enrollmentOnly || cfg.profiles != {};
        message = "services.pika-pi.device.profiles must define at least one sandbox profile.";
      }
      {
        assertion = (cfg.modelConfigFile == null && cfg.modelTokenFile == null && !cfg.modelSubscription
          || cfg.modelConfigFile != null && ((cfg.modelTokenFile != null) != cfg.modelSubscription))
          && (cfg.modelConfigFile == null || lib.hasPrefix "/" cfg.modelConfigFile)
          && (cfg.modelTokenFile == null || (lib.hasPrefix "/" cfg.modelTokenFile && !(lib.hasPrefix "/nix/store/" cfg.modelTokenFile)));
        message = "Device model configuration requires exactly one of modelTokenFile or modelSubscription.";
      }
      {
        assertion = cfg.enrollmentOnly || cfg.modelConfigFile != null || !(lib.any (profile: profile.modelBroker) (lib.attrValues cfg.profiles));
        message = "Device profiles using the model broker require modelConfigFile.";
      }
    ] ++ lib.mapAttrsToList (name: profile: {
      assertion = lib.all validToolchainCapability profile.capabilities
        && builtins.length (lib.unique profile.capabilities) == builtins.length profile.capabilities
        && builtins.length profile.capabilities + builtins.length (builtins.attrNames (limitsFor profile))
          + (if profile.modelBroker || profile.runtimeCheckpoint then 2 else 1)
          + (if profile.implementationGroupPlan then 1 else 0)
          + (if profile.reviewSession then 1 else 0)
          + (if profile.reviewWait then 1 else 0)
          + (if profile.reviewTranscript then 1 else 0)
          + (if profile.reviewSnapshotOnly then 1 else 0)
          + (if profile.reviewGroundedSynthesis then 1 else 0) <= 32;
      message = "Device profile ${name} must use unique toolchain.* capability labels and declare at most 32 total capabilities including its built-ins.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !(profile.modelBroker && profile.runtimeCheckpoint);
      message = "Device profile ${name} must choose either the model broker or the runtime checkpoint pipe.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.implementationGroupPlan || profile.modelBroker;
      message = "Device profile ${name} must enable the model broker to plan implementation groups.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewSession || profile.modelBroker;
      message = "Device profile ${name} must enable the model broker to continue Pi review sessions.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewWait || profile.reviewSession;
      message = "Device profile ${name} must enable Pi review sessions to support durable review waits.";
    }) cfg.profiles ++ lib.mapAttrsToList (name: profile: {
      assertion = !profile.reviewTranscript || (profile.modelBroker && !profile.reviewSession);
      message = "Device profile ${name} must use the model broker in reviewer mode to record transcripts.";
    }) cfg.profiles;

    users.groups.pika-pi-device = {};
    users.users.pika-pi-device = {
      isSystemUser = true;
      group = "pika-pi-device";
    };

    systemd.services.pika-pi-device = {
      description = "pika-pi Device daemon";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];

      environment = {
        NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";
        PIKA_CENTRAL_URL = cfg.centralUrl;
        PIKA_DEVICE_ID = cfg.deviceId;
        PIKA_DEVICE_CAPACITY = toString cfg.capacity;
      } // lib.optionalAttrs (!cfg.enrollmentOnly) {
        PIKA_DEVICE_PROFILES_FILE = toString profilesFile;
      } // lib.optionalAttrs (!cfg.enrollmentOnly) modelEnvironment;

      serviceConfig = {
        ExecStart = if cfg.enrollmentOnly then "${daemon} --enroll-only"
          else if delegatedControllers == [] then daemon else "${boundedDaemon} ${daemon} ${delegate}";
        User = "pika-pi-device";
        Group = "pika-pi-device";
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        StateDirectory = "pika-pi-device";
        StateDirectoryMode = "0700";
        LoadCredential = [ "enrollment-token:${cfg.enrollmentTokenFile}" ]
          ++ lib.optionals (!cfg.enrollmentOnly) modelCredentials;
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      } // lib.optionalAttrs cfg.enrollmentOnly {
        Type = "oneshot";
        RemainAfterExit = true;
      } // lib.optionalAttrs (!cfg.enrollmentOnly && delegatedControllers != []) {
        Delegate = delegate;
        DelegateSubgroup = "daemon";
      };
    };

    systemd.services.pika-pi-device-model-check = lib.mkIf (cfg.modelConfigFile != null) {
      description = "Check the pika-pi Device model provider";
      environment = {
        NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";
        PIKA_CENTRAL_URL = cfg.centralUrl;
        PIKA_DEVICE_ID = cfg.deviceId;
        STATE_DIRECTORY = "/var/lib/pika-pi-device";
      } // modelEnvironment;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${daemon} --check-model";
        User = "pika-pi-device";
        Group = "pika-pi-device";
        LoadCredential = modelCredentials;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        TimeoutStartSec = "20s";
      } // lib.optionalAttrs cfg.modelSubscription {
        ReadWritePaths = [ "-/var/lib/pika-pi-device/subscription" ];
      };
    };
  };
}
