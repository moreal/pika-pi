{ config, lib, ... }:
let
  cfg = config.services.pika-pi.project-executor;
  loopbackHttp = url: builtins.match "http://(127[.]0[.]0[.]1|[[]::1[]])(:[0-9]+)?/?" url != null;
in
{
  options.services.pika-pi.project-executor = {
    enable = lib.mkEnableOption "the pika-pi project executor";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-project-executor.";
    };
    centralUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "https://pika-pi.example.org";
      description = "HTTPS origin of the Central service.";
    };
    project = lib.mkOption {
      type = lib.types.strMatching "[A-Za-z0-9._-]{1,128}";
      description = "Central project ID assigned to this executor.";
    };
    executorId = lib.mkOption {
      type = lib.types.strMatching "[A-Za-z0-9._-]{1,128}";
      description = "Executor ID registered for the corresponding Central project.";
    };
    localUrl = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "http://127.0.0.1:8765";
      description = "Loopback HTTP origin of the local pika-pi service that owns the project checkout.";
    };
    tokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-project-executor-token";
      description = "Absolute runtime path to the registered project executor token.";
    };
    allowLoopbackHttp = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Allow a loopback HTTP Central origin for local testing.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = builtins.match "https://[^/@?#[:space:]]+/?" cfg.centralUrl != null
          || (cfg.allowLoopbackHttp && loopbackHttp cfg.centralUrl);
        message = "services.pika-pi.project-executor.centralUrl must be an HTTPS origin or an explicitly enabled loopback HTTP origin.";
      }
      {
        assertion = loopbackHttp cfg.localUrl;
        message = "services.pika-pi.project-executor.localUrl must be a loopback HTTP origin.";
      }
      {
        assertion = cfg.project != "." && cfg.project != "..";
        message = "services.pika-pi.project-executor.project must identify a project.";
      }
      {
        assertion = cfg.executorId != "." && cfg.executorId != "..";
        message = "services.pika-pi.project-executor.executorId must identify an executor.";
      }
      {
        assertion = lib.hasPrefix "/" cfg.tokenFile && !(lib.hasPrefix "/nix/store/" cfg.tokenFile);
        message = "services.pika-pi.project-executor.tokenFile must be an absolute runtime path outside the Nix store.";
      }
    ];

    systemd.services.pika-pi-project-executor = {
      description = "pika-pi project executor";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];

      environment = {
        PIKA_CENTRAL_URL = cfg.centralUrl;
        PIKA_PROJECT_EXECUTOR_PROJECT = cfg.project;
        PIKA_PROJECT_EXECUTOR_ID = cfg.executorId;
        PIKA_PROJECT_EXECUTOR_LOCAL_URL = cfg.localUrl;
        PIKA_PROJECT_EXECUTOR_TOKEN_FILE = "%d/project-executor-token";
      } // lib.optionalAttrs cfg.allowLoopbackHttp {
        PIKA_PROJECT_EXECUTOR_ALLOW_LOOPBACK_HTTP = "1";
      };

      serviceConfig = {
        ExecStart = "${cfg.package}/bin/pika-pi-project-executor";
        DynamicUser = true;
        LoadCredential = "project-executor-token:${cfg.tokenFile}";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
