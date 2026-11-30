{ config, lib, ... }:
let
  cfg = config.services.pika-pi.central;
in
{
  options.services.pika-pi.central = {
    enable = lib.mkEnableOption "the pika-pi central service";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package containing bin/pika-pi-central.";
    };
    listenAddress = lib.mkOption {
      type = lib.types.nonEmptyStr;
      default = "127.0.0.1";
      description = "Address on which the HTTP service listens.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 8765;
      description = "HTTP port for the central queue and Device API.";
    };
    databaseUrlFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-database-url";
      description = "Absolute runtime path to a file containing the PostgreSQL connection URL.";
    };
    adminTokenFile = lib.mkOption {
      type = lib.types.nonEmptyStr;
      example = "/run/secrets/pika-pi-admin-token";
      description = "Absolute runtime path to a file containing the Central API admin token.";
    };
    operatorTokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to the optional issue workspace operator token.";
    };
    oidcConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute path to the public workspace OpenID Connect configuration in JSON.";
    };
    oidcClientSecretFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      description = "Absolute runtime path to the OpenID Connect client secret.";
    };
    traceViewerUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "https://jaeger.example.org/trace/{traceId}";
      description = "Optional absolute HTTPS or loopback HTTP trace viewer URL template with one {traceId} placeholder.";
    };
    implementationExecutorsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/run/secrets/pika-pi-implementation-executors";
      description = "Absolute runtime path to the JSON map from project IDs to executorId and token credentials.";
    };
    implementationConcurrency = lib.mkOption {
      type = lib.types.ints.between 1 1024;
      default = 8;
      description = "Maximum number of admitted implementation tasks across all Central project executors.";
    };
    executionConcurrency = lib.mkOption {
      type = lib.types.ints.between 1 1024;
      default = 32;
      description = "Maximum combined number of implementation slots and Device leases across Central instances.";
    };
    executionResourcePolicyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/etc/pika-pi/execution-resources.json";
      description = "Absolute path to the operator-managed Central execution resource policy.";
    };
    reviewSwarmConfigFile = lib.mkOption {
      type = lib.types.nullOr lib.types.nonEmptyStr;
      default = null;
      example = "/etc/pika-pi/review-swarm.toml";
      description = "Absolute path to the operator-managed TOML catalog of named review swarms.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = map (name: {
      assertion = lib.hasPrefix "/" cfg.${name} && !(lib.hasPrefix "/nix/store/" cfg.${name});
      message = "services.pika-pi.central.${name} must be an absolute runtime path outside the Nix store.";
    }) ([ "databaseUrlFile" "adminTokenFile" ]
      ++ lib.optional (cfg.operatorTokenFile != null) "operatorTokenFile"
      ++ lib.optional (cfg.implementationExecutorsFile != null) "implementationExecutorsFile"
      ++ lib.optional (cfg.oidcClientSecretFile != null) "oidcClientSecretFile")
    ++ [{
      assertion = (cfg.oidcConfigFile == null) == (cfg.oidcClientSecretFile == null)
        && (cfg.oidcConfigFile == null || lib.hasPrefix "/" cfg.oidcConfigFile);
      message = "Set both Central OIDC files using absolute paths.";
    }]
    ++ lib.optional (cfg.reviewSwarmConfigFile != null) {
      assertion = lib.hasPrefix "/" cfg.reviewSwarmConfigFile;
      message = "services.pika-pi.central.reviewSwarmConfigFile must be an absolute path.";
    }
    ++ lib.optional (cfg.executionResourcePolicyFile != null) {
      assertion = lib.hasPrefix "/" cfg.executionResourcePolicyFile;
      message = "services.pika-pi.central.executionResourcePolicyFile must be an absolute path.";
    };

    systemd.services.pika-pi-central = {
      description = "pika-pi central service";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" "postgresql.target" ];

      environment = {
        PIKA_LISTEN_ADDRESS = cfg.listenAddress;
        PIKA_PORT = toString cfg.port;
        PIKA_EXECUTION_CONCURRENCY = toString cfg.executionConcurrency;
        PIKA_IMPLEMENTATION_CONCURRENCY = toString cfg.implementationConcurrency;
      } // lib.optionalAttrs (cfg.traceViewerUrl != null) {
        PIKA_TRACE_VIEWER_URL = lib.replaceStrings [ "%" ] [ "%%" ] cfg.traceViewerUrl;
      };

      serviceConfig = {
        ExecStart = "${cfg.package}/bin/pika-pi-central";
        DynamicUser = true;
        StateDirectory = "pika-pi-central";
        StateDirectoryMode = "0700";
        LoadCredential = [
          "database-url:${cfg.databaseUrlFile}"
          "admin-token:${cfg.adminTokenFile}"
        ] ++ lib.optional (cfg.operatorTokenFile != null) "operator-token:${cfg.operatorTokenFile}"
          ++ lib.optionals (cfg.oidcConfigFile != null && cfg.oidcClientSecretFile != null) [
            "oidc-config:${cfg.oidcConfigFile}"
            "oidc-client-secret:${cfg.oidcClientSecretFile}"
          ]
          ++ lib.optional (cfg.implementationExecutorsFile != null) "implementation-executors:${cfg.implementationExecutorsFile}"
          ++ lib.optional (cfg.executionResourcePolicyFile != null) "execution-resource-policy:${cfg.executionResourcePolicyFile}"
          ++ lib.optional (cfg.reviewSwarmConfigFile != null) "review-swarm-config:${cfg.reviewSwarmConfigFile}";
        Restart = "on-failure";
        RestartSec = "5s";
        UMask = "0077";
      };
    };
  };
}
