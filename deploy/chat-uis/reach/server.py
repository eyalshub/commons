# OpenAPI tool server for Open WebUI: one tool, read_platform(url), backed by the Agent Reach CLI.
# Only no-login channels whose fetch stays with the platform itself; generic pages stay with fetch_url (extract).
import json
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

MAX_CHARS = 30000  # same safety cap as web.fetch.max_content_length
HOSTS = {"youtube.com": "youtube", "youtu.be": "youtube", "github.com": "read", "v2ex.com": "read"}

SPEC = {
    "openapi": "3.1.0",
    "info": {"title": "Agent Reach", "version": "1.0.0"},
    "paths": {
        "/read_platform": {
            "post": {
                "operationId": "read_platform",
                "summary": "Read a YouTube video (title, description, full subtitles), a GitHub repo/issue/PR, or a V2EX topic. "
                "Use only for youtube.com, youtu.be, github.com and v2ex.com links; for any other page use fetch_url.",
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "properties": {"url": {"type": "string", "description": "The full link"}},
                                "required": ["url"],
                            }
                        }
                    },
                },
                "responses": {"200": {"description": "Text content", "content": {"text/plain": {"schema": {"type": "string"}}}}},
            }
        }
    },
}


def kind(url):
    p = urlparse(url)
    host = (p.hostname or "").lower().removeprefix("www.").removeprefix("m.")
    return HOSTS.get(host) if p.scheme in ("http", "https") else None


def run(*args):
    # argv list, no shell: the URL is never interpreted by a shell.
    r = subprocess.run(["agent-reach", *args], capture_output=True, text=True, timeout=120)
    return (r.stdout or r.stderr).strip()


def read_platform(url):
    k = kind(url)
    if not k:
        return "Not a supported link (youtube.com, youtu.be, github.com, v2ex.com). Use fetch_url for other pages."
    if k == "youtube":
        text = run("youtube", "read", url) + "\n\n## Subtitles\n" + run("youtube", "subtitle", url, "--lang", "he,iw,en,en-orig")
    else:
        text = run("read", url)
    return text if len(text) <= MAX_CHARS else text[:MAX_CHARS] + "\n\n[Content truncated...]"


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/openapi.json":
            return self.reply(200, json.dumps(SPEC), "application/json")
        self.reply(404, "not found", "text/plain")

    def do_POST(self):
        if self.path.split("?")[0] != "/read_platform":
            return self.reply(404, "not found", "text/plain")
        try:
            url = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))["url"]
            if not isinstance(url, str):
                raise ValueError("url must be a string")
        except Exception as e:
            return self.reply(400, f"bad request: {e}", "text/plain")
        try:
            self.reply(200, read_platform(url), "text/plain; charset=utf-8")
        except subprocess.TimeoutExpired:
            self.reply(200, "Timed out reading this link. Try another source.", "text/plain")

    def reply(self, code, body, ctype):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    assert kind("https://www.youtube.com/watch?v=x") == "youtube" and kind("https://github.com/a/b") == "read"
    assert kind("https://evil.com/github.com") is None and kind("file:///etc/passwd") is None
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
