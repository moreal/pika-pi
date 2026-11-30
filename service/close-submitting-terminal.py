import errno
import json
import os
import select
import signal
import sys
import time


def wait_for_exit(pid, deadline):
    while time.monotonic() < deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return status
        time.sleep(0.05)
    raise RuntimeError("Submitting CLI did not exit after its terminal closed")


def running_cursor(terminal, task_id):
    buffer = b""
    submitted = False
    deadline = time.monotonic() + int(os.environ.get("PIKA_TEST_PTY_TIMEOUT", "25"))
    while time.monotonic() < deadline:
        if not select.select([terminal], [], [], 0.2)[0]:
            continue
        try:
            chunk = os.read(terminal, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b""
        if not chunk:
            raise RuntimeError("Submitting CLI closed before work started")
        buffer += chunk
        while b"\n" in buffer:
            line, buffer = buffer.split(b"\n", 1)
            event = json.loads(line)
            if event.get("id") == task_id and "cursor" not in event:
                submitted = True
            attempt = event.get("attempt", {})
            if attempt.get("role") == "implementation" and attempt.get("state") == "running":
                assert submitted
                return event["cursor"]
    raise RuntimeError("Submitting CLI did not observe a running implementation")


def main(args):
    cli, project, markdown, request, task_id, *flags = args
    pid, terminal = os.forkpty()
    if pid == 0:
        shell = (
            'cli=$1; project=$2; markdown=$3; request=$4; task_id=$5; shift 5; '
            '"$cli" task submit "$project" "$markdown" "$request" "$@" && '
            'exec "$cli" task watch "$task_id"'
        )
        os.execl("/bin/sh", "sh", "-ec", shell, "fixture", cli, project, markdown, request, task_id, *flags)

    status = None
    try:
        cursor = running_cursor(terminal, task_id)
        os.close(terminal)
        terminal = None
        status = wait_for_exit(pid, time.monotonic() + 5)
        assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGHUP, status
        print(cursor)
    finally:
        if terminal is not None:
            os.close(terminal)
        if status is None:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


if __name__ == "__main__":
    main(sys.argv[1:])
