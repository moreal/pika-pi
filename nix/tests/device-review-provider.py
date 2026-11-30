import json
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Lock


def text(message):
    content = message.get("content")
    return content if isinstance(content, str) else "".join(part.get("text", "") for part in (content or []))


briefs = [
    {
        "slot": slot,
        "scope": f"Review patch admission in the {slot} slot.",
        "evidence": "Quote the added patch validation in central/src/reviews.rs.",
        "verification": "Read the supplied patch before submitting the finding.",
    }
    for slot in ("behavior", "regression-coverage", "second-look")
]
behavior = {
    "file": "central/src/reviews.rs", "line": 302,
    "evidence": "let valid_patch = evidence::is_review_patch(&request.patch);",
    "severity": "error", "message": "Check the behavior for patches without a changed line.",
}
regression = {
    **behavior, "severity": "warning", "message": "Exercise rejected patch admission in a regression test.",
}
criterion = {
    "id": "criterion-1",
    "criterion": "Confirm the review scheduler rejects non-reviewable input.",
}
criterion_citation = {
    "file": "central/src/reviews.rs", "line": 337,
    "excerpt": "None if !valid_patch => {",
}
criterion_reason = "The admission branch returns an invalid-input error when the patch has no reviewable change."
question = {
    "question": "Which outcome should reviewers prioritize when assessing rejected patches?",
    "reason": "The criterion does not specify what the operator needs from a rejection.",
}
answer = "Prioritize a useful error for empty patches and unchanged inputs."
initial_marker = "pika-review-resume-private-initial"
follow_up_marker = "pika-review-resume-private-follow-up"
wake_marker = "pika-review-resume-private-wake"
failure_marker = "pika-review-resume-private-incomplete"
snapshot_prompt = "Review the pinned repository snapshot."
snapshot_private = "pika-fixture-private-source-sentinel"
snapshot_finding = {
    "file": "src/settings.py", "line": 2, "evidence": "DEFAULT_RETRY_LIMIT = 0",
    "severity": "warning", "message": "Automatic retries are disabled by default.",
}
cancel_prompt = "Cancel this review after both reviewers read the patch."
cancel_patch_marker = "pika-cancel-private-review-patch-7fdb43"
cancel_briefs = [
    {
        "slot": slot,
        "scope": f"Read the cancellable patch in the {slot} slot.",
        "evidence": "Identify the cancellation fixture in the supplied patch.",
        "verification": "Read the supplied patch before proposing a finding.",
    }
    for slot in ("cancel-behavior", "cancel-tests")
]
stalled = Event()
release_stall = Event()
stall_lock = Lock()
cancel_waits = set()
release_cancel = Event()
cancel_lock = Lock()
traces = []
trace_lock = Lock()


@dataclass(frozen=True)
class CancelGate:
    slot: str


