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
  device = host.pikaPiDevice;
  model = device.model or null;
  enrollmentOnly = device.enrollmentOnly or false;
  subscription = model != null && (model.auth or "api-key") == "pi-codex";
  credentials = ../../../../secrets/hosts + "/${name}/pika-pi.yaml";
  reviewProfiles = [
    "orchestrator"
    "correctness"
    "tests"
  ];
  resources = {
    cpuPercent = 100;
    memoryBytes = 1024 * 1024 * 1024;
    maxProcesses = 96;
  } // (device.resources or { });
in
{
  imports = [ inputs.pika-pi.nixosModules.device ];

  sops.secrets = {
    pika-pi-enrollment-token = {
      sopsFile = credentials;
      key = "enrollment_token";
      restartUnits = [ "pika-pi-device.service" ];
    };
  } // lib.optionalAttrs (model != null && !subscription) {
    pika-pi-model-token = {
      sopsFile = credentials;
      key = "model_token";
      restartUnits = [ "pika-pi-device.service" ];
    };
  };

  services.pika-pi.device = {
    enable = true;
    inherit enrollmentOnly;
    inherit (device) centralUrl;
    capacity = device.capacity or 1;
    enrollmentTokenFile = config.sops.secrets.pika-pi-enrollment-token.path;
    piReviewProfiles = reviewProfiles;
    profiles = lib.genAttrs reviewProfiles (_: { inherit resources; });
  } // lib.optionalAttrs (model != null) {
    modelConfigFile = toString (pkgs.writeText "pika-pi-model.json" (builtins.toJSON ({
      inherit (model) endpoint provider id version contextWindow maxTokens;
    } // lib.optionalAttrs subscription {
      inherit (model) auth allowedProjects;
    })));
  } // lib.optionalAttrs subscription {
    modelSubscription = true;
  } // lib.optionalAttrs (model != null && !subscription) {
    modelTokenFile = config.sops.secrets.pika-pi-model-token.path;
  };
}
