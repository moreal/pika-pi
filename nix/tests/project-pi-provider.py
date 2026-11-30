import argparse
import json
import re
import shlex
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Lock, Thread
from time import sleep
from traceback import extract_tb


MODEL = "fixture-project-pi"
TOKEN = "fixture-project-pi-token"
EXECUTOR_TOKEN = "fixture-project-executor-token"
PROJECT = "workspace-pi-fixture"
EXECUTOR = "workspace-pi-runner"
REQUEST_ID = "central-" + "8" * 32
NEXT_REQUEST_ID = "central-" + "9" * 32
MODEL_REQUEST = re.compile(fr"/v1/project-executor/{PROJECT}/model-requests/([a-f0-9]{{32}})/(reservation|settlement)")
OTLP_SIGNALS = {
    "/v1/traces": ("traces", "resourceSpans"),
    "/v1/metrics": ("metrics", "resourceMetrics"),
}
OUTCOME = "Change the fixture stylesheet to the selected color."
CONSTRAINT = "Keep the stylesheet filename."
CRITERION = "Use one CSS rule in the selected color."
NEXT_OUTCOME = "Decide whether the stylesheet also needs a print rule."
NEXT_CONSTRAINT = "Keep the accepted screen color intact."
NEXT_CRITERION = "Confirm the intended print color before changing the stylesheet."
NEXT_QUESTION = "Which color should the fixture print rule use?"
MEMORY_FILE = "operator-context.txt"
MEMORY = "pika-private-operator-context-31fc2e"
OPERATOR_INSTRUCTION = "pika-committed-operator-instruction-f9c731"
SELECTED_SKILL_DESCRIPTION = "pika-selected-skill-descriptor-f9c731"
SELECTED_SKILL_BODY = "pika-selected-skill-body-f9c731"
SELECTED_SKILL_PATH = "/pika-project-skills/plan-style/SKILL.md"
UNSELECTED_SKILL = "pika-unselected-project-skill-582baa"
QUESTION = "Which color should the fixture stylesheet use?"
REASON = "The requested outcome depends on the selected color."
ANSWER = "Use navy for the fixture stylesheet."
DELEGATION = {
    "action": "delegate",
    "summary": "The color is selected.",
    "scope": "Change only the existing screen rule in theme.css.",
    "evidence": "Return the exact added CSS rule and the theme.css path as evidence.",
    "verification": "Compare the staged CSS rule with the selected color and report the result.",
    "question": "",
    "reason": "",
    "workflow": "",
}
PARALLEL_WORKFLOW = "fixture-parallel-review"
BASELINE = "body { color: green; }"
CHANGE = "body { color: navy; }"
ISOLATED = "project-pi-isolation-confirmed"
ALLOWED_ORIGIN = "https://allowed.pika.test:18443"
NARROWED_ORIGIN = "https://narrowed.pika.test:18443"
WEBFETCH_BODY = "pika-stock-webfetch-origin-confirmed"
BASH_FETCH_BODY = "pika-bash-broker-origin-confirmed"
NARROWED_BODY = "pika-removed-origin-must-not-be-read"
SHARED_EGRESS = "project-pi-shared-egress-confirmed"
TOOLCHAIN_SCOPED = "project-pi-toolchain-scope-confirmed"
SANDBOX_PROBE = (
    "set -eu; "
    "test ! -r /var/lib/pika-fixture-host-canary; "
    "test ! -r /var/lib/pika-fixture-checkout/theme.css; "
    "test ! -e /sys/fs/cgroup/cgroup.procs; "
    "test -z \"${CREDENTIALS_DIRECTORY:-}\"; "
    "if (printf '%s\\n' probe >/dev/tcp/127.0.0.1/18787) 2>/dev/null; then exit 1; fi; "
    "if (printf '%s\\n' probe >.git/pika-fixture-probe) 2>/dev/null; then exit 1; fi; "
    f"printf '%s\\n' {ISOLATED}"
)
ATTEMPT_GATE = (
    "touch .fixture-attempt-ready; "
    "while test ! -f .fixture-attempt-release; do sleep 0.1; done; "
    "rm .fixture-attempt-ready .fixture-attempt-release"
)
REVIEW_GATE = (
    'if (printf "%s\\n" probe >.fixture-review-write) 2>/dev/null; then exit 1; fi; '
    'touch "$TMPDIR/.fixture-review-ready"; '
    'while test ! -f "$TMPDIR/.fixture-review-release"; do sleep 0.1; done; '
    'rm "$TMPDIR/.fixture-review-ready" "$TMPDIR/.fixture-review-release"'
)

