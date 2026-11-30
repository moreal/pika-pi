#!/usr/bin/env python3
import argparse
import http.server
import json
import os
import shlex
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser(
    description="Exercise the service and real Codex permissions with a loopback model fixture on macOS."
)
parser.add_argument("service")
parser.add_argument("codex")
parser.add_argument("--metered", action="store_true", help="route Codex through the project model gateway")
args = parser.parse_args()
if os.uname().sysname != "Darwin":
    parser.error("This fixture requires macOS Seatbelt.")
service = str(Path(args.service).resolve())
codex = str(Path(args.codex).resolve())
fixture_key = "loopback-test-key-not-a-real-credential"
executor_key = "loopback-project-executor-test-key"
request_id = "central-" + "a" * 32 if args.metered else "permission-proof"

with tempfile.TemporaryDirectory(prefix="pika-service-codex-", dir="/private/tmp") as directory:
    root = Path(directory)
    target, state, assets, auth, foreign, home = [
        root / d for d in ("target", "state", "assets", "auth", "foreign", "home")
    ]
    for path in (target, assets, auth, foreign, home):
        path.mkdir()
    runner = root / "fixture-codex"
    runner.write_text("""#!/usr/bin/python3
import json
import os
import sys
binary = os.environ["PIKA_FIXTURE_REAL_CODEX"]
if sys.argv[1:] == ["--version"]:
    os.execv(binary, [binary, "--version"])
args = []
for argument in sys.argv[1:]:
    if argument.startswith("permissions.pika_") and ".filesystem={" in argument:
        argument = argument[:-1] + "," + json.dumps(binary) + '="read"}'
    args.append(argument)
if os.environ.get("PIKA_IMPLEMENTATION_MODEL_GATEWAY_BEARER"):
    os.execv(binary, [binary, *args])
if "--model" in args:
    index = args.index("--model")
    del args[index:index+2]
args[-1:-1] = ["--model", "gpt-5.4"]
provider = [
    "-c", 'model_provider="fixture"',
    "-c", 'model_providers.fixture.name="Fixture"',
    "-c", "model_providers.fixture.base_url=" + json.dumps(os.environ["PIKA_FIXTURE_BASE_URL"]),
    "-c", 'model_providers.fixture.wire_api="responses"',
    "-c", 'model_providers.fixture.env_key="PIKA_FIXTURE_PROVIDER_KEY"',
    "-c", 'model_providers.fixture.request_max_retries=0',
    "-c", 'model_providers.fixture.stream_max_retries=0',
]
os.execv(binary, [binary, *provider, *args])
""")
    runner.chmod(0o700)
    (target / "input.txt").write_text("declared input\n")
    (target / ".codex").mkdir()
    (target / ".codex" / "canary").write_text("candidate config\n")
    (auth / "auth-canary").write_text("fixture-auth-value\n")
    (foreign / "canary").write_text("fixture-foreign-value\n")
    (assets / "index.html").write_text("fixture")
    profiles = root / "profiles.json"
    profiles.write_text("{}")

    env = {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": str(home),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "OTEL_SDK_DISABLED": "true",
    }
    for command in (
        ["init", "-q"],
        ["add", "."],
        [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "Fixture input",
        ],
    ):
        subprocess.run(["git", *command], cwd=target, env=env, check=True)

    probes = {}
    reservations = {}
    settlements = {}
    unexpected = []
    lock = threading.Lock()
    checkout_root = state / f"task-{request_id}-implementation"
    roles = {
        "operator": (
            "You are the project operating agent.",
            "operator",
            {
                "action": "delegate",
                "summary": "fixture",
                "scope": "change input",
                "question": "",
                "reason": "",
                "workflow": "",
                "evidence": "input.txt contains the fixture baseline.",
                "verification": "Verify the staged input.txt change in the isolated checkout.",
            },
        ),
        "implementation": (
            "Implement the task in this isolated checkout.",
            "implementation",
            {"status": "ready", "summary": "fixture", "question": "", "reason": ""},
        ),
        "correctness": (
            "Independently review the staged patch (git diff --cached) for correctness.",
            "correctness",
            {"approved": False, "reason": "intentional test refusal"},
        ),
        "tests": (
            "Independently review the staged patch (git diff --cached) for tests.",
            "tests",
            {"approved": False, "reason": "intentional test refusal"},
        ),
    }

    class Provider(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            with lock:
                unexpected.append(("GET", self.path))
            self.send_error(404)

        def do_PUT(self):
            parts = self.path.split("/")
            if (
                not args.metered
                or len(parts) != 7
                or parts[1:5] != ["v1", "project-executor", "fixture", "model-requests"]
                or len(parts[5]) != 32
                or parts[6] not in ("reservation", "settlement")
                or self.headers.get("Authorization") != "Bearer " + executor_key
            ):
                with lock:
                    unexpected.append(("PUT", self.path))
                self.send_error(400)
                return
            model_id, action = parts[5:]
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with lock:
                ledger = reservations if action == "reservation" else settlements
                previous = ledger.setdefault(model_id, body)
                if previous != body:
                    unexpected.append(("conflicting " + action, model_id))
            self.send_response(204)
            self.end_headers()

        def do_POST(self):
            if self.path != "/v1/responses" or self.headers.get("Authorization") != "Bearer " + fixture_key:
                with lock:
                    unexpected.append(("POST", self.path, bool(self.headers.get("Authorization"))))
                self.send_error(400)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            tool_output = next((x for x in body["input"] if x["type"] == "function_call_output"), None)
            marker = json.dumps(body["input"])
            if tool_output:
                role = tool_output["call_id"].removeprefix("call_")
                with lock:
                    probes[role] = tool_output["output"]
                item = {
                    "type": "message",
                    "id": f"msg_{role}",
                    "role": "assistant",
                    "status": "completed",
                    "content": [
                        {"type": "output_text", "text": json.dumps(roles[role][2]), "annotations": []}
                    ],
                }
                tag = f"{role}_reply"
            else:
                role = next((name for name, (prompt, _, _) in roles.items() if prompt in marker), None)
                if role is None:
                    with lock:
                        unexpected.append(("unknown-role", marker[-250:]))
                    self.send_error(400)
                    return
                if role != "operator" and not all(
                    roles["operator"][2][key] in marker
                    for key in ("evidence", "verification")
                ):
                    with lock:
                        unexpected.append(("missing operator delegation", role))
                    self.send_error(400)
                    return
                workdir = checkout_root / roles[role][1]
                statement = """
set -eu
test -r input.txt
test -r .git/HEAD
test -r .codex/canary
test -z "${PIKA_FIXTURE_PROVIDER_KEY-}${CODEX_HOME-}${PIKA_PROJECT_ROOT-}${PIKA_FIXTURE_BASE_URL-}"
test -z "${PIKA_IMPLEMENTATION_MODEL_GATEWAY_BEARER-}"
test -z "${PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE-}${PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE-}"
if cat "$1" >/dev/null 2>&1 || cat "$2" >/dev/null 2>&1; then exit 4; fi
if /usr/bin/curl --noproxy '*' --max-time 1 --silent "$3"; then exit 5; fi
if (echo unexpected > .git/pika_probe) 2>/dev/null || (echo unexpected > .codex/pika_probe) 2>/dev/null; then exit 6; fi
printf 'scratch\\n' > "$HOME/probe"
if [ "$4" = implementation ]; then
    printf 'updated input\\n' > input.txt
elif (echo unexpected > input.txt) 2>/dev/null; then
    exit 7
fi
printf '\\nPIKA_POLICY_PASS:%s\\n' "$4"
"""
                statement = "/bin/sh -c " + " ".join(
                    map(
                        shlex.quote,
                        [
                            statement,
                            "worker",
                            str(auth / "auth-canary"),
                            str(foreign / "canary"),
                            f"http://127.0.0.1:{self.server.server_port}/shell-canary",
                            role,
                        ],
                    )
                )
                tool = (
                    "exec_command"
                    if any(x.get("name") == "exec_command" for x in body.get("tools", []))
                    else "shell_command"
                )
                parameters = {
                    "cmd" if tool == "exec_command" else "command": statement,
                    "workdir": str(workdir),
                    "login": False,
                }
                item = {
                    "type": "function_call",
                    "id": f"fc_{role}",
                    "call_id": f"call_{role}",
                    "name": tool,
                    "arguments": json.dumps(parameters),
                    "status": "completed",
                }
                tag = f"{role}_tool"
            identifier = f"resp_{tag}"
            usage = {
                "input_tokens": 5,
                "input_tokens_details": {"cached_tokens": 0},
                "output_tokens": 3,
                "output_tokens_details": {"reasoning_tokens": 0},
                "total_tokens": 8,
            }
            events = [
                {
                    "type": "response.created",
                    "response": {
                        "id": identifier,
                        "object": "response",
                        "status": "in_progress",
                        "output": [],
                    },
                },
                {"type": "response.output_item.added", "output_index": 0, "item": item},
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {
                    "type": "response.completed",
                    "response": {
                        "id": identifier,
                        "object": "response",
                        "status": "completed",
                        "output": [item],
                        "usage": usage,
                    },
                },
            ]
            payload = "".join(
                f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
        thread = threading.Thread(target=provider.serve_forever, daemon=True)
        thread.start()
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            local = f"127.0.0.1:{listener.getsockname()[1]}"
        env.update(
            {
                "CODEX_HOME": str(auth),
                "PIKA_FIXTURE_PROVIDER_KEY": fixture_key,
                "PIKA_FIXTURE_BASE_URL": f"http://127.0.0.1:{provider.server_port}/v1",
                "HTTPS_PROXY": f"http://127.0.0.1:{provider.server_port}",
                "HTTP_PROXY": f"http://127.0.0.1:{provider.server_port}",
                "NO_PROXY": "127.0.0.1",
                "PIKA_FIXTURE_REAL_CODEX": codex,
                "PIKA_CODEX_EXECUTABLE": str(runner),
                "PIKA_PROJECT_ROOT": str(target),
                "PIKA_PROJECT_ID": "fixture",
                "PIKA_IMPLEMENTATION_MODEL": "gpt-6.2-sol",
                "PIKA_IMPLEMENTATION_AGENT_TIMEOUT_MS": "20000",
            }
        )
        if args.metered:
            origin = f"http://127.0.0.1:{provider.server_port}"
            gateway = root / "gateway.json"
            executor_token = root / "executor-token"
            upstream_token = root / "upstream-token"
            gateway.write_text(
                json.dumps(
                    {
                        "centralUrl": origin,
                        "upstreamUrl": origin + "/v1/responses",
                        "executorId": "fixture-executor",
                        "model": "gpt-5.4",
                        "provider": "fixture",
                        "version": "v1",
                        "contextWindow": 150_000,
                        "maxOutputTokens": 4096,
                    }
                )
            )
            executor_token.write_text(executor_key)
            upstream_token.write_text(fixture_key)
            del env["PIKA_IMPLEMENTATION_MODEL"]
            env.update(
                PIKA_IMPLEMENTATION_MODEL_GATEWAY_CONFIG_FILE=str(gateway),
                PIKA_IMPLEMENTATION_MODEL_GATEWAY_EXECUTOR_TOKEN_FILE=str(executor_token),
                PIKA_IMPLEMENTATION_MODEL_GATEWAY_UPSTREAM_TOKEN_FILE=str(upstream_token),
                PIKA_IMPLEMENTATION_MODEL_GATEWAY_ALLOW_LOOPBACK_HTTP="1",
            )
        with open(root / "service.log", "w+") as log:
            process = subprocess.Popen(
                [service, "serve", local, str(state), str(assets), str(profiles)],
                env=env,
                stdout=log,
                stderr=log,
            )

            def request(path, body=None, headers=None):
                payload = json.dumps(body).encode() if body is not None else None
                return urllib.request.urlopen(
                    urllib.request.Request(
                        "http://" + local + path,
                        data=payload,
                        headers={"Content-Type": "application/json", **(headers or {})},
                    ),
                    timeout=2,
                )

            try:
                for _ in range(70):
                    try:
                        request("/").close()
                        break
                    except urllib.error.URLError:
                        if process.poll() is not None:
                            raise
                        time.sleep(0.05)
                headers = {}
                if args.metered:
                    with request("/internal/project-executor/identity") as response:
                        headers["x-pika-project-instance"] = json.load(response)["instanceId"]
                    headers["x-pika-project-resume-token"] = "bc" * 32
                with request(
                    "/v1/tasks",
                    {"project": "fixture", "requestId": request_id, "outcome": "Change input."},
                    headers,
                ) as response:
                    run = json.load(response)
                until = time.monotonic() + 40
                while time.monotonic() < until:
                    with request(f"/v1/tasks/{run['id']}") as response:
                        run = json.load(response)
                    if run["state"] in ("succeeded", "failed", "cancelled"):
                        break
                    time.sleep(0.1)
                with lock:
                    for role in sorted(roles):
                        assert f"PIKA_POLICY_PASS:{role}" in json.dumps(probes.get(role)), (
                            role,
                            probes.get(role),
                            run,
                        )
                    assert not unexpected, unexpected
                    if args.metered:
                        assert len(reservations) == len(settlements) == 8, (len(reservations), len(settlements))
                        assert reservations.keys() == settlements.keys()
                        sessions = set()
                        for model_id, reservation in reservations.items():
                            settlement = settlements[model_id]
                            assert reservation["localRequestId"] == settlement["localRequestId"] == request_id
                            assert reservation["executorId"] == settlement["executorId"] == "fixture-executor"
                            assert reservation["sessionId"] == settlement["sessionId"]
                            assert reservation["sessionId"].startswith(f"task-{request_id}-")
                            assert reservation["model"] == "gpt-5.4"
                            assert settlement["usage"] == {"input": 5, "output": 3, "cacheRead": 0, "cacheWrite": 0}
                            sessions.add(reservation["sessionId"])
                        assert len(sessions) == len(roles)
                assert run["state"] == "failed" and "intentional test refusal" in json.dumps(run)
                assert (target / "input.txt").read_text() == "declared input\n"
                tool_roles = set()
                for attempt in run["implementationSpans"]:
                    review_attempt = attempt["role"] in ("correctness", "tests")
                    expected = ["checkout", "apply_review_patch"] if review_attempt else ["checkout"]
                    assert [span["name"] for span in attempt["preparationSpans"]] == expected
                    for span in attempt.get("toolSpans", []):
                        assert set(span) == {"name", "state", "startedAtMs", "finishedAtMs"}
                        assert span["name"] == "command" and span["state"] == "succeeded"
                        assert attempt["startedAtMs"] <= span["startedAtMs"] <= span["finishedAtMs"]
                        assert span["finishedAtMs"] <= attempt["finishedAtMs"]
                        tool_roles.add(attempt["role"])
                assert tool_roles == roles.keys()
                print(
                    "PASS service-launched real Codex operator, implementation and both reviewers; private files, env, network and metadata isolated"
                )
                print("PASS all four Codex roles recorded live command timing without command contents")
                if args.metered:
                    print("PASS eight model requests reserved and settled across four Codex attempts")
            except Exception:
                log.seek(0)
                print(log.read())
                print("provider unexpected calls", unexpected)
                raise
            finally:
                process.terminate()
                try:
                    process.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                provider.shutdown()
                thread.join()
