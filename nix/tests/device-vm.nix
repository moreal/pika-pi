{ pika, cancellationOnly ? false }:
{
  name = if cancellationOnly then "pika-pi-device-cancel-vm" else "pika-pi-device-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.central = { lib, pkgs, ... }:
    let
      reviewCatalog = pkgs.writeText "pika-pi-test-review-swarms.toml" ((builtins.replaceStrings
        [ "[workflows.release-check]\n" ]
        [ "[workflows.release-check]\nresumeSession = true\ndurableWaits = true\nrecordWorkerTranscripts = true\n" ]
        (builtins.readFile ../review-swarms.example.toml)) + ''

          [workflows.snapshot-check]
          coordinator = "orchestrator"
          workers = [
            { slot = "source-behavior", agent = "correctness" },
            { slot = "source-tests", agent = "tests" },
          ]
          concurrency = 2
          aggregation = "review-findings"
          recordWorkerTranscripts = true
          groundedSynthesis = true

          [workflows.cancel-check]
          coordinator = "orchestrator"
          workers = [
            { slot = "cancel-behavior", agent = "correctness" },
            { slot = "cancel-tests", agent = "tests" },
          ]
          concurrency = 2
          aggregation = "review-findings"
          recordWorkerTranscripts = true
        '');
      executors = pkgs.writeText "pika-pi-test-executors.json" (builtins.toJSON {
        fixture = { executorId = "producer"; token = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"; };
        consumer = { executorId = "consumer"; token = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"; };
      });
      tls = pkgs.runCommand "pika-pi-test-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
        mkdir -p "$out"
        openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
          -subj /CN=central -addext subjectAltName=DNS:central \
          -keyout "$out/server-key.pem" -out "$out/server-cert.pem"
      '';
    in {
      imports = [ pika.nixosModules.central ];

      networking.firewall.allowedTCPPorts = [ 443 ];
      environment.systemPackages = [ pkgs.curl pika.packages.${pkgs.stdenv.hostPlatform.system}.pika-pi ];
      environment.etc."pika-test-tls.pem".source = "${tls}/server-cert.pem";
      environment.etc."pika-review.patch".source = ./pika-review.patch;
      security.pki.certificateFiles = [ "${tls}/server-cert.pem" ];

      services.postgresql = {
        enable = true;
        enableTCPIP = true;
        ensureDatabases = [ "pika" ];
        ensureUsers = [{ name = "pika"; ensureDBOwnership = true; }];
        authentication = lib.mkForce ''
          local all all trust
          host pika pika 127.0.0.1/32 trust
        '';
      };

      services.pika-pi.central = {
        enable = true;
        databaseUrlFile = "/run/pika-test-database";
        adminTokenFile = "/run/pika-test-admin";
        reviewSwarmConfigFile = "${reviewCatalog}";
        implementationExecutorsFile = "/run/pika-test-executors.json";
      };
      systemd.services.pika-pi-central.environment = {
        PIKA_LEASE_MS = "120000";
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "http://127.0.0.1:18786/v1/traces";
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = "http/json";
        OTEL_EXPORTER_OTLP_TRACES_HEADERS = "authorization=Bearer%%20fixture-trace-token";
      };
      systemd.services.review-provider = {
        wantedBy = [ "multi-user.target" ];
        serviceConfig = {
          DynamicUser = true;
          ExecStart = "${pkgs.python3}/bin/python ${./device-review-provider.py}";
        };
      };

      services.nginx = {
        enable = true;
        virtualHosts.central = {
          onlySSL = true;
          sslCertificate = "${tls}/server-cert.pem";
          sslCertificateKey = "${tls}/server-key.pem";
          locations."/".proxyPass = "http://127.0.0.1:8765";
          locations."= /v1/chat/completions" = {
            proxyPass = "http://127.0.0.1:18786";
            extraConfig = ''
              proxy_buffering off;
              proxy_read_timeout 360s;
            '';
          };
        };
      };

      systemd.tmpfiles.rules = [
        "f /run/pika-test-database 0600 root root - postgresql://pika@127.0.0.1/pika?sslmode=disable"
        "f /run/pika-test-admin 0600 root root - 1111111111111111111111111111111111111111111111111111111111111111"
        "C /run/pika-test-executors.json 0600 root root - ${executors}"
      ];
    };

  nodes.device = { config, lib, nodes, pkgs, ... }:
    let
      profiles = [ "orchestrator" "correctness" "tests" ];
      primary = config.systemd.services.pika-pi-device;
    in {
      imports = [ pika.nixosModules.device ];

      environment.systemPackages = [ pkgs.curl pkgs.findutils pkgs.jq ];
      security.pki.certificateFiles = [ nodes.central.environment.etc."pika-test-tls.pem".source ];

      services.pika-pi.device = {
        enable = true;
        centralUrl = "https://central";
        deviceId = "worker";
        enrollmentTokenFile = "/run/pika-test-enrollment";
        capacity = 2;
        piReviewProfiles = profiles;
        modelConfigFile = toString (pkgs.writeText "pika-test-review-model.json" (builtins.toJSON {
          endpoint = "https://central/v1/chat/completions";
          provider = "vm-test";
          id = "review-fixture";
          version = "v1";
          contextWindow = 8192;
          maxTokens = 256;
        }));
        modelTokenFile = "/run/pika-test-model-token";
        profiles = lib.genAttrs profiles (_: {
          timeoutMs = 300000;
          resources = {
            cpuPercent = 100;
            memoryBytes = 512 * 1024 * 1024;
            maxProcesses = 64;
          };
        });
      };

      systemd.services.pika-pi-device-follow-up = {
        description = "Pika Pi review continuation Device";
        inherit (primary) after wants;
        environment = primary.environment // { PIKA_DEVICE_ID = "worker-follow-up"; };
        serviceConfig = primary.serviceConfig // {
          StateDirectory = "pika-pi-device-follow-up";
          InaccessiblePaths = [ "/var/lib/pika-pi-device" ];
          LoadCredential = [
            "enrollment-token:/run/pika-test-follow-up-enrollment"
            "model-token:/run/pika-test-model-token"
          ];
        };
      };

      systemd.tmpfiles.rules = [
        "f /run/pika-test-enrollment 0600 root root - 2222222222222222222222222222222222222222222222222222222222222222"
        "f /run/pika-test-follow-up-enrollment 0600 root root - 4444444444444444444444444444444444444444444444444444444444444444"
        "f /run/pika-test-model-token 0600 root root - fixture-review-token"
      ];
    };

  testScript = (if cancellationOnly then "" else ''
    import base64
    import hashlib
  '') + ''
    import json
    import shlex

    curl = (
        "curl --fail --silent --show-error --connect-timeout 4 --max-time 10 "
        '-H "Authorization: Bearer $(cat /run/pika-test-admin)" '
    )
    cli = (
        "PIKA_CENTRAL_URL=https://central PIKA_ADMIN_TOKEN_FILE=/run/pika-test-admin "
        "NODE_EXTRA_CA_CERTS=/etc/pika-test-tls.pem "
        "/run/current-system/sw/bin/pika-pi task --central"
    )
    traces_url = "http://127.0.0.1:18786/fixture/traces"

    def request(path, method="GET", body=None):
        arguments = curl + "-X " + method + " "
        if body is not None:
            arguments += "-H 'Content-Type: application/json' --data " + shlex.quote(json.dumps(body)) + " "
        return arguments + "https://central" + path

    with subtest("Register the project and Device over HTTPS"):
        central.start()
        central.wait_for_unit("postgresql.service")
        central.wait_for_unit("pika-pi-central.service")
        central.wait_for_unit("nginx.service")
        central.wait_for_open_port(18786)
        central.wait_until_succeeds(request("/v1/projects"))
        setup_finished = int(central.succeed(
            "systemctl show --value -p ActiveEnterTimestampMonotonic postgresql-setup.service"
        ))
        central_started = int(central.succeed(
            "systemctl show --value -p InactiveExitTimestampMonotonic pika-pi-central.service"
        ))
        assert 0 < setup_finished <= central_started, (setup_finished, central_started)
        central.succeed('test "$(systemctl show --value -p NRestarts pika-pi-central.service)" = 0')
        central.succeed(request("/v1/projects/fixture", "PUT", {"name": "Device VM verification"}))
        central.succeed(request("/v1/admin/model-rates", "PUT", {
            "provider": "vm-test", "model": "review-fixture", "version": "v1",
            "nanoUsdPerToken": {"input": 10, "output": 20, "cacheRead": 2, "cacheWrite": 4},
        }))
        central.succeed(request("/v1/projects/fixture/budget", "PUT", {"limitNanoUsd": 1000000}))
        catalog = json.loads(central.succeed(request("/v1/projects/fixture/review-workflows")))
        assert "release-check" in catalog["workflows"], catalog
        central.succeed(request("/v1/admin/devices/worker", "PUT", {
            "enrollment_token": "2" * 64,
            "projects": ["fixture"],
            "profiles": ["orchestrator", "correctness", "tests"],
            "capacity": 2,
        }))

    with subtest("Enroll the real NixOS Device and enable delegated controllers"):
        device.start()
        device.wait_for_unit("pika-pi-device.service")
        device.wait_until_succeeds("test -f /var/lib/pika-pi-device/enrolled")
        device.fail('runuser -u nobody -- test -r /run/pika-test-enrollment')
        device.fail('runuser -u nobody -- test -r /run/pika-test-model-token')
        group = device.succeed("systemctl show -p ControlGroup --value pika-pi-device.service").strip()
        controls = device.succeed("cat " + shlex.quote("/sys/fs/cgroup" + group + "/cgroup.subtree_control"))
        assert set(controls.split()) == {"cpu", "memory", "pids"}, controls

  '' + (if cancellationOnly then "" else ''
    with subtest("Check the configured provider through the Device's systemd credentials"):
        device.succeed("systemctl start pika-pi-device-model-check.service")
        device.succeed("journalctl -u pika-pi-device-model-check.service --no-pager | grep -F 'Device model provider returned a response with usage.'")
        inventory = json.loads(central.succeed(request("/v1/projects/fixture/devices")))
        enrolled = next(item for item in inventory["devices"] if item["id"] == "worker")
        assert enrolled["setup"]["provider"]["outcome"] == "passed", enrolled
        assert enrolled["setup"]["provider"]["checkedAtMs"] > 0, enrolled
        assert not json.loads(central.succeed(request("/v1/projects/fixture/budget")))["usage"]["reportedRequests"]

    with subtest("Rotate the Device credential without replacing its state directory"):
        identity = "/var/lib/pika-pi-device/identity.json"
        previous = "/run/pika-test-previous-identity.json"
        device.succeed("systemctl stop pika-pi-device.service")
        device.succeed(f"install -m 600 {identity} {previous}")
        device.succeed("touch /var/lib/pika-pi-device/rotation-fixture")
        central.succeed(request("/v1/admin/devices/worker", "DELETE"))
        grant = "3" * 64
        central.succeed(request("/v1/admin/devices/worker", "PUT", {
            "enrollment_token": grant,
            "projects": ["fixture"],
            "profiles": ["orchestrator", "correctness", "tests"],
            "capacity": 2,
        }))
        workers_status = request("/v1/admin/devices/worker/workers")
        snapshot = json.loads(central.succeed(workers_status))
        assert not snapshot["enrolled"] and not snapshot["workers"], snapshot
        device.succeed("umask 077; printf '%s\\n' " + shlex.quote(grant) + " > /run/pika-test-enrollment")
        device.succeed("systemctl start pika-pi-device.service")
        device.wait_for_unit("pika-pi-device.service")

        def replacement_workers_present(_last):
            code, output = central.execute(workers_status)
            if code != 0:
                return False
            observation = json.loads(output)
            return observation["enrolled"] and {
                worker["worker"] for worker in observation["workers"]
            } == {"worker-1", "worker-2"}

        retry(replacement_workers_present, timeout_seconds=60)
        compare = f'set -eu; before=$(jq -er .token {previous}); after=$(jq -er .token {identity}); '
        device.succeed(compare + 'test "$before" != "$after"')
        device.succeed("test -f /var/lib/pika-pi-device/rotation-fixture")
        old_claim = (
            "curl --silent --show-error --connect-timeout 4 --max-time 10 "
            "--output /dev/null --write-out '%{http_code}' "
            f'-H "Authorization: Bearer $(jq -er .token {previous})" '
            "-H 'Content-Type: application/json' "
            "--data " + shlex.quote(json.dumps({"worker": "old", "profiles": ["tests"], "capacity": 1}))
            + " https://central/v1/devices/worker/claim"
        )
        assert device.succeed(old_claim) == "401"
        device.succeed(f"install -m 600 {identity} {previous}")
        device.succeed("systemctl restart pika-pi-device.service")
        device.succeed(compare + 'test "$before" = "$after"')

    with subtest("Resume a Pi review on another Device, wake on a worker result, and recover a lost lease"):
        revision = "189dab84b33fbc718618cf208baa05f668799952"
        private_marker = "pika-review-resume-private-"
        follow_up = "pika-pi-device-follow-up.service"
        follow_up_identity = "/var/lib/pika-pi-device-follow-up/identity.json"
        patch = central.succeed("cat /etc/pika-review.patch")
        criterion = {"id": "criterion-1", "criterion": "Confirm the review scheduler rejects non-reviewable input."}
        task = json.loads(central.succeed(request("/v1/tasks", "POST", {
            "requestId": "vm-check",
            "project": "fixture",
            "outcome": "Review pika-pi patch admission.",
            "criteria": [criterion["criterion"]],
            "review": {"workflow": "release-check", "revision": revision, "patch": patch},
        })))
        run = task["id"]
        assert run == "task-vm-check", task
        status = request("/v1/tasks/" + run)
        watch = cli + " watch " + shlex.quote(run)
        central.succeed("systemd-run --unit=pika-review-watch /bin/sh -c " + shlex.quote(
            watch + " > /run/pika-review-watch.log 2>&1"
        ))
        central.wait_until_succeeds("grep -q '\"phase\":\"waiting\"' /run/pika-review-watch.log")
        central.succeed("systemctl stop pika-review-watch.service")
        before = [json.loads(line) for line in central.succeed("cat /run/pika-review-watch.log").splitlines()]
        assert [event["phase"] for event in before] == ["planning", "waiting"], before

        question = {
            "id": "question-1",
            "question": "Which outcome should reviewers prioritize when assessing rejected patches?",
            "reason": "The criterion does not specify what the operator needs from a rejection.",
        }
        waiting = json.loads(central.succeed(status))
        assert waiting["id"] == run and waiting["state"] == "waiting", waiting
        assert waiting["question"] == question and waiting["clarifications"] == [], waiting
        assert set(waiting["stages"]) == {"plan"}, waiting
        assert waiting["stages"]["plan"]["attempts"][0]["key"]["device"] == "worker", waiting
        assert private_marker not in json.dumps(waiting)

        device.succeed("systemctl stop pika-pi-device.service")
        central.succeed(request("/v1/admin/devices/worker-follow-up", "PUT", {
            "enrollment_token": "4" * 64,
            "projects": ["fixture"],
            "profiles": ["orchestrator", "correctness", "tests"],
            "capacity": 2,
        }))
        device.succeed("test ! -e " + follow_up_identity)
        device.succeed("systemctl start " + follow_up)
        device.wait_for_unit(follow_up)
        device.wait_until_succeeds("test -f /var/lib/pika-pi-device-follow-up/enrolled")
        device.succeed(
            "test \"$(jq -er .token /var/lib/pika-pi-device/identity.json)\" != "
            "\"$(jq -er .token " + follow_up_identity + ")\""
        )
        central.succeed("systemctl restart pika-pi-central.service")
        central.wait_for_unit("pika-pi-central.service")
        central.wait_until_succeeds(status)
        assert json.loads(central.succeed(cli + " status " + shlex.quote(run))) == waiting
        answer = "Prioritize a useful error for empty patches and unchanged inputs."
        clarifications = [{**question, "answer": answer}]
        replied = json.loads(central.succeed(
            "printf %s " + shlex.quote(answer) + " | " + cli + " answer "
            + shlex.quote(run) + " " + shlex.quote(question["id"]) + " -"
        ))
        assert replied["id"] == run and replied["question"] is None, replied
        assert replied["clarifications"] == clarifications, replied
        central.wait_until_succeeds("curl -fs http://127.0.0.1:18786/fixture/stalled")

        def parallel_work_finished(_last):
            code, text = central.execute(status)
            if code != 0:
                return False
            stages = json.loads(text)["stages"]
            return (
                stages.get("wake.r1", {}).get("state") == "succeeded"
                and stages.get("second-look", {}).get("state") == "failed"
            )

        retry(parallel_work_finished, timeout_seconds=180)
        running = json.loads(central.succeed(status))
        assert running["phase"] == "reviewing", running
        assert running["stages"]["regression-coverage"]["state"] == "succeeded", running
        active = running["stages"]["behavior"]
        [original] = active["attempts"]
        old_key = original["key"]
        assert original["state"] == "leased" and old_key["generation"] == 1, original
        device.succeed("systemctl freeze " + follow_up)
        assert old_key["job"] == active["id"] and "'" not in old_key["job"], old_key
        expire = (
            "UPDATE pika_queue_attempts SET expires_at=clock_timestamp() "
            f"WHERE job_id='{old_key['job']}' AND generation=1 AND state='leased' RETURNING job_id"
        )
        assert central.succeed("runuser -u postgres -- psql pika -qAtc " + shlex.quote(expire)).strip() == old_key["job"]

        def lease_expired(_last):
            code, text = central.execute(status)
            return code == 0 and json.loads(text)["stages"]["behavior"]["attempts"][0]["state"] == "expired"

        retry(lease_expired, timeout_seconds=20)
        central.succeed("curl -fs -X POST http://127.0.0.1:18786/fixture/release")
        device.succeed("systemctl thaw " + follow_up)

        central.succeed("systemd-run --unit=pika-review-resume /bin/sh -c " + shlex.quote(
            watch + " " + str(before[-1]["cursor"]) + " > /run/pika-review-resume.log 2>&1"
        ))
        progress = []

        def workflow_finished(last):
            code, text = central.execute(status)
            if code == 0:
                observation = json.loads(text)
                attempts = {
                    name: stage["attempts"][-1]["state"] if stage["attempts"] else stage["state"]
                    for name, stage in observation["stages"].items()
                }
                current = {"phase": observation["phase"], "stages": attempts}
                if not progress or current != progress[-1]:
                    log.info("Review progress: " + json.dumps(current, sort_keys=True))
                    progress.append(current)
                if observation["phase"] in ("completed", "failed", "partial"):
                    return True
            if last:
                log.error(device.succeed("journalctl -u " + follow_up + " -n 25 --no-pager"))
                log.error(central.succeed("journalctl -u review-provider.service -n 25 --no-pager"))
            return False

        retry(workflow_finished, timeout_seconds=300)
        result = json.loads(central.succeed(status))
        if result["phase"] != "partial":
            log.error(central.succeed("journalctl -u review-provider.service -n 25 --no-pager"))
        assert result["phase"] == "partial", result
        assert private_marker not in json.dumps(result)
        central.wait_until_succeeds("grep -q '\"phase\":\"partial\"' /run/pika-review-resume.log")
        after = [json.loads(line) for line in central.succeed("cat /run/pika-review-resume.log").splitlines()]
        assert [event["phase"] for event in after] == ["planning", "reviewing", "synthesizing", "partial"], after
        cursors = [event["cursor"] for event in before + after]
        assert cursors == sorted(set(cursors)), cursors
        assert result["revision"] == revision and result["id"] == run, result
        assert result["question"] is None and result["clarifications"] == clarifications, result
        assert result["workflow"] == "release-check", result
        assert result["stageOrder"] == [
            "plan", "plan.r1", "behavior", "regression-coverage", "second-look", "wake.r1", "synthesis",
        ], result
        assert len(result["findings"]) == 2, result
        assert {(item["file"], item["line"], item["evidence"]) for item in result["findings"]} == {
            ("central/src/reviews.rs", 302, "let valid_patch = evidence::is_review_patch(&request.patch);"),
        }, result["findings"]
        assert result["criterionResults"] == [{
            **criterion, "status": "passed",
            "reason": "The admission branch returns an invalid-input error when the patch has no reviewable change.",
            "evidence": [{
                "slot": "behavior", "file": "central/src/reviews.rs", "line": 337,
                "excerpt": "None if !valid_patch => {",
            }],
        }], result["criterionResults"]
        stale_report = (
            "curl --silent --show-error --connect-timeout 4 --max-time 10 "
            "--output /dev/null --write-out '%{http_code}' "
            f'-H "Authorization: Bearer $(jq -er .token {follow_up_identity})" '
            "-H 'Content-Type: application/json' --data " + shlex.quote(json.dumps({
                "key": old_key, "result": {"state": "succeeded", "output": {"stale": True}},
            })) + " https://central/v1/devices/worker-follow-up/complete"
        )
        assert device.succeed(stale_report) == "409"
        [asked] = result["stages"]["plan"]["attempts"][0]["output"]["actions"]
        assert asked == {"type": "ask", "question": question["question"], "reason": question["reason"]}, asked
        [plan] = result["stages"]["plan.r1"]["attempts"][0]["output"]["actions"]
        briefs = {worker["slot"]: worker for worker in plan["workers"]}
        assert set(briefs) == {"behavior", "regression-coverage", "second-look"}, briefs
        wait = plan["wait"]
        assert wait["slot"] == "regression-coverage" and wait["afterCursor"] > 0, wait
        wake = result["stages"]["wake.r1"]
        [wake_attempt] = wake["attempts"]
        assert wake_attempt["output"]["actions"] == [{"type": "continue"}], wake
        wake_job = json.loads(central.succeed(request("/v1/jobs/" + wake["id"])))["job"]
        wake_artifact = json.loads(base64.b64decode(wake_job["input"]["artifact"]["content_base64"]))
        event = wake_artifact["event"]
        assert wait["afterCursor"] < event["cursor"] == wake_artifact["waitCursor"], wake_artifact
        assert event["kind"] == "child_result" and event["slot"] == "regression-coverage", event
        lead_sessions = set()
        worker_sessions = set()
        model_calls = 0
        for name, stage in result["stages"].items():
            if name == "behavior":
                lost, attempt = stage["attempts"]
                assert lost["key"] == old_key and lost["state"] == "expired" and lost["output"] is None, lost
                assert attempt["key"]["generation"] == 2 and attempt["key"]["job"] == old_key["job"], attempt
            else:
                [attempt] = stage["attempts"]
            expected_device = "worker" if name == "plan" else "worker-follow-up"
            assert attempt["key"]["device"] == expected_device, attempt
            output = attempt["output"]
            if name == "second-look":
                assert stage["state"] == attempt["state"] == "failed", stage
                assert output["reason"] == "sandbox_command_failed", output
                assert attempt["transcriptAvailable"] is True, attempt
                failure_path = "/v1/reviews/" + run + "/transcripts/second-look/" + str(attempt["key"]["generation"])
                archived_failure = json.loads(central.succeed(request(failure_path)))
                assert archived_failure["sessionId"] == output["sessionId"], archived_failure
                assert any(
                    message["role"] == "assistant" and message["text"] == private_marker + "incomplete"
                    for message in archived_failure["transcript"]["messages"]
                ), archived_failure
                model_calls += 1
                continue
            assert attempt["state"] == "succeeded", attempt
            assert output["revision"] == revision and output["usage"]["source"] == "provider", output
            assert output["usage"]["modelCalls"] == (3 if name in briefs else 2), output["usage"]
            model_calls += output["usage"]["modelCalls"]
            if name in briefs:
                worker_sessions.add(output["sessionId"])
                assert stage["reportVerdict"] == "accepted", stage
                assert attempt["transcriptAvailable"] is True and "transcript" not in output, attempt
                brief = briefs[name]
                assert all(brief[field] for field in ("scope", "evidence", "verification")), brief
                job = json.loads(central.succeed(request("/v1/jobs/" + stage["id"])))["job"]
                artifact = json.loads(base64.b64decode(job["input"]["artifact"]["content_base64"]))
                assert artifact["criteria"] == [criterion], artifact
                assert artifact["prompt"].endswith(
                    f'{brief["scope"]}\n\nEvidence to return: {brief["evidence"]}'
                    f'\nVerification procedure: {brief["verification"]}'
                ), name
            else:
                lead_sessions.add(output["sessionId"])
        assert len(lead_sessions) == 1, lead_sessions
        assert len(worker_sessions) == 2 and lead_sessions.isdisjoint(worker_sessions), worker_sessions
        regression_attempt = result["stages"]["regression-coverage"]["attempts"][0]
        transcript_path = "/v1/reviews/" + run + "/transcripts/regression-coverage/" + str(
            regression_attempt["key"]["generation"]
        )
        transcript = json.loads(central.succeed(request(transcript_path)))
        assert transcript["sessionId"] == regression_attempt["output"]["sessionId"], transcript
        assert any(
            message["role"] == "user" and answer in message["text"] and briefs["regression-coverage"]["scope"] in message["text"]
            for message in transcript["transcript"]["messages"]
        ), transcript
        report = json.loads(central.succeed(request("/v1/projects/fixture/budget?run=" + run)))
        assert report["run"] == run and int(report["budget"]["reservedNanoUsd"]) > 0, report
        assert report["budget"]["estimatedSpentNanoUsd"] == str(350 * model_calls), report
        usage = report["usage"]
        assert usage["reportedRequests"] == model_calls and usage["unknownRequests"] == 1, usage
        assert usage["tokens"] == {
            "input": str(20 * model_calls), "output": str(7 * model_calls),
            "cacheRead": str(5 * model_calls), "cacheWrite": "0",
        }, usage

        retry(lambda _last: central.execute(
            "curl -fs " + traces_url + " | grep -q '\"name\": \"pika.review\"'"
        )[0] == 0, timeout_seconds=30)
        batches = json.loads(central.succeed("curl -fs " + traces_url))
        spans = [
            span
            for batch in batches
            for resource in batch["resourceSpans"]
            for scope in resource["scopeSpans"]
            for span in scope["spans"]
            if span["traceId"] == result["traceId"]
        ]
        trace_body = json.dumps(spans)
        for private in (
            private_marker, answer, question["question"], "Review pika-pi patch admission.",
            "central/src/reviews.rs", "let valid_patch", "Quote the added patch validation",
            "fixture-review-token", "fixture-trace-token",
        ):
            assert private not in trace_body, private

        def tag(span, key):
            return next((item["value"]["stringValue"] for item in span["attributes"] if item["key"] == key), None)

        def find_span(name, stage=None, outcome=None):
            [match] = [
                span for span in spans
                if span["name"] == name
                and (stage is None or tag(span, "pika.stage") == stage)
                and (outcome is None or tag(span, "pika.outcome") == outcome)
            ]
            return match

        root = find_span("pika.review", outcome="partial")
        span_by_id = {span["spanId"]: span for span in spans}
        assert len(span_by_id) == len(spans), spans
        swarm = find_span("pika.swarm", "plan")
        planned = span_by_id[swarm["parentSpanId"]]
        assert span_by_id[planned["parentSpanId"]]["parentSpanId"] == root["spanId"]
        failed = find_span("pika.device.attempt", "second-look", "failed")
        assert failed["status"]["code"] == 2 and failed["parentSpanId"] == swarm["spanId"], failed
        assert find_span("gen_ai.chat", "second-look")["parentSpanId"] == failed["spanId"]
        sibling = find_span("pika.device.attempt", "behavior", "expired")
        assert sibling["parentSpanId"] == swarm["spanId"], sibling
        assert int(sibling["startTimeUnixNano"]) <= int(failed["startTimeUnixNano"]) < int(sibling["endTimeUnixNano"])
        wake_span = find_span("pika.agent", "wake")
        assert wake_span["spanId"] == wake_attempt["output"]["span"]["spanId"], wake_span
        assert span_by_id[wake_span["parentSpanId"]]["parentSpanId"] == planned["spanId"]
        synthesis_span = find_span("pika.device.attempt", "synthesis")
        assert synthesis_span["parentSpanId"] == wake_span["spanId"], synthesis_span

    with subtest("Use the packaged Pi planner to decompose a scoped project group"):
        central.succeed(request("/v1/projects/consumer", "PUT", {"name": "Dependent project"}))
        submitted = json.loads(central.succeed(request("/v1/task-groups", "POST", {
            "requestId": "vm-plan",
            "outcome": "Publish a schema and update its consumer.",
            "planningProject": "fixture",
            "targets": [
                {"project": "consumer"},
                {"project": "fixture", "constraints": ["Maintain existing schema compatibility."]},
            ],
        })))
        assert submitted["planning"] == {"project": "fixture", "state": "pending"}, submitted
        assert all(target["id"] is None for target in submitted["targets"]), submitted
        planner_detail = request("/v1/task-groups/" + submitted["id"])

        def group_planned(last):
            code, body = central.execute(planner_detail)
            if code != 0:
                return False
            detail = json.loads(body)
            if last or detail["planning"]["state"] == "failed":
                log.info("Group planning status: " + body)
            return detail["planning"]["state"] == "applied"

        retry(group_planned, timeout_seconds=180)
        planned = json.loads(central.succeed(planner_detail))
        [consumer, producer] = planned["targets"]
        assert consumer["outcome"] == "Update the schema consumer." and consumer["dependsOn"] == ["fixture"], planned
        assert producer["outcome"] == "Publish the compatible schema.", planned
        assert producer["constraints"] == ["Maintain existing schema compatibility."], planned
        assert all(target["id"].startswith("implementation-") for target in planned["targets"]), planned

    with subtest("Review the committed source snapshot without a diff"):
        revision = "189dab84b33fbc718618cf208baa05f668799952"
        private_source = "pika-fixture-private-source-sentinel"
        source = f"# {private_source}\nDEFAULT_RETRY_LIMIT = 0\n"
        manifest = json.dumps({"version": 1, "revision": revision, "files": [{
            "path": "src/settings.py", "mode": "100644", "contentBase64": base64.b64encode(source.encode()).decode(),
        }]})
        sha256 = hashlib.sha256(manifest.encode()).hexdigest()
        central.succeed(
            curl + "-X PUT -H 'Content-Type: application/json' --data-binary "
            + shlex.quote(manifest) + " https://central/v1/projects/fixture/review-snapshots/" + sha256
        )
        snapshot_review = json.loads(central.succeed(request("/v1/tasks", "POST", {
            "requestId": "vm-source",
            "project": "fixture",
            "outcome": "Review the pinned repository snapshot.",
            "criteria": ["Determine the default retry limit from committed source."],
            "review": {"workflow": "snapshot-check", "revision": revision, "sourceSnapshotSha256": sha256},
        })))
        assert snapshot_review["sourceOnly"] is True, snapshot_review
        snapshot_id = snapshot_review["id"]
        snapshot_status = request("/v1/tasks/" + snapshot_id)

        def snapshot_review_finished(last):
            code, body = central.execute(snapshot_status)
            if code != 0:
                return False
            detail = json.loads(body)
            if last or detail["phase"] in ("failed", "partial"):
                log.info("Snapshot review status: " + body)
            return detail["phase"] in ("completed", "failed", "partial")

        retry(snapshot_review_finished, timeout_seconds=240)
        result = json.loads(central.succeed(snapshot_status))
        assert result["phase"] == "completed" and result["sourceOnly"] is True, result
        assert result["sourceSnapshotSha256"] == sha256, result
        assert len(result["findings"]) == 1 and result["findings"][0]["line"] == 2, result
        assert result["findings"][0]["evidence"] == "DEFAULT_RETRY_LIMIT = 0", result
        assert result["criterionResults"][0]["status"] == "passed", result
        assert result["synthesisSummary"] == {
            "evidenceGroups": [{
                "canonical": {"slot": "source-behavior", "index": 0},
                "evidence": [{"slot": slot, "index": 0} for slot in ("source-behavior", "source-tests")],
                "disagreementReason": "The code shows the same default; the reviewers differ on its practical impact.",
            }],
            "limitations": [],
        }, result
        assert private_source not in json.dumps(result), result
        [source_attempt] = result["stages"]["source-behavior"]["attempts"]
        assert source_attempt["transcriptAvailable"] is True, source_attempt
        source_archive = json.loads(central.succeed(request(
            "/v1/reviews/" + snapshot_id + "/transcripts/source-behavior/" + str(source_attempt["key"]["generation"])
        )))
        assert private_source not in json.dumps(source_archive), source_archive

        def source_review_spans():
            return [
                span
                for batch in json.loads(central.succeed("curl -fs " + traces_url))
                for resource in batch["resourceSpans"]
                for scope in resource["scopeSpans"]
                for span in scope["spans"]
                if span["traceId"] == result["traceId"]
            ]

        retry(lambda _last: any(
            span["name"] == "pika.review" for span in source_review_spans()
        ), timeout_seconds=30)
        source_trace = json.dumps(source_review_spans())
        assert private_source not in source_trace and "DEFAULT_RETRY_LIMIT" not in source_trace
  '') + ''
    with subtest("Cancel both active sandboxed Pi reviewers through the Central task CLI"):
        cancel_outcome = "Cancel this review after both reviewers read the patch."
        cancel_marker = "pika-cancel-private-review-patch-7fdb43"
        cancel_patch = (
            "diff --git a/cancellation.txt b/cancellation.txt\nnew file mode 100644\n"
            "--- /dev/null\n+++ b/cancellation.txt\n@@ -0,0 +1 @@\n"
            + f"+{cancel_marker}\n"
        )
        cancel_slots = {"cancel-behavior", "cancel-tests"}
        submitted = json.loads(central.succeed(request("/v1/tasks", "POST", {
            "requestId": "vm-cancel",
            "project": "fixture",
            "outcome": cancel_outcome,
            "criteria": ["Inspect the supplied diff before reporting findings."],
            "review": {"workflow": "cancel-check", "revision": "a" * 40, "patch": cancel_patch},
        })))
        cancel_id = submitted["id"]
        cancel_status = request("/v1/tasks/" + cancel_id)
        provider = "http://127.0.0.1:18786/fixture"

        def both_read_patch(last):
            if central.execute("curl -fs " + provider + "/cancel-ready")[0] == 0:
                return True
            current = json.loads(central.succeed(cancel_status))
            if last or current["phase"] in ("failed", "partial", "completed", "cancelled"):
                log.error(central.succeed("journalctl -u review-provider.service -n 20 --no-pager"))
                assert current["phase"] in ("planning", "reviewing"), current
                log.error("Review did not reach both cancellation gates: " + json.dumps(current))
            return False

        retry(both_read_patch, timeout_seconds=300)
        running = json.loads(central.succeed(cancel_status))
        assert running["phase"] == "reviewing", running
        active = {}
        for slot in cancel_slots:
            [attempt] = running["stages"][slot]["attempts"]
            assert attempt["state"] == "leased" and attempt["output"] is None, attempt
            active[slot] = attempt["key"]
        assert len({(key["device"], key["worker"]) for key in active.values()}) == 2, active
        units = {
            "worker": "pika-pi-device.service",
            "worker-follow-up": "pika-pi-device-follow-up.service",
        }
        cgroups = []
        for device_id in {key["device"] for key in active.values()}:
            control = device.succeed("systemctl show -p ControlGroup --value " + units[device_id]).strip()
            assert control.startswith("/system.slice/"), control
            cgroups += device.succeed(shlex.join([
                "find", "/sys/fs/cgroup" + control, "-mindepth", "1", "-maxdepth", "1", "-type", "d",
                "-name", "pika-tool-*",
            ])).splitlines()
        assert len(cgroups) == 2, cgroups
        for group in cgroups:
            assert "populated 1" in device.succeed("cat " + shlex.quote(group + "/cgroup.events")).splitlines()
            assert device.succeed("cat " + shlex.quote(group + "/cgroup.procs")).split(), group

        try:
            cancelling = json.loads(central.succeed(cli + " cancel " + shlex.quote(cancel_id)))
            assert cancelling["id"] == cancel_id and cancelling["phase"] in ("cancelling", "cancelled"), cancelling

            def cleanup_confirmed(last):
                current = json.loads(central.succeed(cancel_status))
                if last:
                    log.info("Cancellation status: " + json.dumps(current))
                return current["phase"] == "cancelled" and current["cancellationCleanup"] == "confirmed"

            retry(cleanup_confirmed, timeout_seconds=150)
            cancelled = json.loads(central.succeed(cancel_status))
            assert cancelled["state"] == "cancelled" and not cancelled["findings"], cancelled
            assert "synthesis" not in cancelled["stages"] and cancel_marker not in json.dumps(cancelled), cancelled
            for slot, key in active.items():
                [attempt] = cancelled["stages"][slot]["attempts"]
                assert attempt["key"] == key and attempt["state"] == "cancelled", attempt
                assert attempt["output"] is None and not attempt.get("transcriptAvailable"), attempt
                assert attempt["finished_at_ms"] <= attempt["cleanup_confirmed_at_ms"] < attempt["expires_at_ms"], attempt
            for group in cgroups:
                device.fail("test -e " + shlex.quote(group))
        finally:
            central.succeed("curl -fs -X POST " + provider + "/cancel-release")

        def cancellation_spans():
            return [
                span
                for batch in json.loads(central.succeed("curl -fs " + traces_url))
                for resource in batch["resourceSpans"]
                for scope in resource["scopeSpans"]
                for span in scope["spans"]
                if span["traceId"] == cancelled["traceId"]
            ]

        def attribute(span, key):
            return next((item["value"]["stringValue"] for item in span["attributes"] if item["key"] == key), None)

        retry(lambda _last: any(span["name"] == "pika.review" for span in cancellation_spans()), timeout_seconds=30)
        spans = cancellation_spans()
        [swarm] = [span for span in spans if span["name"] == "pika.swarm"]
        [root] = [span for span in spans if span["name"] == "pika.review"]
        parents = {span["spanId"]: span["parentSpanId"] for span in spans if "parentSpanId" in span}
        assert parents[parents[swarm["parentSpanId"]]] == root["spanId"], spans
        assert attribute(root, "pika.outcome") == "cancelled", root
        workers = [
            span for span in spans
            if span["name"] == "pika.device.attempt" and attribute(span, "pika.stage") in cancel_slots
        ]
        assert {attribute(span, "pika.stage") for span in workers} == cancel_slots and len(workers) == 2, workers
        assert all(span["parentSpanId"] == swarm["spanId"] and attribute(span, "pika.outcome") == "cancelled"
                   for span in workers), workers
        assert max(int(span["startTimeUnixNano"]) for span in workers) < min(
            int(span["endTimeUnixNano"]) for span in workers
        ), workers
        trace = json.dumps(spans)
        for private in (cancel_marker, cancel_outcome, "cancellation.txt", "fixture-review-token", "fixture-trace-token"):
            assert private not in trace, private
  '';
}