def next_call(payload):
    assert payload["model"] == "review-fixture" and payload["stream"] is True
    if payload["messages"] == [{"role": "user", "content": "Reply with OK."}]:
        assert payload["max_completion_tokens"] == 64 and payload["stream_options"] == {"include_usage": True}
        assert "tools" not in payload
        return "OK"
    tools = {tool["function"]["name"]: tool["function"] for tool in payload["tools"]}
    messages = payload["messages"]
    user_index = max(index for index, message in enumerate(messages) if message["role"] == "user")
    user = text(messages[user_index])
    assert all(marker not in user for marker in (initial_marker, follow_up_marker, wake_marker))
    history = [text(message) for message in messages[:user_index] if message["role"] == "assistant"]
    results = [text(message) for message in messages[user_index + 1:] if message["role"] == "tool"]
    step = len(results)
    if cancel_prompt in user:
        if "swarm" in tools:
            if step == 0:
                return "swarm", {"workflow": "cancel-check", "workers": cancel_briefs}
            assert step == 1
            return "Cancellation fixture reviewers assigned."
        assert {"read_patch", "submit_review"} <= tools.keys()
        review = json.loads(user)
        [brief] = [entry for entry in cancel_briefs if entry["scope"] in review["prompt"]]
        if step == 0:
            return "read_patch", {}
        assert step == 1
        assert cancel_patch_marker in json.loads(results[0])["diff"]
        return CancelGate(brief["slot"])
    if snapshot_prompt in user:
        if "swarm" in tools:
            if step == 0:
                return "swarm", {"workflow": "snapshot-check", "workers": [
                    {"slot": slot, "scope": f"Inspect the retry limit for {slot}.", "evidence": "Cite the constant definition.",
                     "verification": "Read the committed settings before submitting a finding."}
                    for slot in ("source-behavior", "source-tests")
                ]}
            assert step == 1
            return "Snapshot review assigned."
        if "submit_review" in tools:
            assert "read_source" in tools and "read_patch" not in tools
            if step == 0:
                return "read_source", {"path": snapshot_finding["file"]}
            if step == 1:
                page = json.loads(results[0])
                assert page["kind"] == "text" and snapshot_private in page["text"]
                finding = snapshot_finding if "source-behavior" in user else {
                    **snapshot_finding, "severity": "info", "message": "The committed default disables retries.",
                }
                return "submit_review", {"findings": [finding], "assessments": [{
                    "criterionId": "criterion-1", "status": "passed", "reason": "The source defines a default limit.",
                    "evidence": {"file": snapshot_finding["file"], "line": 2, "excerpt": snapshot_finding["evidence"]},
                }]}
            assert step == 2
            return snapshot_private
        assert "finalize" in tools
        if step == 0:
            result = json.loads(user)
            assert result["groundedSynthesis"] is True and result["failedSlots"] == []
            assert result["limitationsRequired"] == []
            assert {entry["slot"]: (entry["index"], entry["finding"]["severity"]) for entry in result["synthesisEvidence"]} == {
                "source-behavior": (0, "warning"), "source-tests": (0, "info"),
            }
            assert snapshot_private not in user
            return "finalize", {"evidenceGroups": [{
                "canonical": {"slot": "source-behavior", "index": 0},
                "evidence": [{"slot": slot, "index": 0} for slot in ("source-behavior", "source-tests")],
                "disagreementReason": "The code shows the same default; the reviewers differ on its practical impact.",
            }], "limitations": []}
        assert step == 1
        return "Snapshot review complete."
    if "plan_group" in tools:
        assert "Publish a schema and update its consumer." in user
        assert all(project in user for project in ("consumer", "fixture"))
        assert "Maintain existing schema compatibility." in user
        if step == 0:
            return "plan_group", {"targets": [
                {"project": "consumer", "outcome": "Update the schema consumer.", "dependsOn": ["fixture"]},
                {"project": "fixture", "outcome": "Publish the compatible schema."},
            ]}
        assert step == 1
        return "Project plan recorded."
    if "swarm" in tools:
        assert user.startswith("Review pika-pi patch admission.") and step <= 1
        if "Operator clarifications for this review" not in user:
            assert "ask" in tools and initial_marker not in history
            if step == 0:
                return "ask", question
            return initial_marker
        assert initial_marker in history and follow_up_marker not in history and wake_marker not in history
        assert f'Question: {question["question"]}\nReason: {question["reason"]}\nAnswer: {answer}' in user
        if step == 0:
            cursor = tools["swarm"]["parameters"]["properties"]["wait"]["properties"]["afterCursor"]["const"]
            assert type(cursor) is int and cursor > 0
            return "swarm", {
                "workflow": "release-check", "workers": briefs,
                "wait": {"afterCursor": cursor, "slot": "regression-coverage"},
            }
        return follow_up_marker
    elif "read_patch" in tools:
        assert all(marker not in history for marker in (initial_marker, follow_up_marker, wake_marker))
        review = json.loads(user)
        assert review["criteria"] == [criterion]
        prompt = review["prompt"]
        [brief] = [brief for brief in briefs if brief["scope"] in prompt]
        assert answer in prompt and all(brief[key] in prompt for key in ("evidence", "verification"))
        if brief["slot"] == "second-look":
            assert step == 0
            return failure_marker
        assert step <= 2
        if step == 0:
            return "read_patch", {}
        if step == 1:
            patch = json.loads(results[0])
            assert "+        " + behavior["evidence"] in patch["diff"] and patch["nextCursor"] is None
            finding = regression if brief["slot"] == "regression-coverage" else behavior
            assessment = {"criterionId": criterion["id"]}
            if brief["slot"] == "behavior":
                assert "+                " + criterion_citation["excerpt"] in patch["diff"]
                assessment.update(status="passed", reason=criterion_reason, evidence=criterion_citation)
            else:
                assessment.update(status="unverified", reason="This slot did not establish how the scheduler rejects the input.")
            return "submit_review", {"findings": [finding], "assessments": [assessment]}
    elif "continue_review" in tools:
        assert "wait" in tools and step <= 1
        assert initial_marker in history and follow_up_marker in history and wake_marker not in history
        wake = json.loads(user)
        event = wake["event"]
        assert event["kind"] == "child_result" and event["cursor"] == wake["waitCursor"]
        assert event["slot"] == "regression-coverage" and event["state"] == "succeeded"
        assert event["report"]["profile"] == "tests" and event["report"]["findings"] == [regression]
        assert {"slot": "regression-coverage", "state": "succeeded", "cursor": event["cursor"]} in wake["completed"]
        assert all(result["slot"] != "behavior" for result in wake["completed"])
        assert wake["workflow"] == "release-check" and answer in wake["prompt"]
        if step == 0:
            return "continue_review", {}
        return wake_marker
    else:
        assert "finalize" in tools and step <= 1
        assert all(marker in history for marker in (initial_marker, follow_up_marker, wake_marker))
        if step == 0:
            synthesis = json.loads(user)
            assert synthesis["failedSlots"] == ["second-look"]
            assert answer in synthesis["prompt"]
            findings = [finding for report in synthesis["reports"] for finding in report["findings"]]
            assert findings == [behavior, regression]
            assert synthesis["criterionResults"] == [{
                **criterion, "status": "passed", "reason": criterion_reason,
                "evidence": [{"slot": "behavior", **criterion_citation}],
            }]
            return "finalize", {"findings": [behavior, regression]}
    return None


