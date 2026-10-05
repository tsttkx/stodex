"""Container-side HTTP transport over a controller-owned stdin/stdout pipe.

No upstream URL, credential, filesystem bridge, or general network operation is
accepted. The host controller separately validates requests and fixes upstream.
"""

import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import queue
import sys
import threading
import uuid


PATHS = {"/responses", "/v1/responses", "/chat/completions", "/v1/chat/completions"}
MAX_BODY = 16 * 1024 * 1024
MAX_PACKET = 2 * 1024 * 1024
pending = {}
lock = threading.Lock()
output_lock = threading.Lock()
slots = threading.BoundedSemaphore(8)


def emit(value):
    with output_lock:
        sys.stdout.write(json.dumps(value, separators=(",", ":")) + "\n")
        sys.stdout.flush()


class Handler(BaseHTTPRequestHandler):
    # HTTP/1.0 delimits streamed response bodies by connection close. Do not
    # fabricate Content-Length or buffer an entire provider event stream.
    protocol_version = "HTTP/1.0"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        if self.path not in PATHS:
            self.send_error(404)
            return
        if self.headers.get("Transfer-Encoding"):
            self.send_error(400, "Chunked request bodies are not supported")
            return
        try:
            length = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            self.send_error(400)
            return
        if not 0 <= length <= MAX_BODY:
            self.send_error(413)
            return
        if not slots.acquire(blocking=False):
            self.send_error(503)
            return
        identifier = str(uuid.uuid4())
        replies = queue.Queue(maxsize=16)
        started = False
        try:
            self.connection.settimeout(30)
            body = self.rfile.read(length)
            if len(body) != length:
                self.send_error(400)
                return
            with lock:
                pending[identifier] = replies
            # Incoming Authorization, Host and arbitrary headers are never
            # forwarded; the controller owns provider authentication.
            emit({"type": "request", "id": identifier, "path": self.path, "body": base64.b64encode(body).decode()})
            while True:
                message = replies.get(timeout=180)
                kind = message.get("type")
                if kind == "headers":
                    if started:
                        raise ValueError("Duplicate response headers")
                    status = message.get("status")
                    if not isinstance(status, int) or not 100 <= status <= 599:
                        raise ValueError("Invalid response status")
                    content_type = message.get("contentType", "application/json")
                    if not isinstance(content_type, str) or "\r" in content_type or "\n" in content_type:
                        raise ValueError("Invalid response content type")
                    headers = message.get("headers", {})
                    if not isinstance(headers, dict):
                        raise ValueError("Invalid response headers")
                    for name, value in headers.items():
                        if not isinstance(name, str) or not (name in {"retry-after", "x-request-id", "request-id", "openai-processing-ms"} or name.startswith("x-ratelimit-")):
                            raise ValueError("Unsupported response header")
                        if not isinstance(value, str) or any(char in name + value for char in "\r\n"):
                            raise ValueError("Invalid response header value")
                    self.send_response(status)
                    self.send_header("Content-Type", content_type)
                    for name, value in headers.items():
                        self.send_header(name, value)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    started = True
                elif kind == "chunk":
                    if not started:
                        raise ValueError("Response body before headers")
                    self.wfile.write(base64.b64decode(message["data"], validate=True))
                    self.wfile.flush()
                elif kind == "end":
                    if not started:
                        raise ValueError("Response ended before headers")
                    return
                elif kind == "error":
                    raise RuntimeError("Provider bridge failed")
                else:
                    raise ValueError("Invalid response packet")
        except (ValueError, KeyError, RuntimeError, OSError, queue.Empty):
            if not started:
                self.send_error(502, "Provider bridge failed")
        finally:
            with lock:
                pending.pop(identifier, None)
            emit({"type": "closed", "id": identifier})
            self.close_connection = True
            slots.release()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    emit({"type": "ready", "port": server.server_address[1]})
    try:
        while True:
            line = sys.stdin.buffer.readline(MAX_PACKET + 1)
            if not line:
                break
            if len(line) > MAX_PACKET or not line.endswith(b"\n"):
                raise ValueError("Oversized or incomplete controller packet")
            message = json.loads(line)
            with lock:
                target = pending.get(message.get("id"))
            if target is not None:
                # Bound memory for a disconnected/slow HTTP reader. The host
                # receives 'closed' and cancels the corresponding upstream.
                target.put(message, timeout=30)
    finally:
        with lock:
            for target in pending.values():
                try:
                    target.put_nowait({"type": "error"})
                except queue.Full:
                    pass
        server.shutdown()
        server.server_close()
