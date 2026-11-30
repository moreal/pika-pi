import json
import re
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

audit = Path(sys.argv[1])
request_path = re.compile(
    r"/v1/project-executor/workspace-fixture/model-requests/([a-f0-9]{32})/(reservation|settlement)"
)
scope = None
request_id = None
received_response_request = False


class ModelGatewayFixture(BaseHTTPRequestHandler):
    def reject(self):
        self.send_error(400)

    def body(self):
        size = int(self.headers["Content-Length"])
        return json.loads(self.rfile.read(size))

    def accept(self, event, body):
        with audit.open("a", encoding="utf-8") as log:
            log.write(json.dumps({"event": event, "body": body}) + "\n")
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path != "/health":
            return self.reject()
        self.send_response(204)
        self.end_headers()

    def do_PUT(self):
        global scope, request_id
        route = request_path.fullmatch(self.path)
        if (
            not route
            or self.headers.get("Authorization") != "Bearer fixture-executor-token"
        ):
            return self.reject()
        identifier, event = route.groups()
        body = self.body()
        scope_keys = ("executorId", "localInstance", "localRequestId", "sessionId")
        incoming_scope = {key: body.get(key) for key in scope_keys}
        if event == "reservation":
            if scope is not None or incoming_scope["executorId"] != "workspace-runner":
                return self.reject()
            if not re.fullmatch(r"[a-f0-9]{32}", incoming_scope["localInstance"] or ""):
                return self.reject()
            if incoming_scope["localRequestId"] != "central-" + "7" * 32:
                return self.reject()
            if not re.fullmatch(
                r"task-central-7{32}-operator-[a-f0-9]{32}",
                incoming_scope["sessionId"] or "",
            ):
                return self.reject()
            scope, request_id = incoming_scope, identifier
        elif (
            incoming_scope != scope
            or not received_response_request
            or request_id != identifier
        ):
            return self.reject()
        self.accept(event, body)

    def do_POST(self):
        global received_response_request
        if (
            self.path != "/v1/responses"
            or self.headers.get("Authorization") != "Bearer fixture-provider-token"
            or scope is None
            or received_response_request
        ):
            return self.reject()
        received_response_request = True
        body = self.body()
        with audit.open("a", encoding="utf-8") as log:
            log.write(json.dumps({"event": "provider", "body": body}) + "\n")
        response = {
            "type": "response.completed",
            "response": {
                "usage": {
                    "input_tokens": 6,
                    "input_tokens_details": {"cached_tokens": 2},
                    "output_tokens": 3,
                }
            },
        }
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("data: " + json.dumps(response) + "\n\n").encode())


HTTPServer(("127.0.0.1", 18786), ModelGatewayFixture).serve_forever()
