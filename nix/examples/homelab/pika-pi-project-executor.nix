{
  config,
  host,
  inputs,
  lib,
  name,
  pkgs,
  ...
}:
let
  project = host.pikaPiExecutor;
  subscription = (project.model.authentication.type or "api-key") == "pi-codex";
  subscriptionDirectory = project.model.subscriptionDirectory or "/var/lib/pika-pi-executor-subscription";
  polling = project.poll or true;
  credentials = ../../../../secrets/hosts + "/${name}/pika-pi.yaml";
  executorToken = config.sops.secrets.pika-pi-project-executor-token.path;
  gatewayConfig = pkgs.writeText "pika-pi-project-model.json" (builtins.toJSON ({
    inherit (project) centralUrl executorId;
    inherit (project.model) upstreamUrl provider model version contextWindow maxOutputTokens;
  } // lib.optionalAttrs subscription {
    inherit (project.model) authentication;
  }));
in
{
  imports = [
    inputs.pika-pi.nixosModules.project-service
    inputs.pika-pi.nixosModules.project-executor
  ];

  sops.secrets = {
    pika-pi-project-executor-token = {
      sopsFile = credentials;
      key = "executor_token";
      restartUnits = [ "pika-pi-project-service.service" ]
        ++ lib.optional polling "pika-pi-project-executor.service";
    };
  } // lib.optionalAttrs (!subscription) {
    pika-pi-project-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "pika-pi-project-service.service" ];
    };
  };

  services.pika-pi.project-service = {
    enable = true;
    inherit (project) project checkout user;
    port = project.port or 8766;
    implementationBackend = "pi";
    projectPiResourceLimits = true;
    modelGateway = {
      configFile = toString gatewayConfig;
      executorTokenFile = executorToken;
    } // (if subscription then {
      inherit subscriptionDirectory;
    } else {
      upstreamTokenFile = config.sops.secrets.pika-pi-project-model-token.path;
    });
  };

  systemd.tmpfiles.settings.pika-pi-subscription = lib.mkIf subscription {
    ${subscriptionDirectory}.d = {
      inherit (project) user;
      mode = "0700";
    };
  };

  services.pika-pi.project-executor = {
    enable = polling;
    inherit (project) centralUrl executorId project;
    localUrl = "http://127.0.0.1:${toString config.services.pika-pi.project-service.port}";
    tokenFile = executorToken;
  };

  systemd.services.pika-pi-project-executor = lib.mkIf polling {
    wants = [ "pika-pi-project-service.service" ];
    after = [ "pika-pi-project-service.service" ];
  };
}
