{ pika }:
{
  name = "pika-pi-project-service-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.workspace = { lib, pkgs, ... }:
    let
      gatewayFixture = pkgs.writeText "pika-pi-test-model-gateway.py" (builtins.readFile ./project-model-gateway.py);
      gatewayConfig = pkgs.writeText "pika-pi-test-model-gateway.json" (builtins.toJSON {
        centralUrl = "http://127.0.0.1:18786";
        upstreamUrl = "http://127.0.0.1:18786/v1/responses";
        executorId = "workspace-runner";
        provider = "fixture";
        model = "fixture-responses";
        version = "v1";
        contextWindow = 4096;
        maxOutputTokens = 64;
      });
      fixture = pkgs.writeShellScript "pika-pi-test-codex" ''
        set -eu
        if [ "$#" -eq 1 ] && [ "$1" = --version ]; then
          echo 'codex-cli 0.172.0'
          exit 0
        fi
        gateway=
        while [ "$#" -gt 0 ]; do
          case "$1" in
            default_permissions=pika_inspect) mode=read-only ;;
            default_permissions=pika_implement) mode=workspace-write ;;
            model_providers.pika-implementation-gateway.base_url=*)
              gateway=$(printf '%s' "$1" | ${pkgs.coreutils}/bin/cut -d '"' -f 2)
              ;;
            --output-last-message) output="$2"; shift ;;
          esac
          shift
        done
        ${pkgs.coreutils}/bin/cat >/dev/null
        case "$output" in
          */operator.json)
            test "$mode" = read-only
            if [ -n "$gateway" ]; then
              test -z "$(${pkgs.coreutils}/bin/printenv PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE || true)"
              ${lib.getExe pkgs.curl} --fail --silent --show-error --max-time 15 --output /dev/null \
                -H "Authorization: Bearer $PIKA_IMPLEMENTATION_MODEL_GATEWAY_BEARER" \
                -H 'Content-Type: application/json' \
                --data '{"model":"fixture-responses","stream":true,"input":"test request"}' "$gateway/responses"
              printf '%s\n' '{"action":"ask","summary":"The gateway responded.","scope":"","question":"Keep the stylesheet?","reason":"The operator completed the metered request.","workflow":""}' > "$output"
              exit 0
            fi
            printf '%s\n' '{"action":"delegate","summary":"The change is scoped.","scope":"Update the fixture stylesheet.","question":"","reason":""}' > "$output"
            ;;
          *)
            if [ "$mode" = workspace-write ]; then
              printf '%s\n' "$$" > "$CODEX_HOME/agent.pid"
              ${lib.getExe' pkgs.util-linux "setsid"} --fork ${pkgs.bash}/bin/bash -c '
                printf "%s\n" "$$" > "$CODEX_HOME/detached.pid"
                exec ${pkgs.coreutils}/bin/sleep 300
              '
              ${pkgs.bubblewrap}/bin/bwrap --unshare-user --unshare-net \
                --ro-bind /nix/store /nix/store --bind "$CODEX_HOME" /probe --chdir /probe \
                ${pkgs.bash}/bin/bash -c '
                  printf "%s\n" "$$" > child.pid
                  while [ ! -f release-child ]; do ${pkgs.coreutils}/bin/sleep 1; done
                '
              printf '%s\n' 'body { color: navy; }' > theme.css
              printf '%s\n' '{"status":"ready","summary":"Updated the fixture stylesheet.","question":"","reason":""}' > "$output"
            else
              test "$mode" = read-only
              ${pkgs.git}/bin/git diff --cached -- theme.css | ${pkgs.gnugrep}/bin/grep -Fq '+body { color: navy; }'
              printf '%s\n' '{"approved":true,"reason":"The staged stylesheet matches the requested color."}' > "$output"
            fi
            ;;
        esac
      '';
    in {
      imports = [ pika.nixosModules.project-service ];

      environment.systemPackages = [ pkgs.curl pkgs.git ];
      environment.etc = {
        "pika-fixture-close-terminal.py".source = ../../service/close-submitting-terminal.py;
        "pika-fixture-cli".source = lib.getExe pika.packages.${pkgs.stdenv.hostPlatform.system}.pika-pi;
        "pika-fixture-python".source = lib.getExe pkgs.python3;
      };
      users.groups.pika-workspace = {};
      users.users.pika-workspace = {
        isSystemUser = true;
        group = "pika-workspace";
      };

      services.pika-pi.project-service = {
        enable = true;
        user = "pika-workspace";
        project = "workspace-fixture";
        port = 8785;
        checkout = "/var/lib/pika-fixture-checkout";
        codexHome = "/var/lib/pika-fixture-codex";
        codexExecutable = toString fixture;
        modelGateway = {
          configFile = toString gatewayConfig;
          executorTokenFile = "/run/pika-fixture-executor-token";
          upstreamTokenFile = "/run/pika-fixture-provider-token";
        };
        resources = {
          cpuPercent = 50;
          memoryBytes = 512 * 1024 * 1024;
          maxTasks = 96;
          agentTimeoutMs = 120000;
        };
      };
      systemd.services.pika-pi-project-service = {
        wantedBy = lib.mkForce [];
        environment.PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
      };
      systemd.services.pika-fixture-model-gateway.serviceConfig.ExecStart =
        "${lib.getExe pkgs.python3} ${gatewayFixture} /run/pika-fixture-model-audit";
      systemd.tmpfiles.rules = [
        "f /run/pika-fixture-executor-token 0400 root root - fixture-executor-token"
        "f /run/pika-fixture-provider-token 0400 root root - fixture-provider-token"
      ];
    };

  testScript = ''
    import json
    import shlex

    unit = "pika-pi-project-service.service"
    api = "http://127.0.0.1:8785"
    checkout = "/var/lib/pika-fixture-checkout"
    codex = "/var/lib/pika-fixture-codex"
    curl = "curl --fail --silent --show-error --connect-timeout 4 --max-time 10 "
    service_pid = f"systemctl show -p MainPID --value {unit}"
    cli = "/etc/pika-fixture-cli"
    cli_env = "env PIKA_SERVICE_URL=" + shlex.quote(api)
    project_git = f"runuser -u pika-workspace -- git -C {checkout} "

    with subtest("Start the project API with kernel-enforced limits"):
        workspace.start()
        workspace.wait_for_unit("multi-user.target")
        workspace.succeed(f"install -d -m 0700 -o pika-workspace {checkout} {codex}")
        workspace.succeed("runuser -u pika-workspace -- sh -eu -c " + shlex.quote(f"""
            cd {checkout}
            git init -q
            git config user.name 'Fixture'
            git config user.email 'fixture@example.test'
            echo 'body {{ color: green; }}' > theme.css
            git add theme.css
            git commit -qm 'Create fixture baseline'
        """))
        workspace.succeed(f"systemctl start {unit}")
        workspace.wait_for_unit(unit)
        identity = curl + api + "/internal/project-executor/identity"
        workspace.wait_until_succeeds(identity)
        assert json.loads(workspace.succeed(identity))["project"] == "workspace-fixture"
        group = workspace.succeed(f"systemctl show -p ControlGroup --value {unit}").strip()
        assert group.endswith("/" + unit), group
        cgroup = shlex.quote("/sys/fs/cgroup" + group)
        quota, period = map(int, workspace.succeed(f"cat {cgroup}/cpu.max").split())
        assert quota * 100 == period * 50, (quota, period)
        assert int(workspace.succeed(f"cat {cgroup}/memory.max")) == 512 * 1024 * 1024
        assert int(workspace.succeed(f"cat {cgroup}/memory.swap.max")) == 0
        assert int(workspace.succeed(f"cat {cgroup}/pids.max")) == 96

    with subtest("Finish a CLI task after terminal close and reap descendants from the unit cgroup"):
        main_pid = int(workspace.succeed(service_pid))
        assert main_pid > 0
        baseline = workspace.succeed(project_git + "rev-parse HEAD").strip()
        markdown = "/tmp/pika-fixture-task.md"
        workspace.succeed(f"printf '%s\\n' 'Update the fixture stylesheet to navy.' > {markdown}")
        task_id = "task-cgroup-fixture"
        submit = [
            "/etc/pika-fixture-python", "/etc/pika-fixture-close-terminal.py", cli, "workspace-fixture",
            markdown, "cgroup-fixture", task_id, "--constraint=Keep the stylesheet filename.",
            "--criterion=The foreground is navy.",
        ]
        cursor = int(workspace.succeed(
            cli_env + " PIKA_TEST_PTY_TIMEOUT=90 " + shlex.join(submit), timeout=105
        ))
        assert cursor > 0, cursor
        task_url = api + "/v1/tasks/" + task_id
        status = curl + task_url
        running = json.loads(workspace.succeed(status))
        assert running["state"] == "running", running
        assert int(workspace.succeed(service_pid)) == main_pid
        assert workspace.succeed(project_git + "rev-parse HEAD").strip() == baseline
        workspace.wait_until_succeeds(f"test -s {codex}/agent.pid && test -s {codex}/child.pid && test -s {codex}/detached.pid")
        pids = map(int, workspace.succeed(f"cat {codex}/agent.pid {codex}/child.pid {codex}/detached.pid").split())
        agent, child, detached = pids
        assert len({agent, child, detached}) == 3
        for pid in (agent, child, detached):
            assert workspace.succeed(f"cat /proc/{pid}/cgroup").strip() == "0::" + group
        workspace.succeed(f"touch {codex}/release-child")

        def task_finished(last):
            result = json.loads(workspace.succeed(status))
            return result["state"] in ("succeeded", "failed", "cancelled")

        retry(task_finished, timeout_seconds=90)
        result = json.loads(workspace.succeed(status))
        assert result["state"] == "succeeded", result
        commit = workspace.succeed(project_git + "rev-parse HEAD").strip()
        assert commit != baseline and result["commitSha"] == commit, result
        assert int(workspace.succeed(service_pid)) == main_pid
        workspace.fail(f"test -e /proc/{detached}")
        assert workspace.succeed(f"cat {checkout}/theme.css").strip() == "body { color: navy; }"

        replay = cli_env + " " + shlex.join(["timeout", "30s", cli, "task", "watch", task_id, str(cursor)])
        events = [json.loads(line) for line in workspace.succeed(replay).splitlines()]
        assert all(event["cursor"] > cursor for event in events), events
        assert events[-1]["phase"] == "completed", events
        event_history = curl + shlex.quote(task_url + f"/events?after={cursor}")
        assert json.loads(workspace.succeed(event_history))["events"] == events

    with subtest("Keep the task result and event replay after the service restarts"):
        workspace.succeed(f"systemctl restart {unit}")
        workspace.wait_until_succeeds(identity)
        assert int(workspace.succeed(service_pid)) not in (0, main_pid)
        result = json.loads(workspace.succeed(status))
        assert result["state"] == "succeeded" and result["commitSha"] == commit, result
        assert json.loads(workspace.succeed(event_history))["events"] == events

    with subtest("Load private gateway credentials and meter a Central-assigned task"):
        workspace.fail("runuser -u pika-workspace -- test -r /run/pika-fixture-executor-token")
        workspace.fail("runuser -u pika-workspace -- test -r /run/pika-fixture-provider-token")
        workspace.succeed("systemctl start pika-fixture-model-gateway.service")
        workspace.wait_until_succeeds(curl + "http://127.0.0.1:18786/health")
        instance = json.loads(workspace.succeed(identity))["instanceId"]
        request_id = "central-" + "7" * 32
        resume_token = "a" * 64
        body = shlex.quote(json.dumps({
            "requestId": request_id,
            "project": "workspace-fixture",
            "outcome": "Check the project model budget.",
        }))
        workspace.succeed(curl + f"-H 'x-pika-project-instance: {instance}' "
            f"-H 'x-pika-project-resume-token: {resume_token}' "
            "-H 'Content-Type: application/json' --data " + body + " " + api + "/v1/tasks")
        metered_status = curl + api + "/v1/tasks/task-" + request_id

        def metered_ready(last):
            result = json.loads(workspace.succeed(metered_status))
            return result["state"] in ("waiting", "failed", "cancelled")

        retry(metered_ready, timeout_seconds=60)
        result = json.loads(workspace.succeed(metered_status))
        assert result["state"] == "waiting", result
        assert result["question"]["question"] == "Keep the stylesheet?", result
        audit = [json.loads(line) for line in workspace.succeed("cat /run/pika-fixture-model-audit").splitlines()]
        assert [row["event"] for row in audit] == ["reservation", "provider", "settlement"], audit
        reservation, provider, settlement = [row["body"] for row in audit]
        assert reservation["provider"] == "fixture" and reservation["version"] == "v1", reservation
        assert reservation["model"] == provider["model"] == "fixture-responses", audit
        assert provider["max_output_tokens"] == 64 and provider["store"] is False, provider
        assert reservation["localInstance"] == settlement["localInstance"] == instance, audit
        assert settlement["usage"] == {"input": 4, "output": 3, "cacheRead": 2, "cacheWrite": 0}, settlement

    with subtest("Reject startup when a systemd override relaxes the CPU limit"):
        workspace.succeed(f"systemctl stop {unit}")
        dropin = f"/run/systemd/system/{unit}.d"
        workspace.succeed(f"mkdir -p {dropin}")
        workspace.succeed(f"printf '[Service]\\nCPUQuota=100%%\\n' > {dropin}/90-unbounded.conf")
        workspace.succeed("systemctl daemon-reload")
        workspace.fail(f"systemctl start {unit}")
        workspace.succeed(f"journalctl -u {unit} --no-pager | grep -F 'pika-pi project cgroup limits are unavailable'")
        workspace.fail(curl + api + "/internal/project-executor/identity")
  '';
}