class ReviewProvider(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/fixture/traces":
            with trace_lock:
                body = json.dumps(traces).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/fixture/cancel-ready":
            with cancel_lock:
                ready = cancel_waits == {brief["slot"] for brief in cancel_briefs}
            if not ready:
                self.send_error(404)
                return
            self.send_response(204)
            self.end_headers()
            return
        if self.path != "/fixture/stalled" or not stalled.is_set():
            self.send_error(404)
            return
        self.send_response(204)
        self.end_headers()

    def do_POST(self):
        if self.path == "/v1/traces":
            if self.headers.get("Authorization") != "Bearer fixture-trace-token":
                self.send_error(401)
                return
            batch = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with trace_lock:
                traces.append(batch)
            self.send_response(200)
            self.end_headers()
            return
        if self.path == "/fixture/release":
            release_stall.set()
            self.send_response(204)
            self.end_headers()
            return
        if self.path == "/fixture/cancel-release":
            release_cancel.set()
            self.send_response(204)
            self.end_headers()
            return
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        if self.headers.get("Authorization") != "Bearer fixture-review-token":
            self.send_error(401)
            return
        try:
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            call = next_call(payload)
        except (AssertionError, KeyError, StopIteration, TypeError, ValueError) as error:
            self.log_error("Unexpected review request: %s", repr(error))
            self.send_error(400)
            return

        if isinstance(call, CancelGate):
            with cancel_lock:
                cancel_waits.add(call.slot)
            release_cancel.wait(280)
            try:
                self.send_error(503)
            except OSError:
                pass
            return
        tool_call = isinstance(call, tuple)
        if tool_call:
            name, args = call
            if name == "read_patch" and any(
                briefs[0]["scope"] in text(message) for message in payload["messages"] if message["role"] == "user"
            ):
                with stall_lock:
                    first = not stalled.is_set()
                    stalled.set()
                if first:
                    release_stall.wait(360)
                    self.send_error(503)
                    return
            delta = {"tool_calls": [{
                "index": 0, "id": f"call_{name}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(args)},
            }]}
        else:
            delta = {"content": call or "Review stage complete."}
        events = [
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if tool_call else "stop"}]},
            {"choices": [], "usage": {
                "prompt_tokens": 25, "completion_tokens": 7, "total_tokens": 32,
                "prompt_tokens_details": {"cached_tokens": 5},
            }},
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events:
            chunk = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": payload["model"], **event}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18786), ReviewProvider).serve_forever()