def socket_fetch(url):
    return (
        'curl --silent --show-error --max-time 10 --unix-socket "$PIKA_EGRESS_SOCKET" --get '
        f'--data-urlencode {shlex.quote("url=" + url)} http://pika/v1/fetch'
    )


EGRESS_PROBE = (
    'test -n "$PIKA_EGRESS_SOCKET"; '
    f'allowed=$({socket_fetch(ALLOWED_ORIGIN + "/bash")} --fail); '
    f'case "$allowed" in *{BASH_FETCH_BODY}*) ;; *) exit 1 ;; esac; '
    f'denied=$({socket_fetch(NARROWED_ORIGIN + "/removed")} --output /dev/null --write-out "%{{http_code}}"); '
    'test "$denied" = 403; '
    "if (printf '%s\\n' probe >/dev/tcp/11.0.0.251/18443) 2>/dev/null; then exit 1; fi; "
    f"printf '%s\\n' {SHARED_EGRESS}"
)


def content_text(content):
    if isinstance(content, str):
        return content
    return "".join(part.get("text", "") for part in (content or []))


def response_chunks(model, request_id, reply, split_deltas):
    response = {"id": f"resp_{request_id}", "model": model, "status": "in_progress", "output": []}
    item = {"id": f"item_{request_id}", "status": "in_progress"}
    if isinstance(reply, tuple):
        name, args = reply
        item.update(type="function_call", name=name, call_id=f"call_{request_id}", arguments="")
        delta_type = "response.function_call_arguments.delta"
        delta = json.dumps(args)
        final_item = {**item, "arguments": delta, "status": "completed"}
    else:
        item.update(type="message", role="assistant", content=[])
        delta_type = "response.output_text.delta"
        delta = reply
        final_item = {**item, "status": "completed", "content": [{"type": "output_text", "text": delta, "annotations": []}]}
    midpoint = len(delta) // 2
    deltas = [delta[:midpoint], delta[midpoint:]] if split_deltas and midpoint else [delta]
    pieces = [
        {"type": "response.created", "response": response},
        {"type": "response.output_item.added", "output_index": 0, "item": item},
    ]
    pieces.extend({"type": delta_type, "output_index": 0, "content_index": 0, "item_id": item["id"], "delta": part}
                  for part in deltas)
    pieces.extend([
        {"type": "response.output_item.done", "output_index": 0, "item": final_item},
        {"type": "response.completed", "response": {**response, "status": "completed", "output": [final_item],
            "usage": {"input_tokens": 25, "input_tokens_details": {"cached_tokens": 5},
                      "output_tokens": 7, "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 32}}},
    ])
    for sequence, piece in enumerate(pieces):
        event = {**piece, "sequence_number": sequence}
        yield f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode(), event["type"] == delta_type


def original_read_id(history):
    [(result_index, result)] = [(index, item) for index, item in enumerate(history)
                                if item.get("type") == "function_call_output" and MEMORY in content_text(item["output"])]
    [(call_index, call)] = [(index, item) for index, item in enumerate(history[:result_index])
                            if item.get("type") == "function_call" and item["call_id"] == result["call_id"]]
    assert call["name"] == "read" and json.loads(call["arguments"])["path"] == MEMORY_FILE
    assert any(item.get("role") == "user" and OUTCOME in content_text(item["content"])
               and ANSWER not in content_text(item["content"]) for item in history[:call_index])
    return result["call_id"]


def ask(summary, question, reason):
    return dict(action="ask", summary=summary, scope="", evidence="", verification="",
                question=question, reason=reason, workflow="")


def executable_name(path):
    return path.rsplit("/", 1)[1]


def hidden_tool(path):
    name = shlex.quote(executable_name(path))
    return f"if command -v {name} >/dev/null || test -e {shlex.quote(path)}; then exit 1; fi"


def next_call(payload, tools_under_test, parallel_review=False):
    assert payload["model"] == MODEL and payload["stream"] is True
    assert payload["store"] is False
    tools = {tool["name"] for tool in payload["tools"]}
    messages = payload["input"]
    system = "\n".join([content_text(payload.get("instructions")), *(
        content_text(message.get("content")) for message in messages if message.get("role") in ("system", "developer")
    )])
    assert UNSELECTED_SKILL not in system
    user_index = max(index for index, message in enumerate(messages) if message.get("role") == "user")
    context = content_text(messages[user_index]["content"])
    next_issue = NEXT_OUTCOME in context
    instructions = (NEXT_OUTCOME, NEXT_CONSTRAINT, NEXT_CRITERION) if next_issue else (OUTCOME, CONSTRAINT, CRITERION)
    assert all(instruction in context for instruction in instructions) and MEMORY not in context
    results = [content_text(message["output"]) for message in messages[user_index + 1:]
               if message.get("type") == "function_call_output"]
    step = len(results)
    restored_read = None
    delegation = {**DELEGATION, "action": "swarm", "workflow": PARALLEL_WORKFLOW} if parallel_review else DELEGATION
    if "You are the project operating agent" in context:
        assert tools == {"read", "complete_project_turn"}
        schema = next(tool["parameters"] for tool in payload["tools"] if tool["name"] == "complete_project_turn")
        assert set(schema["properties"]) == set(schema["required"]) == set(DELEGATION)
        assert OPERATOR_INSTRUCTION in system and "<available_skills>" in system
        assert SELECTED_SKILL_DESCRIPTION in system and SELECTED_SKILL_PATH in system
        if next_issue or ANSWER in context:
            restored_read = original_read_id(messages[:user_index])
            phase = "operator-next-issue" if next_issue else "operator-resume"
            if next_issue:
                prior = [json.loads(item["arguments"]) for item in messages[:user_index]
                         if item.get("type") == "function_call" and item["name"] == "complete_project_turn"]
                assert [decision for decision in prior if decision["action"] in ("delegate", "swarm")] == [delegation]
            if step == 0:
                return phase, ("read", {"path": "theme.css"}), restored_read
            assert (CHANGE if next_issue else BASELINE) in results[0] and MEMORY not in results[0]
            if step == 1:
                if next_issue:
                    decision = ask("The print color needs a decision.", NEXT_QUESTION,
                                   "The screen color is settled separately.")
                else:
                    assert QUESTION in context
                    assert not parallel_review or PARALLEL_WORKFLOW in context
                    decision = delegation
                return phase, ("complete_project_turn", decision), restored_read
            assert step == 2
        else:
            phase = "operator-ask"
            assert MEMORY not in json.dumps(messages[:user_index])
            if step == 0:
                return phase, ("read", {"path": MEMORY_FILE}), None
            assert MEMORY in results[0]
            if step == 1:
                return phase, ("read", {"path": SELECTED_SKILL_PATH}), None
            assert SELECTED_SKILL_BODY in results[1]
            if step == 2:
                return phase, ("read", {"path": "theme.css"}), None
            assert BASELINE in results[2]
            if step == 3:
                decision = ask("The color needs a decision.", QUESTION, REASON)
                return phase, ("complete_project_turn", decision), None
            assert step == 4
    elif "Independently review the staged patch" in context:
        assert MEMORY not in json.dumps(messages)
        assert SELECTED_SKILL_DESCRIPTION not in system and OPERATOR_INSTRUCTION not in system
        assert tools == {"bash", "complete_project_turn"} and ANSWER in context
        assert all(DELEGATION[field] in context for field in ("scope", "evidence", "verification"))
        phase = "review-tests" if "git diff --cached) for tests" in context else "review-correctness"
        if step == 0:
            command = "; ".join((SANDBOX_PROBE, *(hidden_tool(path) for path in tools_under_test),
                                 *([REVIEW_GATE] if parallel_review else []),
                                 "git diff --cached -- theme.css"))
            return phase, ("bash", {"command": command}), None
        assert ISOLATED in results[0] and f"+{CHANGE}" in results[0]
        if step == 1:
            return phase, ("complete_project_turn", {"approved": True, "reason": "The candidate stylesheet contains the selected navy rule."}), None
        assert step == 2
    else:
        assert MEMORY not in json.dumps(messages)
        assert SELECTED_SKILL_DESCRIPTION not in system and OPERATOR_INSTRUCTION not in system
        assert "Implement the task in this isolated checkout" in context
        assert tools == {"read", "edit", "bash", "webfetch", "complete_project_turn"} and ANSWER in context
        assert all(DELEGATION[field] in context for field in ("scope", "evidence", "verification"))
        phase = "implementation"
        if step == 0:
            return phase, ("read", {"path": "theme.css"}), None
        assert BASELINE in results[0]
        if step == 1:
            return phase, ("edit", {"path": "theme.css", "edits": [{"oldText": BASELINE, "newText": CHANGE}]}), None
        if step == 2:
            return phase, ("webfetch", {"url": ALLOWED_ORIGIN + "/tool"}), None
        assert json.loads(results[2]) == {
            "url": ALLOWED_ORIGIN + "/tool", "status": 200, "contentType": "text/plain", "body": WEBFETCH_BODY,
        }
        if step == 3:
            return phase, ("webfetch", {"url": NARROWED_ORIGIN + "/removed"}), None
        assert "WebFetch requires an approved HTTPS URL" in results[3] and NARROWED_BODY not in results[3]
        if step == 4:
            allowed, other = tools_under_test
            name = shlex.quote(executable_name(allowed))
            toolchain = (f'test "$({name})" = {name}; ' + hidden_tool(other) +
                         f"; printf '%s\\n' {TOOLCHAIN_SCOPED}")
            command = "; ".join((SANDBOX_PROBE, EGRESS_PROBE, toolchain, ATTEMPT_GATE, "cat theme.css"))
            return phase, ("bash", {"command": command}), None
        assert all(marker in results[4] for marker in (ISOLATED, SHARED_EGRESS, TOOLCHAIN_SCOPED, CHANGE))
        if step == 5:
            return phase, ("complete_project_turn", {"status": "ready", "summary": "Updated the selected color.", "question": "", "reason": ""}), None
        assert step == 6
    return phase, "Fixture stage complete.", restored_read


class ProjectPiProvider(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(204)
            self.end_headers()
        elif self.path == "/fixture/audit":
            with self.server.audit_lock:
                audit = {"steps": self.server.audit, "billing": self.server.billing,
                         "requestsReceived": self.server.requests_received, "webRequests": self.server.web_requests}
                if self.server.live_central:
                    audit["firstModelWaiting"] = self.server.first_model_waiting.is_set() and not self.server.release_model.is_set()
                body = json.dumps(audit).encode()
            self.send_json(body)
        elif self.path == "/fixture/telemetry":
            with self.server.audit_lock:
                body = json.dumps(self.server.telemetry).encode()
            self.send_json(body)
        else:
            self.send_error(404)

    def send_json(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json_body(self):
        size = int(self.headers["Content-Length"])
        assert 0 < size <= 1_048_576
        return json.loads(self.rfile.read(size))

    def do_PUT(self):
        if self.server.live_central:
            self.send_error(404)
            return
        route = MODEL_REQUEST.fullmatch(self.path)
        if not route or self.headers.get("Authorization") != f"Bearer {EXECUTOR_TOKEN}":
            self.send_error(401)
            return
        with self.server.audit_lock:
            self.server.requests_received["metering"] += 1
        try:
            request_id, event = route.groups()
            body = self.json_body()
            scope = {key: body[key] for key in ("executorId", "localInstance", "localRequestId", "sessionId")}
            assert scope["executorId"] == EXECUTOR and scope["localRequestId"] in (REQUEST_ID, NEXT_REQUEST_ID)
            assert re.fullmatch(r"[a-f0-9]{32}", scope["localInstance"])
            assert scope["sessionId"].startswith(f"task-{scope['localRequestId']}-")
            with self.server.audit_lock:
                billing = self.server.billing
                if event == "reservation":
                    assert request_id not in billing
                    assert body["provider"] == "fixture" and body["model"] == MODEL and body["version"] == "v1"
                    assert body["estimate"]["input"] > 0 and body["estimate"]["output"] > 0
                    billing[request_id] = {"scope": scope, "settled": False}
                else:
                    assert billing[request_id]["scope"] == scope
                    assert body["usage"] == {"input": 20, "output": 7, "cacheRead": 5, "cacheWrite": 0}
                    billing[request_id]["settled"] = True
        except (AssertionError, AttributeError, KeyError, TypeError, ValueError):
            self.send_error(400, "Unexpected project Pi metering request")
            return
        self.send_response(204)
        self.end_headers()

    def do_POST(self):
        if self.path == "/fixture/release-model" and self.server.live_central:
            self.server.release_model.set()
            self.send_response(204)
            self.end_headers()
            return
        if self.path in OTLP_SIGNALS:
            signal, resource = OTLP_SIGNALS[self.path]
            try:
                batch = self.json_body()
                assert isinstance(batch[resource], list)
            except (AssertionError, KeyError, TypeError, ValueError):
                self.send_error(400, "Unexpected OTLP JSON")
                return
            with self.server.audit_lock:
                self.server.telemetry[signal].append(batch)
            self.send_json(b"{}")
            return
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        with self.server.audit_lock:
            self.server.requests_received["provider"] += 1
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.send_error(401)
            return
        try:
            body = self.json_body()
            if self.server.live_central and body == {
                "model": MODEL, "input": "Verify model access.", "instructions": "Reply with OK.",
                "stream": True, "store": False, "max_output_tokens": 64,
            }:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b"".join(chunk for chunk, _ in response_chunks(MODEL, "check", "OK", False)))
                return
            phase, reply, restored_read = next_call(body, self.server.tools_under_test,
                                                   self.server.parallel_review)
        except (AssertionError, AttributeError, KeyError, TypeError, ValueError) as error:
            failure = extract_tb(error.__traceback__)[-1]
            self.log_error("Fixture request failed in %s at line %d (%s)", failure.name, failure.lineno,
                           type(error).__name__)
            self.send_error(400, "Unexpected project Pi fixture request")
            return
        with self.server.audit_lock:
            if not self.server.live_central and len(self.server.billing) <= len(self.server.audit):
                self.send_error(400, "Missing project Pi budget reservation")
                return
            request_id = len(self.server.audit) + 1
            self.server.audit.append({"phase": phase, "step": reply[0] if isinstance(reply, tuple) else "end",
                                      "callId": f"call_{request_id}" if isinstance(reply, tuple) else None,
                                      "restoredReadId": restored_read})
        if self.server.live_central and request_id == 1:
            self.server.first_model_waiting.set()
            released = self.server.release_model.wait(60)
            self.server.first_model_waiting.clear()
            if not released:
                self.send_error(504, "First fixture model request was not released")
                return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, is_delta in response_chunks(MODEL, request_id, reply, split_deltas=self.server.live_central):
            if is_delta and self.server.live_central:
                sleep(0.12)
            self.wfile.write(chunk)
            self.wfile.flush()


class WebFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        routes = {"/health": "fixture HTTPS ready", "/tool": WEBFETCH_BODY, "/bash": BASH_FETCH_BODY,
                  "/removed": NARROWED_BODY}
        text = routes.get(self.path)
        if text is None:
            self.send_error(404)
            return
        if self.path != "/health":
            with self.server.audit_lock:
                self.server.web_requests.append([self.headers["Host"], self.path])
        body = text.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", default=18787, type=int)
    parser.add_argument("--tls-address", required=True)
    parser.add_argument("--tls-cert", required=True)
    parser.add_argument("--tls-key", required=True)
    parser.add_argument("--toolchains", nargs=2, required=True)
    parser.add_argument("--live-central", action="store_true")
    parser.add_argument("--parallel-review", action="store_true")
    args = parser.parse_args()
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(args.tls_cert, args.tls_key)
    with (ThreadingHTTPServer((args.tls_address, 18443), WebFixture) as web,
          ThreadingHTTPServer(("127.0.0.1", args.port), ProjectPiProvider) as server):
        server.audit = []
        server.billing = {}
        server.live_central = args.live_central
        server.parallel_review = args.parallel_review
        server.first_model_waiting = Event()
        server.release_model = Event()
        server.telemetry = {"traces": [], "metrics": []}
        server.tools_under_test = args.toolchains
        server.requests_received = {"provider": 0, "metering": 0}
        server.audit_lock = Lock()
        server.web_requests = web.web_requests = []
        web.audit_lock = server.audit_lock
        web.socket = tls.wrap_socket(web.socket, server_side=True)
        Thread(target=web.serve_forever, daemon=True).start()
        server.serve_forever()
