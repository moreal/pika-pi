{ pika }:
{ lib, pkgs, ... }:
let
  project = "workspace-pi-fixture";
  executorId = "workspace-pi-runner";
  executorToken = lib.concatStrings (lib.replicate 64 "c");
  adminToken = lib.concatStrings (lib.replicate 64 "1");
  operatorToken = lib.concatStrings (lib.replicate 64 "2");
  executorTokenFile = "/run/pika-fixture-executor-token";
  adminTokenFile = "/run/pika-fixture-admin-token";
  operatorTokenFile = "/run/pika-fixture-operator-token";
  databaseUrlFile = "/run/pika-fixture-database-url";
  executorsFile = "/run/pika-fixture-executors.json";
  executors = pkgs.writeText "pika-project-fixture-executors.json" (builtins.toJSON {
    ${project} = {
      inherit executorId;
      token = executorToken;
    };
  });
  collector = "http://127.0.0.1:18787";
  telemetry = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "${collector}/v1/traces";
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/json";
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = "${collector}/v1/metrics";
    OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/json";
    OTEL_EXPORTER_OTLP_TIMEOUT = "10000";
  };
in
{
  imports = [ pika.nixosModules.central pika.nixosModules.project-executor ];

  services.postgresql = {
    enable = true;
    ensureDatabases = [ "pika" ];
    ensureUsers = [{ name = "pika"; ensureDBOwnership = true; }];
    authentication = lib.mkForce ''
      local all all trust
      host pika pika 127.0.0.1/32 trust
    '';
  };

  services.pika-pi.central = {
    enable = true;
    listenAddress = "127.0.0.1";
    port = 8765;
    inherit databaseUrlFile adminTokenFile operatorTokenFile;
    implementationExecutorsFile = executorsFile;
  };

  services.pika-pi.project-executor = {
    enable = true;
    inherit project executorId;
    centralUrl = "http://127.0.0.1:8765";
    localUrl = "http://127.0.0.1:8785";
    tokenFile = executorTokenFile;
    allowLoopbackHttp = true;
  };

  systemd.services.pika-pi-central = {
    after = [ "postgresql.service" ];
    requires = [ "postgresql.service" ];
    environment = telemetry;
  };
  systemd.services.pika-pi-project-executor = {
    wantedBy = lib.mkForce [];
    after = [ "pika-pi-central.service" "pika-pi-project-service.service" ];
  };
  systemd.services.pika-pi-project-service.environment = telemetry // {
    OTEL_SERVICE_NAME = "pika-pi-project-service";
  };

  systemd.tmpfiles.rules = [
    "f ${databaseUrlFile} 0400 root root - postgresql://pika@127.0.0.1/pika?sslmode=disable"
    "f ${adminTokenFile} 0400 root root - ${adminToken}"
    "f ${operatorTokenFile} 0400 root root - ${operatorToken}"
    "f ${executorTokenFile} 0400 root root - ${executorToken}"
    "C ${executorsFile} 0400 root root - ${executors}"
  ];
}
