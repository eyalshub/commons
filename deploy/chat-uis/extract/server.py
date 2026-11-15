# Open WebUI external web loader: POST {"urls": [...]} -> [{"page_content", "metadata"}], main article only (trafilatura).
# Bound to 127.0.0.1 by compose, so no key check; Open WebUI's Bearer header is ignored.
import json
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import trafilatura


def load(url):
    resp = trafilatura.fetch_response(url, decode=True)
    html = resp.html if resp and resp.status == 200 else None
    if not html:
        # A short note instead of "": the model moves on to another source rather than refetching.
        status = resp.status if resp else "no response"
        return {"page_content": f"[Page not available: HTTP {status}. Use another source.]", "metadata": {"source": url}}
    text = trafilatura.extract(html, output_format="markdown", include_comments=False) or trafilatura.extract(
        html, output_format="markdown", favor_recall=True
    )
    meta = trafilatura.extract_metadata(html)
    return {"page_content": text or "", "metadata": {"source": url, "title": (meta.title if meta else None) or url}}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            urls = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))["urls"]
            if not isinstance(urls, list) or not all(isinstance(u, str) for u in urls):
                raise ValueError("urls must be a list of strings")
        except Exception as e:
            return self.reply(400, {"error": str(e)})
        with ThreadPoolExecutor(8) as pool:
            self.reply(200, list(pool.map(load, urls)))

    def do_GET(self):
        self.reply(200, {"ok": True})

    def reply(self, code, body):
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
