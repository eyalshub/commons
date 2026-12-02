"""
Web Reach - outbound HTTP toolkit for the assistant.

Capabilities:
- test_network:        probe whether local SearXNG and outbound endpoints are reachable
- fetch_url:           fetch any page and return readable text (auto-falls back to Jina Reader on empty/SPA pages)
- read_page_markdown:  read any page as clean Markdown via Jina Reader (r.jina.ai)
- web_search_local:    search the web via local SearXNG first, falling back to DuckDuckGo HTML + query relaxation
- get_json:            call a JSON REST API and return parsed data

Uses only the Python standard library (plus optional Pydantic for Open WebUI Valves).
No secrets embedded; put an optional Jina API key into the tool Valves, never in chat.
"""

import html as html_lib
import json
import re
import time
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from typing import Any

try:
    from pydantic import BaseModel, Field
except ImportError:
    BaseModel = object

    def Field(default=None, **_):
        return default


class _TextExtractor(HTMLParser):
    """Extracts readable text and the title from an HTML document."""

    _SKIP = {"script", "style", "noscript", "svg", "iframe", "canvas", "nav", "footer"}
    _BLOCK = {
        "p",
        "div",
        "br",
        "li",
        "tr",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "section",
        "article",
        "header",
        "blockquote",
        "pre",
        "table",
        "ul",
        "ol",
        "dl",
        "hr",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._chunks: list[str] = []
        self._title: list[str] = []
        self._in_title = False
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        if tag == "title":
            self._in_title = True
        if tag in self._SKIP:
            self._skip_depth += 1
        elif tag in self._BLOCK:
            self._chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False
        if tag in self._SKIP:
            if self._skip_depth > 0:
                self._skip_depth -= 1
        elif tag in self._BLOCK:
            self._chunks.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            stripped = data.strip()
            if stripped:
                self._title.append(stripped)
        elif self._skip_depth == 0:
            stripped = data.strip()
            if stripped:
                self._chunks.append(stripped + " ")

    def result(self) -> dict[str, str]:
        text = "".join(self._chunks)
        text = re.sub(r"[ \t]+", " ", text)
        text = re.sub(r"\n\s*\n+", "\n\n", text)
        return {"title": " ".join(self._title).strip(), "text": text.strip()}


def _normalize_url(raw_url: str) -> str:
    """Cleans and validates a URL, prepending https:// if scheme is missing. Raises ValueError if invalid."""
    u = (raw_url or "").strip().strip("\"'<>")
    if not u:
        raise ValueError("empty URL")
    if not re.match(r"^https?://", u, re.IGNORECASE):
        if "://" in u:
            raise ValueError(f"unsupported URL scheme in {u}")
        u = "https://" + u.lstrip("/")
    parsed = urllib.parse.urlparse(u)
    if not parsed.netloc or "." not in parsed.netloc or " " in parsed.netloc:
        raise ValueError(f"invalid URL host: {u}")
    return u


# in-memory: cooldown after DDG answers 202/403/429 (monotonic deadline)
_DDG_COOLDOWN_UNTIL = [0.0]


RATE_LIMIT_NOTE = (
    "No results: the search engines are probably rate-limited (CAPTCHA / too many requests). "
    "Do not retry the same or a similar search. Use fetch_url or read_page_markdown on a known URL instead."
)


class Tools:
    """Toolkit giving the assistant outbound HTTP capabilities (fetch, search, JSON APIs)."""

    class Valves(BaseModel):
        """Configuration knobs; set optional URLs/keys via tool settings, never in chat."""

        searxng_url: str = Field(
            default="http://host.docker.internal:8888",
            description="SearXNG base URL (JSON format enabled).",
        )
        jina_api_key: str = Field(
            default="",
            description="Optional Jina Reader API key.",
        )
        timeout_seconds: int = Field(
            default=10,
            description="HTTP timeout in seconds.",
        )
        max_bytes: int = Field(
            default=2000000,
            description="Max bytes read per response.",
        )
        hard_max_chars: int = Field(
            default=6000,
            description="Hard character cap returned to the LLM.",
        )

    def __init__(self) -> None:
        self.valves = self.Valves()

    # ---------- internals ----------

    def _timeout(self, override: int | None) -> int:
        if override is not None:
            return int(override)
        return int(getattr(self.valves, "timeout_seconds", 10))

    def _cap_chars(self, requested: int) -> int:
        hard = int(getattr(self.valves, "hard_max_chars", 6000))
        return max(500, min(int(requested), hard))

    def _http_get(
        self,
        url: str,
        timeout: int | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """GET a URL and return {status, content_type, text}; raises on network/HTTP errors."""
        headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
            "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9,he;q=0.8",
        }
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(url, headers=headers)
        limit = int(getattr(self.valves, "max_bytes", 2000000))
        with urllib.request.urlopen(req, timeout=self._timeout(timeout)) as resp:
            raw = resp.read(limit)
            charset = resp.headers.get_content_charset() or "utf-8"
            return {
                "status": resp.status,
                "content_type": resp.headers.get("Content-Type", ""),
                "text": raw.decode(charset, errors="replace"),
            }

    # ---------- public methods ----------

    def test_network(self) -> dict[str, dict[str, Any]]:
        """Probe local SearXNG and public endpoints to report whether this server has outbound internet access."""
        searx = str(
            getattr(self.valves, "searxng_url", "http://host.docker.internal:8888")
        ).rstrip("/")
        probes: dict[str, str] = {
            "searxng_local": f"{searx}/search?q=test&format=json",
            "example.com": "https://example.com",
            "github_api": "https://api.github.com",
            "wikipedia": "https://en.wikipedia.org/wiki/Internet",
            "jina_reader": "https://r.jina.ai/https://example.com",
            "duckduckgo_html": "https://html.duckduckgo.com/html/?q=test",
        }
        report: dict[str, dict[str, Any]] = {}
        for name, url in probes.items():
            try:
                got = self._http_get(url, timeout=12)
                report[name] = {
                    "ok": True,
                    "status": got["status"],
                    "content_type": str(got["content_type"])[:60],
                }
            except Exception as exc:
                report[name] = {
                    "ok": False,
                    "error": type(exc).__name__ + ": " + str(exc),
                }
        return report

    def fetch_url(self, url: str, max_chars: int = 6000) -> dict[str, Any]:
        """Fetch any web page and return its readable text (HTML stripped) and page title.
        Automatically falls back to Jina Reader if the direct fetch is blocked or returns an empty JS shell.

        :param url: full page address, e.g. https://news.ycombinator.com
        :param max_chars: truncate the returned text to this length (capped at 6000)
        :return: {"ok", "status", "title", "text", "truncated"} or {"ok": False, "error"}
        """
        try:
            clean_u = _normalize_url(url)
        except ValueError as exc:
            return {"ok": False, "error": f"URL invalid: {exc}"}

        cap = self._cap_chars(max_chars)
        direct_error: str | None = None
        parsed = {"title": "", "text": ""}
        status = 0

        try:
            got = self._http_get(clean_u)
            status = got["status"]
            content_type = str(got.get("content_type", ""))
            body = str(got.get("text", ""))
            if "html" in content_type.lower() or body.lstrip()[:1] == "<":
                extractor = _TextExtractor()
                try:
                    extractor.feed(body)
                    parsed = extractor.result()
                except Exception:
                    parsed = {"title": "", "text": re.sub(r"<[^>]+>", " ", body)}
            else:
                parsed = {"title": "", "text": body}
        except Exception as exc:
            direct_error = type(exc).__name__ + ": " + str(exc)

        # Fallback to Jina Reader if direct fetch failed or returned an empty/SPA shell (< 120 chars)
        if direct_error or len(parsed["text"]) < 120:
            md = self.read_page_markdown(clean_u, max_chars=cap)
            if md.get("ok") and len(str(md.get("markdown", ""))) >= 120:
                text = str(md["markdown"])
                return {
                    "ok": True,
                    "status": status or 200,
                    "title": parsed["title"],
                    "text": text[:cap],
                    "truncated": len(text) > cap,
                    "source": "jina_fallback",
                }
            if direct_error:
                return {"ok": False, "error": direct_error}

        text = parsed["text"]
        if not text:
            return {
                "ok": False,
                "error": "empty response body (page requires JS or login)",
            }

        return {
            "ok": True,
            "status": status,
            "title": parsed["title"],
            "text": text[:cap],
            "truncated": len(text) > cap,
        }

    def read_page_markdown(self, url: str, max_chars: int = 6000) -> dict[str, Any]:
        """Read any web page as clean Markdown via the Jina Reader service (r.jina.ai).

        :param url: full page address to convert, e.g. https://en.wikipedia.org/wiki/Quantum_computing
        :param max_chars: truncate returned markdown to this length (capped at 6000)
        :return: {"ok", "markdown", "truncated"} or {"ok": False, "error"}
        """
        try:
            clean_u = _normalize_url(url)
        except ValueError as exc:
            return {"ok": False, "error": f"URL invalid: {exc}"}

        cap = self._cap_chars(max_chars)
        endpoint = "https://r.jina.ai/" + clean_u
        headers: dict[str, str] = {"Accept": "text/plain"}
        api_key = str(getattr(self.valves, "jina_api_key", "") or "")
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        req = urllib.request.Request(endpoint, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self._timeout(None)) as resp:
                limit = int(getattr(self.valves, "max_bytes", 2000000))
                raw = resp.read(limit)
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    return {"ok": False, "error": "Jina Reader returned empty text"}
                return {
                    "ok": True,
                    "truncated": len(text) > cap,
                    "markdown": text[:cap],
                }
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}

    def _searxng_query(self, query: str, max_results: int) -> list[dict[str, str]]:
        base = str(
            getattr(self.valves, "searxng_url", "http://host.docker.internal:8888")
        ).rstrip("/")
        if not base:
            return []
        url = f"{base}/search?" + urllib.parse.urlencode({"q": query, "format": "json"})
        try:
            got = self._http_get(
                url, timeout=5, extra_headers={"Accept": "application/json"}
            )
            if got["status"] != 200:
                return []
            data = json.loads(str(got.get("text", "")))
            items = data.get("results", [])
            out: list[dict[str, str]] = []
            for r in items[:max_results]:
                out.append(
                    {
                        "title": str(r.get("title", "")).strip(),
                        "url": str(r.get("url", "")).strip(),
                        "snippet": str(r.get("content", "")).strip(),
                    }
                )
            return out
        except Exception:
            return []

    def _ddg_query(self, query: str, max_results: int) -> list[dict[str, str]]:
        search_url = "https://html.duckduckgo.com/html/?q=" + urllib.parse.quote_plus(
            query
        )
        if time.monotonic() < _DDG_COOLDOWN_UNTIL[0]:
            return []
        try:
            got = self._http_get(search_url)
        except Exception as exc:
            if getattr(exc, "code", None) in (202, 403, 429):
                _DDG_COOLDOWN_UNTIL[0] = time.monotonic() + 300
            return []
        if got.get("status") == 202:  # DDG's soft rate-limit
            _DDG_COOLDOWN_UNTIL[0] = time.monotonic() + 300
            return []
        body = str(got.get("text", ""))

        titles: list[dict[str, str]] = []
        snippets: list[str] = []
        for attrs_str, inner in re.findall(
            r"<a\s+([^>]*)>(.*?)</a>", body, flags=re.DOTALL
        ):
            cls_m = re.search(r'class="([^"]*)"', attrs_str)
            href_m = re.search(r'href="([^"]+)"', attrs_str)
            if not cls_m or not href_m:
                continue
            cls = cls_m.group(1)
            if "result__a" in cls:
                titles.append({"href": href_m.group(1), "inner": inner})
            elif "result__snippet" in cls:
                snippets.append(inner)

        results: list[dict[str, str]] = []
        for idx, item in enumerate(titles[:max_results]):
            href = html_lib.unescape(item["href"])
            if "uddg=" in href:
                parsed_qs = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
                href = parsed_qs.get("uddg", [href])[0]
            title = html_lib.unescape(re.sub(r"<[^>]+>", "", item["inner"])).strip()
            snippet = ""
            if idx < len(snippets):
                snippet = html_lib.unescape(
                    re.sub(r"<[^>]+>", "", snippets[idx])
                ).strip()
            results.append({"title": title, "url": href, "snippet": snippet})
        return results

    def _search_once(self, query: str, max_results: int) -> list[dict[str, str]]:
        res = self._searxng_query(query, max_results)
        if res:
            return res
        return self._ddg_query(query, max_results)

    def web_search_local(
        self, query: str, max_results: int = 5
    ) -> list[dict[str, str]] | dict[str, Any]:
        """Search the web via local SearXNG first, falling back to DuckDuckGo HTML and query relaxation.

        :param query: natural language search query (required)
        :param max_results: maximum number of results to return
        :return: list of {"title", "url", "snippet"} dicts; {"results": [], "note": ...} when the engines gave nothing
        """
        q = (query or "").strip()
        if not q:
            return {"results": [], "note": "query is required"}
        results = self._search_once(q, max_results)
        if results:
            return results

        # Relax strict search operators (site:, quotes) if the initial query returned nothing
        relaxed = re.sub(r"\bsite:([^\s]+)", r"\1", q)
        relaxed = relaxed.replace('"', "").strip()
        if relaxed and relaxed != q:
            results = self._search_once(relaxed, max_results)
            if results:
                return results
        return {"results": [], "note": RATE_LIMIT_NOTE}

    def get_json(self, url: str) -> dict[str, Any]:
        """Call a JSON REST API and return the parsed response data."""
        try:
            clean_u = _normalize_url(url)
        except ValueError as exc:
            return {"ok": False, "error": f"URL invalid: {exc}"}
        try:
            got = self._http_get(clean_u)
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}
        try:
            data = json.loads(str(got.get("text", "")))
            return {"ok": True, "status": got["status"], "data": data}
        except Exception as exc:
            return {
                "ok": False,
                "status": got["status"],
                "error": "invalid JSON: " + str(exc),
            }
