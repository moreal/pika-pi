{ pika, parallelReview ? false, restartDuringReview ? false }:
let
  webAddress = "11.0.0.251";
  reviewWorkflow = "fixture-parallel-review";
in
assert !restartDuringReview || parallelReview;
{
  name = if restartDuringReview then "pika-pi-project-pi-swarm-restart-vm"
    else if parallelReview then "pika-pi-project-pi-swarm-vm" else "pika-pi-project-pi-vm";

  requiredFeatures.kvm = false;
  qemu.forceAccel = false;

  nodes.workspace = { lib, pkgs, ... }:
    let
      gatewayConfig = pkgs.writeText "pika-project-pi-test-gateway.json" (builtins.toJSON {
        centralUrl = "http://127.0.0.1:8765";
        upstreamUrl = "http://127.0.0.1:18787/v1/responses";
        executorId = "workspace-pi-runner";
        provider = "fixture";
        model = "fixture-project-pi";
        version = "v1";
        contextWindow = 32768;
        maxOutputTokens = 384;
      });
      checkRuntime = pkgs.closureInfo { rootPaths = [ pkgs.gnugrep ]; };
      allowedTool = pkgs.writeShellScriptBin "pika-fixture-tool-allowed" ''
        printf '%s\n' pika-fixture-tool-allowed
      '';
      otherTool = pkgs.writeShellScriptBin "pika-fixture-tool-other" ''
        printf '%s\n' pika-fixture-tool-other
      '';
      webFixtureTLS = pkgs.runCommand "pika-project-pi-test-tls" { nativeBuildInputs = [ pkgs.openssl ]; } ''
        mkdir -p "$out"
        openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
          -keyout "$out/key.pem" -out "$out/cert.pem" -subj /CN=allowed.pika.test \
          -addext subjectAltName=DNS:allowed.pika.test,DNS:narrowed.pika.test
      '';
      webFixtureCA = pkgs.writeText "pika-project-pi-test-ca.cjs" ''
        const { syncBuiltinESMExports } = require("node:module");
        const https = require("node:https");
        const { readFileSync } = require("node:fs");
        const certificate = readFileSync("${webFixtureTLS}/cert.pem", "utf8");
        const fixtureHosts = new Set(["allowed.pika.test", "narrowed.pika.test"]);
        const request = https.request;
        https.request = (options, ...args) => request(
          fixtureHosts.has(options?.hostname) ? { ...options, ca: [certificate] } : options,
          ...args,
        );
        syncBuiltinESMExports();
      '';
      projectPi = pika.packages.${pkgs.stdenv.hostPlatform.system}.project-service.projectPi;
      projectBroker = pkgs.writeShellScript "pika-project-pi-test-broker" ''
        export NODE_OPTIONS=--require=${webFixtureCA}
        exec ${projectPi}/bin/pika-pi-project-broker "$@"
      '';
      fixtureSwarm = pkgs.writeText "pika-project-pi-test-swarm.toml" ''
        [workflows.${reviewWorkflow}]
        coordinator = "project-operator"
        workers = [{ slot = "behavior", agent = "correctness" }, { slot = "coverage", agent = "tests" }]
        concurrency = 2
        aggregation = "review-approvals"
      '';
      trustedPiProfiles = pkgs.writeText "pika-project-pi-test-profiles.toml" ''
        [roles.implementation]
        tools = ["read", "edit", "bash", "webfetch"]
        network = "allowlisted"
        webOrigins = ["https://allowed.pika.test:18443", "https://narrowed.pika.test:18443"]
        toolchains = ["fixture-allowed", "fixture-other"]

        [roles.implementation.resources]
        cpuPercent = 75
        memoryBytes = 536870912
        maxProcesses = 64
      '';
    in {
      imports = [
        pika.nixosModules.project-service
        (import ./project-pi-central-node.nix { inherit pika; })
      ];

      environment.systemPackages = [ pkgs.curl pkgs.findutils pkgs.git pkgs.iproute2 ];
      environment.etc = {
        "pika-fixture-check-executable".text = lib.getExe pkgs.gnugrep;
        "pika-fixture-check-runtime".source = "${checkRuntime}/store-paths";
        "pika-fixture-tool-allowed".text = lib.getExe allowedTool;
        "pika-fixture-tool-other".text = lib.getExe otherTool;
        "pika-fixture-web-ca.pem".source = "${webFixtureTLS}/cert.pem";
        "resolv.conf".text = "nameserver 127.0.0.1\n";
      };
      networking.resolvconf.enable = false;
      services.resolved.enable = lib.mkForce false;
      services.dnsmasq = {
        enable = true;
        resolveLocalQueries = false;
        settings = {
          interface = "lo";
          listen-address = "127.0.0.1";
          bind-interfaces = true;
          no-resolv = true;
          local = "/pika.test/";
          host-record = "allowed.pika.test,narrowed.pika.test,${webAddress}";
        };
      };
      users.groups.pika-workspace = {};
      users.users.pika-workspace = {
        isSystemUser = true;
        group = "pika-workspace";
      };

      services.pika-pi.project-service = {
        enable = true;
        user = "pika-workspace";
        project = "workspace-pi-fixture";
        port = 8785;
        checkout = "/var/lib/pika-fixture-checkout";
        implementationBackend = "pi";
        projectPiProfilesFile = toString trustedPiProfiles;
        projectPiToolchains = {
          fixture-allowed = [ allowedTool ];
          fixture-other = [ otherTool ];
        };
        projectPiResourceLimits = true;
        modelGateway = {
          configFile = toString gatewayConfig;
          executorTokenFile = "/run/pika-fixture-executor-token";
          upstreamTokenFile = "/run/pika-fixture-provider-token";
        };
        resources.agentTimeoutMs = 240000;
      };
      systemd.services.pika-pi-project-service = {
        wantedBy = lib.mkForce [];
        environment = {
          PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
          PIKA_PROJECT_PI_BROKER = toString projectBroker;
        } // lib.optionalAttrs parallelReview {
          PIKA_IMPLEMENTATION_SWARM_CONFIG_FILE = toString fixtureSwarm;
        };
        serviceConfig.EnvironmentFile = "/run/pika-fixture-checks.env";
      };
      systemd.services.pika-pi-project-model-check.environment.PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP = "1";
      systemd.services.pika-fixture-project-pi.serviceConfig.ExecStart =
        "${lib.getExe pkgs.python3} ${./project-pi-provider.py} --tls-address ${webAddress} --tls-cert ${webFixtureTLS}/cert.pem --tls-key ${webFixtureTLS}/key.pem"
        + " --toolchains ${lib.getExe allowedTool} ${lib.getExe otherTool} --live-central"
        + lib.optionalString parallelReview " --parallel-review";
      systemd.tmpfiles.rules = [
        "f /run/pika-fixture-provider-token 0400 root root - fixture-project-pi-token"
        "f /var/lib/pika-fixture-host-canary 0444 root root - readable-outside-worker"
      ];
      virtualisation.cores = 2;
      virtualisation.memorySize = 3072;
    };

  testScript = builtins.readFile ./project-pi-central-assertions.py + "\n" + ''
    import collections
    import shlex
    import time

    unit = "pika-pi-project-service.service"
    central_unit = "pika-pi-central.service"
    executor_unit = "pika-pi-project-executor.service"
    fixture = "http://127.0.0.1:18787"
    parallel_review = ${if parallelReview then "True" else "False"}
    restart_during_review = ${if restartDuringReview then "True" else "False"}
    review_recovery = None
    review_workflow = "${reviewWorkflow}"
    review_slots = [{"id": "behavior", "role": "correctness"}, {"id": "coverage", "role": "tests"}]
    review_plan = {"name": review_workflow, "concurrency": 2, "slots": review_slots} if parallel_review else None
    api = "http://127.0.0.1:8785"
    central_api = "http://127.0.0.1:8765"
    project = "workspace-pi-fixture"
    checkout = "/var/lib/pika-fixture-checkout"
    curl = ["curl", "--fail", "--silent", "--show-error", "--connect-timeout", "4", "--max-time", "10"]
    trace_id = "8291ca9612604ea49a987ac6e7426dbe"
    parent_span_id = "10b526ee2c55f935"
    traceparent = f"00-{trace_id}-{parent_span_id}-01"
    operator_session_path = f"/v1/projects/{project}/operator-session"
    budget_path = f"/v1/projects/{project}/budget"
    baseline_content = "body { color: green; }"
    change = "body { color: navy; }"
    outcome = "Change the fixture stylesheet to the selected color."
    answer = "Use navy for the fixture stylesheet."
    ask_decision = {
        "action": "ask",
        "summary": "The color needs a decision.",
        "scope": "",
        "evidence": "",
        "verification": "",
        "question": "Which color should the fixture stylesheet use?",
        "reason": "The requested outcome depends on the selected color.",
        "workflow": "",
    }
    delegate_decision = {
        "action": "swarm" if parallel_review else "delegate",
        "summary": "The color is selected.",
        "scope": "Change only the existing screen rule in theme.css.",
        "evidence": "Return the exact added CSS rule and the theme.css path as evidence.",
        "verification": "Compare the staged CSS rule with the selected color and report the result.",
        "question": "",
        "reason": "",
        "workflow": review_workflow if parallel_review else "",
    }
    memory_marker = "pika-private-operator-context-31fc2e"
    skill_marker = "pika-selected-skill-body-f9c731"
    profile_path = ".pika-pi/config.toml"
    selected_skill_file = ".pika-pi/skills/plan-style/SKILL.md"
    task_skills = {"operator": ["plan-style"], "reviewer": []} if parallel_review else None
    task_limits = {"cpuPercent": 45, "memoryBytes": 369098752, "maxProcesses": 28}
    task_sandbox = {"implementation": {"resources": task_limits, "timeoutMs": 240000}} if parallel_review else None
    operator_default_skills = [] if task_skills else ["plan-style"]
    role_policy = f"""
    [skills]
    plan-style = "skills/plan-style/SKILL.md"
    unselected = "skills/unselected/SKILL.md"

    [projectService.roles.operator]
    instructions = "pika-committed-operator-instruction-f9c731"
    tools = ["read"]
    skills = {json.dumps(operator_default_skills)}

    [projectService.roles.implementation]
    tools = ["read", "edit", "bash", "webfetch"]
    network = "allowlisted"
    webOrigins = ["https://allowed.pika.test:18443"]
    toolchains = ["fixture-allowed"]

    [projectService.roles.implementation.resources]
    cpuPercent = 50
    memoryBytes = 402653184
    maxProcesses = 32

    [projectService.roles.reviewer]
    tools = ["bash"]
    """
    selected_skill = f"""---
    name: plan-style
    description: Use the explicit planning procedure pika-selected-skill-descriptor-f9c731.
    ---
    Use the planning checklist marker {skill_marker}.
    """
    unselected_skill = """---
    name: unselected
    description: pika-unselected-project-skill-582baa
    ---
    This catalog item is not selected by any role.
    """
    def get(url):
        return json.loads(workspace.succeed(shlex.join(curl + [url])))

    def request(base, path, method="GET", body=None, headers=()):
        command = curl + ["--request", method]
        for key, value in headers:
            command += ["-H", f"{key}: {value}"]
        if body is not None:
            command += ["-H", "Content-Type: application/json", "--data", json.dumps(body)]
        result = workspace.succeed(shlex.join(command + [base + path]))
        return json.loads(result) if result else None

    def central(path, method="GET", body=None, admin=False, trace=None):
        headers = [("Authorization", f"Bearer {admin_token if admin else operator_token}")]
        if trace:
            headers.append(("traceparent", trace))
        return request(central_api, path, method, body, headers)

    def attempts_for_slot(event_page, slot):
        return [event["attempt"] for event in event_page["events"]
                if event.get("kind") == "implementation_attempt" and event["attempt"]["slotId"] == slot]

    def wait_for_central():
        workspace.wait_for_unit(central_unit)
        workspace.wait_until_succeeds(shlex.join(curl + [
            "-H", f"Authorization: Bearer {operator_token}", central_api + "/v1/projects",
        ]))

    def local_task_path(outcome):
        [task] = [task for task in get(api + "/v1/tasks")["tasks"] if task["outcome"] == outcome]
        return "/v1/tasks/" + task["id"]

    def create_issue(issue, title, outcome, criteria):
        central(f"/v1/projects/{project}/issues/{issue}", "PUT",
                {"title": title, "description": outcome, "criteria": criteria}, admin=True)

    def git(*args, directory=checkout):
        return workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "git", "-C", directory, *args])).strip()

    def write_project_file(path, content):
        destination = shlex.quote(checkout + "/" + path)
        parent = shlex.quote(checkout + "/" + path.rsplit("/", 1)[0])
        script = f"mkdir -p {parent} && printf '%s' {shlex.quote(content)} > {destination}"
        workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "sh", "-eu", "-c", script]))

    def task_terminal(path, *states):
        def reached(_last):
            return get(api + path)["state"] in states
        retry(reached, timeout_seconds=150)
        return get(api + path)

    def project_headers(token):
        return [("x-pika-project-instance", instance), ("x-pika-project-resume-token", token)]

    def restart_with_backend(backend):
        workspace.succeed("sed -i '/^PIKA_PROJECT_IMPLEMENTATION_BACKEND=/d' /run/pika-fixture-checks.env")
        workspace.succeed(f"echo PIKA_PROJECT_IMPLEMENTATION_BACKEND={backend} >> /run/pika-fixture-checks.env")
        workspace.succeed(f"systemctl restart {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        workspace.succeed(f"tr '\\000' '\\n' </proc/$(systemctl show -p MainPID --value {unit})/environ | grep -Fx PIKA_PROJECT_IMPLEMENTATION_BACKEND={backend}")
        assert get(api + "/internal/project-executor/identity")["instanceId"] == instance

    with subtest("Prepare an isolated project service using the packaged Pi backend"):
        workspace.start()
        workspace.wait_for_unit("multi-user.target")
        workspace.succeed(f"install -d -m 0700 -o pika-workspace {checkout}")
        workspace.succeed(f"printf '%s\\n' {shlex.quote(baseline_content)} > {checkout}/theme.css")
        workspace.succeed(f"printf '%s\\n' {shlex.quote(memory_marker)} > {checkout}/operator-context.txt")
        workspace.succeed(f"chown pika-workspace {checkout}/theme.css {checkout}/operator-context.txt")
        write_project_file(profile_path, role_policy)
        write_project_file(selected_skill_file, selected_skill)
        write_project_file(".pika-pi/skills/unselected/SKILL.md", unselected_skill)
        git("init", "-q")
        git("config", "user.name", "Workspace Pi Fixture")
        git("config", "user.email", "workspace-pi-fixture@example.test")
        git("add", "theme.css", "operator-context.txt", ".pika-pi")
        git("commit", "-qm", "Set up the fixture stylesheet")
        baseline = git("rev-parse", "HEAD")
        workspace.succeed("runuser -u pika-workspace -- test -r /var/lib/pika-fixture-host-canary")
        for name in ("pika-fixture-tool-allowed", "pika-fixture-tool-other"):
            executable = workspace.succeed("cat /etc/" + name).strip()
            assert workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", executable])).strip() == name
        checker = [{
            "id": "stylesheet",
            "argv": [workspace.succeed("cat /etc/pika-fixture-check-executable").strip(), "-Fx", change, "theme.css"],
            "runtimePaths": workspace.succeed("cat /etc/pika-fixture-check-runtime").splitlines(),
            "timeoutMs": 10000,
        }]
        checks_env = "PIKA_IMPLEMENTATION_CHECKS='" + json.dumps(checker) + "'"
        workspace.succeed("printf '%s\\n' " + shlex.quote(checks_env) + " > /run/pika-fixture-checks.env")
        workspace.succeed("ip address add ${webAddress}/32 dev lo")
        workspace.wait_for_unit("dnsmasq.service")
        workspace.succeed("systemctl start pika-fixture-project-pi.service")
        workspace.wait_until_succeeds(shlex.join(curl + [fixture + "/health"]))
        for host in ("allowed", "narrowed"):
            assert workspace.succeed(shlex.join(curl + [
                "--noproxy", "*", "--cacert", "/etc/pika-fixture-web-ca.pem", f"https://{host}.pika.test:18443/health",
            ])).strip() == "fixture HTTPS ready"
        workspace.succeed(f"systemctl start {unit}")
        workspace.wait_until_succeeds(shlex.join(curl + [api + "/internal/project-executor/identity"]))
        instance = get(api + "/internal/project-executor/identity")["instanceId"]
        admin_token = workspace.succeed("cat /run/pika-fixture-admin-token").strip()
        operator_token = workspace.succeed("cat /run/pika-fixture-operator-token").strip()
        wait_for_central()
        central(f"/v1/projects/{project}", "PUT", {"name": project}, admin=True)
        central("/v1/admin/model-rates", "PUT", {
            "provider": "fixture", "model": "fixture-project-pi", "version": "v1",
            "nanoUsdPerToken": {"input": 10, "output": 20, "cacheRead": 2, "cacheWrite": 4},
        }, admin=True)
        central(budget_path, "PUT", {"limitNanoUsd": 1000000}, admin=True)

    with subtest("Check the packaged model provider before the executor's first poll"):
        executor_path = f"/v1/projects/{project}/executor"
        assert central(executor_path) == {"state": "awaiting_connection", "lastPollAtMs": None}
        workspace.succeed("systemctl start pika-pi-project-model-check.service")
        checked = central(executor_path)
        assert checked["state"] == "awaiting_connection" and checked["lastPollAtMs"] is None, checked
        assert checked["modelCheck"]["outcome"] == "passed", checked
        assert checked["modelCheck"]["checkedAtMs"] > 0, checked
        audit = get(fixture + "/fixture/audit")
        assert audit["requestsReceived"] == {"provider": 1, "metering": 0} and not audit["steps"], audit

    with subtest("Persist and answer the project operator's question across a restart"):
        issue = "choose-screen-color"
        create_issue(issue, "Choose the screen color", outcome, "Use the chosen screen color.")
        submission: dict[str, object] = {
            "requestId": "stock-pi-screen", "project": project, "issueId": issue, "outcome": outcome,
            "constraints": ["Keep the stylesheet filename."], "criteria": ["Use one CSS rule in the selected color."],
        }
        if task_skills:
            submission["skills"] = task_skills
        if task_sandbox:
            submission["sandbox"] = task_sandbox
        accepted = central("/v1/tasks", "POST", submission, trace=traceparent)
        central_path = "/v1/tasks/" + accepted["id"]
        assert accepted["state"] == "queued" and accepted["traceId"] == trace_id, accepted
        assert accepted["taskRequest"].get("skills") == task_skills, accepted
        assert accepted["taskRequest"].get("sandbox") == task_sandbox, accepted
        assert central("/v1/tasks", "POST", submission)["id"] == accepted["id"]
        assert get(api + "/v1/tasks")["tasks"] == []
        time.sleep(0.3)
        workspace.succeed(f"systemctl start {executor_unit}")

        retry(lambda _last: get(fixture + "/fixture/audit")["firstModelWaiting"], timeout_seconds=120)
        reserved = central(budget_path + "?run=" + accepted["id"])
        assert int(reserved["budget"]["reservedNanoUsd"]) > 0, reserved
        assert reserved["usage"]["reportedRequests"] == 0, reserved
        request(fixture, "/fixture/release-model", "POST")

        def central_waiting(_last):
            task = central(central_path)
            assert task["state"] not in ("failed", "cancelled", "succeeded"), task
            return task["state"] == "waiting" and bool(task.get("question"))

        retry(central_waiting, timeout_seconds=180)
        task_path = local_task_path(outcome)
        request_id = task_path.removeprefix("/v1/tasks/task-")
        waiting = task_terminal(task_path, "waiting", "succeeded", "failed", "cancelled")
        assert waiting["state"] == "waiting", waiting
        assert waiting["taskRequest"].get("skills") == task_skills, waiting
        assert waiting["taskRequest"].get("sandbox") == task_sandbox, waiting
        assert central(central_path)["issueId"] == issue and memory_marker not in json.dumps(waiting), waiting
        assert waiting["question"]["question"] == ask_decision["question"], waiting
        assert [turn["decision"] for turn in waiting["operatorTurns"]] == [ask_decision], waiting
        waiting_cursor = get(api + task_path + "/events")["events"][-1]["cursor"]
        assert git("rev-parse", "HEAD") == baseline and git("status", "--porcelain") == ""
        workspace.succeed(f"systemctl stop {executor_unit}")
        restart_with_backend("codex")
        workspace.succeed(f"systemctl restart {central_unit}")
        wait_for_central()
        resumed = get(api + task_path)
        assert resumed["question"] == waiting["question"]
        assert resumed["taskRequest"].get("sandbox") == task_sandbox, resumed
        assert resumed["operatorTurns"] == waiting["operatorTurns"]
        [saved_session] = resumed["implementationSessions"]
        assert saved_session["profile"] == "operator" and {"role": "tool", "text": "read: completed"} in saved_session["messages"]
        assert central(central_path)["question"] == waiting["question"]
        decision = {"questionId": waiting["question"]["id"], "answer": answer}
        central(central_path + "/answer", "POST", decision)
        central(central_path + "/answer", "POST", decision)
        workspace.succeed(f"systemctl start {executor_unit}")

    with subtest("Enforce network policy and the narrowed toolchain in the real Pi implementation"):
        attempt = f"/var/lib/pika-pi-project/task-{request_id}-implementation/implementation"
        ready = attempt + "/.fixture-attempt-ready"
        release = attempt + "/.fixture-attempt-release"

        def bash_running(_last):
            progress = get(api + task_path)
            assert progress["state"] not in ("succeeded", "failed", "cancelled"), progress
            return workspace.execute("test -f " + shlex.quote(ready))[0] == 0

        retry(bash_running, timeout_seconds=210)
        running = get(api + task_path)
        assert [turn["decision"] for turn in running["operatorTurns"]] == [ask_decision, delegate_decision], running

        def live_implementation_session(_last):
            for active in central(central_path)["activeSessions"]:
                if active["role"] != "implementation":
                    continue
                session = central(central_path + "/sessions/" + active["sessionId"])["attempt"]
                if len(session.get("toolSpans", [])) >= 4:
                    return session
            return False

        retry(live_implementation_session, timeout_seconds=90)
        live_session = live_implementation_session(None)
        assert live_session["state"] == "running", live_session
        assert [(span["name"], span["state"]) for span in live_session["toolSpans"]] == [
            ("read", "succeeded"), ("edit", "succeeded"), ("webfetch", "succeeded"), ("webfetch", "failed"),
        ], live_session
        assert all(set(span) == {"name", "state", "startedAtMs", "finishedAtMs"} and
                   live_session["startedAtMs"] <= span["startedAtMs"] <= span["finishedAtMs"]
                   for span in live_session["toolSpans"]), live_session
        control = workspace.succeed(f"systemctl show -p ControlGroup --value {unit}").strip()
        cgroup_root = "/sys/fs/cgroup" + control
        [attempt_group] = workspace.succeed(shlex.join([
            "find", cgroup_root, "-mindepth", "1", "-type", "d", "-name", "pika-tool-*",
        ])).splitlines()
        assert attempt_group.startswith(cgroup_root + "/"), attempt_group
        quota, period = map(int, workspace.succeed("cat " + shlex.quote(attempt_group + "/cpu.max")).split())
        assert quota > 0 and quota * 100 == period * (task_limits["cpuPercent"] if task_sandbox else 50), (quota, period)
        assert int(workspace.succeed("cat " + shlex.quote(attempt_group + "/memory.max")).strip()) == (
            task_limits["memoryBytes"] if task_sandbox else 402653184)
        assert workspace.succeed("cat " + shlex.quote(attempt_group + "/memory.swap.max")).strip() == "0"
        assert int(workspace.succeed("cat " + shlex.quote(attempt_group + "/pids.max")).strip()) == (
            task_limits["maxProcesses"] if task_sandbox else 32)
        processes = workspace.succeed("cat " + shlex.quote(attempt_group + "/cgroup.procs")).split()
        scoped = {}
        for pid in processes:
            status, command = workspace.execute(f"tr '\\000' '\\n' </proc/{pid}/cmdline")
            if status != 0:
                continue
            arguments = command.splitlines()
            if any(argument.endswith("/project-entry.mjs") for argument in arguments):
                scoped["pi"] = workspace.succeed(f"cat /proc/{pid}/cgroup").strip()
            elif arguments and arguments[0].rsplit("/", 1)[-1] == "bash":
                scoped["bash"] = workspace.succeed(f"cat /proc/{pid}/cgroup").strip()
        assert scoped == {"pi": "0::" + attempt_group.removeprefix("/sys/fs/cgroup"),
                          "bash": "0::" + attempt_group.removeprefix("/sys/fs/cgroup")}, scoped
        time.sleep(0.3)
        workspace.succeed("touch " + shlex.quote(release))

    if parallel_review:
        with subtest("Run both named reviewers against independent copies of the same immutable candidate"):
            review_root = f"/var/lib/pika-pi-project/task-{request_id}-implementation/review-swarm"
            slots = [slot["id"] for slot in review_slots]
            scratch_paths = [f"{review_root}/{slot}.pi-scratch" for slot in slots]
            ready_paths = [path + "/.fixture-review-ready" for path in scratch_paths]

            def both_reviewers_running(_last):
                progress = get(api + task_path)
                assert progress["state"] == "running", progress
                return workspace.execute(" && ".join("test -f " + shlex.quote(path) for path in ready_paths))[0] == 0

            retry(both_reviewers_running, timeout_seconds=210)
            candidate = get(api + task_path)
            assert candidate["implementationReviewPlan"] == review_plan and candidate["implementationReviews"] == [], candidate
            assert central(central_path)["state"] == "running"
            assert git("rev-parse", "HEAD") == baseline
            separate_files = set()
            for slot in slots:
                copy = f"{review_root}/{slot}"
                assert git("rev-parse", "HEAD", directory=copy) == baseline
                delta = shlex.join([
                    "runuser", "-u", "pika-workspace", "--", "git", "-C", copy,
                    "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", baseline, "--",
                ])
                digest = workspace.succeed(delta + " | sha256sum").split()[0]
                assert digest == candidate["patchSha256"], (slot, digest, candidate["patchSha256"])
                separate_files.add(workspace.succeed(shlex.join(["stat", "-c", "%d:%i", copy + "/theme.css"])).strip())
                workspace.fail("test -e " + shlex.quote(copy + "/.fixture-review-write"))
            assert len(separate_files) == 2, separate_files
            time.sleep(0.3)
            release_paths = [path + "/.fixture-review-release" for path in scratch_paths]
            workspace.succeed(shlex.join(["touch", *(release_paths[:1] if restart_during_review else release_paths)]))

    if restart_during_review:
        with subtest("Recover the saved approval and retry only the interrupted reviewer after a crash"):
            def approval_visible(_last):
                local, remote = get(api + task_path), central(central_path)
                for task in (local, remote):
                    assert task["state"] == "running", task
                reviews = local["implementationReviews"]
                return len(reviews) == 1 and reviews == remote["implementationReviews"]

            retry(approval_visible, timeout_seconds=90)
            partial = get(api + task_path)
            [saved_review] = partial["implementationReviews"]
            assert saved_review["slot"] == slots[0] and saved_review["approved"], partial
            assert saved_review["patchSha256"] == candidate["patchSha256"], partial
            [saved_session] = [session for session in partial["implementationSessions"]
                               if session["sessionId"] == saved_review["sessionId"]]
            [old_coverage] = attempts_for_slot(central(central_path + "/events"), slots[1])
            assert old_coverage["state"] == "running" and old_coverage["retryOf"] is None, old_coverage
            workspace.succeed("test -f " + shlex.quote(ready_paths[1]))
            assert git("rev-parse", "HEAD") == baseline and git("status", "--porcelain") == ""

            pid = int(workspace.succeed(f"systemctl show --value -p MainPID {unit}"))
            assert pid > 0
            workspace.succeed(f"systemctl kill --kill-whom=main --signal=SIGKILL {unit}")
            workspace.wait_until_succeeds(
                f"pid=$(systemctl show --value -p MainPID {unit}); test \"$pid\" -gt 0 && test \"$pid\" -ne {pid} && "
                + shlex.join(curl + [api + "/internal/project-executor/identity"])
            )
            assert get(api + "/internal/project-executor/identity")["instanceId"] == instance

            def retry_visible(_last):
                local = get(api + task_path)
                assert local["state"] == "running", local
                assert local["implementationReviews"] == [saved_review], local
                assert local["patchSha256"] == candidate["patchSha256"], local
                records = attempts_for_slot(central(central_path + "/events"), slots[1])
                return len(records) == 3 and workspace.execute("test -f " + shlex.quote(ready_paths[1]))[0] == 0

            retry(retry_visible, timeout_seconds=210)
            local_records = attempts_for_slot(get(api + task_path + "/events"), slots[1])
            assert local_records == attempts_for_slot(central(central_path + "/events"), slots[1]), local_records
            initial, interrupted, retried = local_records
            assert initial == old_coverage, local_records
            assert interrupted["sessionId"] == initial["sessionId"] and interrupted["state"] == "interrupted", local_records
            assert retried["state"] == "running" and retried["retryOf"] == interrupted["sessionId"], retried
            assert retried["sessionId"] != interrupted["sessionId"], retried
            assert retried["startedAtMs"] >= interrupted["finishedAtMs"], local_records
            behavior_records = attempts_for_slot(get(api + task_path + "/events"), slots[0])
            assert [(row["sessionId"], row["state"]) for row in behavior_records] == [
                (saved_review["sessionId"], "running"), (saved_review["sessionId"], "succeeded"),
            ], behavior_records
            review_recovery = {"approved": saved_review["sessionId"], "interrupted": interrupted["sessionId"],
                               "retry": retried["sessionId"]}
            workspace.succeed(shlex.join(["touch", release_paths[1]]))

    with subtest("Apply the reviewed and verified Pi patch as one trusted service commit"):
        result = task_terminal(task_path, "succeeded", "failed", "cancelled")
        assert result["state"] == "succeeded", result
        assert result["revision"] == baseline and len(result["answers"]) == 1, result
        assert result["implementationBackend"] == "pi", result
        assert [turn["decision"] for turn in result["operatorTurns"]] == [ask_decision, delegate_decision], result
        assert result["commitSha"] == git("rev-parse", "HEAD"), result
        assert git("rev-parse", "HEAD^") == baseline and git("status", "--porcelain") == ""
        assert git("show", "HEAD:theme.css") == change
        trailers = git("log", "-1", "--format=%(trailers:key=Assisted-by,valueonly)")
        assert trailers == "Pi:fixture-project-pi", trailers
        assert {review["focus"] for review in result["implementationReviews"]} == {"correctness", "tests"}, result
        assert sorted(session["profile"] for session in result["implementationSessions"]) == [
            "correctness", "implementation", "operator", "operator", "tests"
        ], result
        assert all(review["approved"] and review["patchSha256"] == result["patchSha256"]
                   for review in result["implementationReviews"]), result
        assert result["implementationReviewPlan"] == review_plan, result
        if parallel_review:
            reviews = result["implementationReviews"]
            assert [(review["slot"], review["focus"], review["workflow"]) for review in reviews] == [
                (slot["id"], slot["role"], review_workflow) for slot in review_slots
            ], reviews
            sessions = {(session["slot"], session["sessionId"]) for session in result["implementationSessions"]
                        if session.get("workflow") == review_workflow}
            assert sessions == {(review["slot"], review["sessionId"]) for review in reviews}, sessions
            assert len({session_id for _, session_id in sessions}) == 2, sessions
            if review_recovery:
                assert reviews[0] == saved_review and saved_session in result["implementationSessions"], result
                assert reviews[1]["sessionId"] == review_recovery["retry"], reviews
                assert result["resultTree"] == candidate["resultTree"] and result["patchSha256"] == candidate["patchSha256"], result
        tool_spans = collections.Counter(span["name"] for attempt in result["implementationSpans"]
                                         for span in attempt["toolSpans"] if span["state"] == "succeeded")
        assert tool_spans == {"read": 5, "edit": 1, "command": 3, "webfetch": 1}, result["implementationSpans"]
        assert "pika-fixture-host-canary" not in json.dumps(result)
        assert memory_marker not in json.dumps(result) and skill_marker not in json.dumps(result)
        workspace.fail("test -e " + shlex.quote(attempt_group))
        [check] = result["implementationVerification"]["checks"]
        assert check["status"] == "passed" and check["id"] == "stylesheet", check
        artifact = get(api + task_path + "/verification-artifacts/" + check["artifact"]["sha256"])
        assert artifact["check"]["resultTree"] == result["resultTree"], artifact
        assert artifact["execution"]["stdout"]["data"] == change + "\n", artifact
        events = get(api + task_path + f"/events?after={waiting_cursor}")["events"]
        assert sum(event["phase"] == "queued" for event in events) == 1, events
        assert events[-1]["state"] == "succeeded", events

        def central_finished(_last):
            task = central(central_path)
            assert task["state"] not in ("failed", "cancelled"), task
            return task["state"] == "succeeded"

        retry(central_finished, timeout_seconds=90)
        completed = central(central_path)
        assert completed["traceId"] == trace_id and completed["commitSha"] == result["commitSha"], completed
        assert completed["patchSha256"] == result["patchSha256"] and completed["issueId"] == issue, completed
        assert completed["resultSummary"] == {
            "patchSha256": result["patchSha256"], "markdown": "Updated the selected color.",
        }, completed
        assert completed["activeSessions"] == [], completed
        finished_session = central(central_path + "/sessions/" + live_session["sessionId"])["attempt"]
        assert finished_session["state"] == "succeeded", finished_session
        assert finished_session["toolSpans"][:4] == live_session["toolSpans"], finished_session
        assert [(span["name"], span["state"]) for span in finished_session["toolSpans"][4:]] == [
            ("command", "succeeded"),
        ], finished_session
        assert completed.get("implementationReviewPlan") == review_plan, completed
        assert completed["implementationReviews"] == result["implementationReviews"], completed
        if review_recovery:
            finished_attempts = attempts_for_slot(central(central_path + "/events"), slots[1])
            assert finished_attempts == local_records + [{
                **retried, "state": "succeeded", "finishedAtMs": finished_attempts[-1]["finishedAtMs"],
            }], finished_attempts
            assert finished_attempts[-1]["finishedAtMs"] >= retried["startedAtMs"], finished_attempts
        artifact_path = "/verification-artifacts/" + check["artifact"]["sha256"]
        assert central(central_path + artifact_path) == artifact

    with subtest("Restore the same private Pi history for a different issue on the project"):
        restart_with_backend("pi")
        assert get(api + task_path)["operatorTurns"] == result["operatorTurns"]
        next_outcome = "Decide whether the stylesheet also needs a print rule."
        next_issue = "choose-print-rule"
        create_issue(next_issue, "Choose a print rule", next_outcome, "Preserve the accepted screen rule.")
        next_request: dict[str, object] = {
            "requestId": "stock-pi-print", "project": project, "issueId": next_issue,
            "outcome": next_outcome, "constraints": ["Keep the accepted screen color intact."],
            "criteria": ["Confirm the intended print color before changing the stylesheet."],
        }
        if task_skills:
            next_request["skills"] = task_skills
        if task_sandbox:
            next_request["sandbox"] = task_sandbox
        next_accepted = central("/v1/tasks", "POST", next_request)
        next_central_path = "/v1/tasks/" + next_accepted["id"]
        assert next_accepted["traceId"] != trace_id, next_accepted

        def next_waits(_last):
            task = central(next_central_path)
            assert task["state"] not in ("failed", "cancelled", "succeeded"), task
            return task["state"] == "waiting" and bool(task.get("question"))

        retry(next_waits, timeout_seconds=180)
        next_task_path = local_task_path(next_outcome)
        next_waiting = task_terminal(next_task_path, "waiting", "succeeded", "failed", "cancelled")
        assert next_waiting["state"] == "waiting", next_waiting
        assert central(next_central_path)["issueId"] == next_issue, next_waiting
        assert next_waiting["revision"] == result["commitSha"], next_waiting
        assert next_waiting["operatorSessionId"] == result["operatorSessionId"], next_waiting
        assert next_waiting["question"]["question"] == "Which color should the fixture print rule use?", next_waiting
        assert git("rev-parse", "HEAD") == result["commitSha"] and git("status", "--porcelain") == ""
        operator_session = get(api + operator_session_path)
        original_decisions = [turn["decision"] for turn in operator_session["turns"] if turn["taskId"] == result["id"]]
        assert original_decisions == [ask_decision, delegate_decision], operator_session
        for path in [next_task_path, next_task_path + "/events", operator_session_path]:
            assert memory_marker not in json.dumps(get(api + path)), path

        audit = get(fixture + "/fixture/audit")
        phases = collections.defaultdict(list)
        for row in audit["steps"]:
            phases[row["phase"]].append(row)
        assert {phase: [row["step"] for row in rows] for phase, rows in phases.items()} == {
            "operator-ask": ["read", "read", "read", "complete_project_turn", "end"],
            "operator-resume": ["read", "complete_project_turn", "end"],
            "implementation": ["read", "edit", "webfetch", "webfetch", "bash", "complete_project_turn", "end"],
            "review-correctness": ["bash", "complete_project_turn", "end"],
            "review-tests": ["bash"] * (2 if review_recovery else 1) + ["complete_project_turn", "end"],
            "operator-next-issue": ["read", "complete_project_turn", "end"],
        }, audit
        assert audit["webRequests"] == [["allowed.pika.test:18443", "/tool"], ["allowed.pika.test:18443", "/bash"]], audit
        original_read_id = phases["operator-ask"][0]["callId"]
        for phase in ("operator-resume", "operator-next-issue"):
            assert {row["restoredReadId"] for row in phases[phase]} == {original_read_id}, audit
        assert audit["requestsReceived"] == {"provider": len(audit["steps"]) + 1, "metering": 0}, audit

    with subtest("Verify PostgreSQL model settlement and the complete stock Pi OTLP trace"):
        next_calls = len(phases["operator-next-issue"])
        calls = len(audit["steps"]) - next_calls

        def usage_for(task, count):
            expected = {
                "estimatedCostNanoUsd": str(350 * count), "unknownRequests": 0, "reportedRequests": count,
                "tokens": {"input": str(20 * count), "output": str(7 * count), "cacheRead": str(5 * count), "cacheWrite": "0"},
            }
            def settled(_last):
                ledger = central(budget_path + "?run=" + task)
                return ledger["budget"]["reservedNanoUsd"] == "0" and ledger["usage"]["reportedRequests"] == count
            retry(settled, timeout_seconds=60)
            assert central(budget_path + "?run=" + task)["usage"] == expected

        usage_for(accepted["id"], calls)
        usage_for(next_accepted["id"], next_calls)

        def trace_exported(_last):
            payloads = get(fixture + "/fixture/telemetry")["traces"]
            names = collections.Counter(
                span["name"] for payload in payloads for resource in payload["resourceSpans"]
                for scope in resource["scopeSpans"] for span in scope["spans"] if span["traceId"] == trace_id
            )
            return names["pika.implementation"] and names["pika.agent"] >= (6 if review_recovery else 5) and names["gen_ai.chat"] >= calls

        retry(trace_exported, timeout_seconds=60)
        denied_values = (
            memory_marker, skill_marker, outcome, answer, baseline_content, change,
            delegate_decision["evidence"], "pika-fixture-host-canary", "pika-stock-webfetch-origin-confirmed",
            "fixture-project-pi-token", admin_token, operator_token,
        )
        assert_live_trace(get(fixture + "/fixture/telemetry")["traces"], trace_id, parent_span_id,
                          accepted["id"], calls, denied_values, parallel_review, review_recovery)

    def verify_invalid_profile(digit, label, sandbox=None):
        invalid_request_id = "central-" + digit * 32
        invalid_path = "/v1/tasks/task-" + invalid_request_id
        revision = git("rev-parse", "HEAD")
        submission: dict[str, object] = {
            "requestId": invalid_request_id, "project": project, "outcome": label,
        }
        if task_skills:
            submission["skills"] = task_skills
        if sandbox:
            submission["sandbox"] = sandbox
        response = request(api, "/v1/tasks", "POST", submission, project_headers("c" * 64))
        assert response["revision"] == revision, response
        failed = task_terminal(invalid_path, "waiting", "succeeded", "failed", "cancelled")
        assert failed["state"] == "failed" and failed.get("error"), failed
        assert not failed.get("implementationSessions"), failed
        assert git("rev-parse", "HEAD") == revision and git("status", "--porcelain") == ""
        assert get(fixture + "/fixture/audit") == audit

    if task_sandbox:
        with subtest("Reject a task that exceeds the pinned sandbox ceiling before calling the model"):
            verify_invalid_profile("8", "Exercise a task CPU limit above the pinned ceiling.",
                                   {"implementation": {"resources": {"cpuPercent": 60}}})
            rejection = "Pi role resource limit exceeds its allowed range"
            workspace.succeed(
                "journalctl --unit=pika-pi-project-service.service --no-pager -o cat | grep -F " + shlex.quote(rejection))

    with subtest("Reject a committed policy that widens operator tools before calling the model"):
        git("switch", "-c", "widen-tools", result["commitSha"])
        write_project_file(profile_path, role_policy.replace('tools = ["read"]', 'tools = ["read", "write"]'))
        git("add", profile_path)
        git("commit", "-qm", "Fixture tries to widen operator tools")
        verify_invalid_profile("4", "Exercise unauthorized operator write access.")

    with subtest("Reject a committed policy that widens the trusted resource ceiling before calling the model"):
        git("switch", "-c", "widen-resources", result["commitSha"])
        write_project_file(profile_path, role_policy.replace("cpuPercent = 50", "cpuPercent = 76"))
        git("add", profile_path)
        git("commit", "-qm", "Fixture exceeds the trusted CPU limit")
        verify_invalid_profile("5", "Exercise a CPU limit above the trusted ceiling.")

    with subtest("Reject a committed policy that widens the trusted web origins before calling the model"):
        git("switch", "-c", "widen-web-origins", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'webOrigins = ["https://allowed.pika.test:18443"]',
            'webOrigins = ["https://allowed.pika.test:18443", "https://outside.pika.test:18443"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture adds an origin outside the trusted ceiling")
        verify_invalid_profile("7", "Exercise a web origin outside the trusted ceiling.")

    with subtest("Reject a committed policy that adds a toolchain outside the trusted role grant"):
        git("switch", "-c", "widen-toolchains", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'toolchains = ["fixture-allowed"]', 'toolchains = ["fixture-allowed", "fixture-ungranted"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture adds a toolchain outside the trusted ceiling")
        verify_invalid_profile("2", "Exercise a toolchain outside the trusted ceiling.")

    with subtest("Reject a committed toolchain policy without an effective Bash tool"):
        git("switch", "-c", "toolchains-without-bash", result["commitSha"])
        write_project_file(profile_path, role_policy.replace(
            'tools = ["read", "edit", "bash", "webfetch"]', 'tools = ["read", "edit", "webfetch"]',
        ))
        git("add", profile_path)
        git("commit", "-qm", "Fixture selects a toolchain without Bash")
        verify_invalid_profile("3", "Exercise an active toolchain with Bash removed.")

    with subtest("Reject a tracked symlink as a selected skill before calling the model"):
        git("switch", "-c", "symlink-skill", result["commitSha"])
        write_project_file(".pika-pi/skills/alternate/SKILL.md", selected_skill)
        workspace.succeed(shlex.join(["runuser", "-u", "pika-workspace", "--", "ln", "-sfn",
                                      "../alternate/SKILL.md", checkout + "/" + selected_skill_file]))
        git("add", selected_skill_file, ".pika-pi/skills/alternate/SKILL.md")
        git("commit", "-qm", "Fixture replaces the selected skill with a symlink")
        assert git("ls-tree", "HEAD", selected_skill_file).startswith("120000 blob ")
        verify_invalid_profile("6", "Exercise a selected skill tracked as a symlink.")
        rejection = "run task-central-" + "6" * 32 + ": Pinned Pi profile inputs must be regular tracked files"
        workspace.succeed("journalctl --unit=pika-pi-project-service.service --no-pager -o cat | grep -F " + shlex.quote(rejection))
  '';
}
