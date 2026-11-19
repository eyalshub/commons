"""
Web Reach - outbound HTTP toolkit for the assistant.

Capabilities:
- test_network:        probe whether this server has outbound internet access
- fetch_url:           fetch any page and return readable text (HTML stripped)
- read_page_markdown:  read any page as clean Markdown via Jina Reader (r.jina.ai)
- search_web:          search the web via the DuckDuckGo HTML endpoint
- get_json:            call a JSON REST API and return parsed data

Uses only the Python standard library. No secrets embedded; put an optional
Jina API key into the tool Valves, never in chat.
"""

import html as html_lib
import json
import re
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from typing import Any, Dict, List, Union


class _TextExtractor(HTMLParser):
    """Extracts readable text and the title from an HTML document."""

    _SKIP = {"script", "style", "noscript", "svg", "iframe", "canvas"}
    _BLOCK = {
        "p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6",
        "section", "article", "header", "footer", "blockquote", "pre",
        "table", "ul", "ol", "dl", "hr",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._chunks: List[str] = []
        self._title: List[str] = []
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

    def result(self) -> Dict[str, str]:
        text = "".join(self._chunks)
        text = re.sub(r"[ \t]+", " ", text)
        text = re.sub(r"\n\s*\n+", "\n\n", text)
        return {"title": " ".join(self._title).strip(), "text": text.strip()}


class Tools:
    """Toolkit giving the assistant outbound HTTP capabilities (fetch, search, JSON APIs)."""

    class Valves:
        """Configuration knobs; set an optional Jina API key via tool settings, never in chat."""

        jina_api_key: str = ""
        timeout_seconds: int = 20
        max_bytes: int = 2000000

    def __init__(self) -> None:
        self.valves = self.Valves()

    # ---------- internals ----------

    def _timeout(self, override: Union[int, None]) -> int:
        """Resolve the request timeout from an explicit override or the Valves default."""
        if override is not None:
            return int(override)
        return int(getattr(self.valves, "timeout_seconds", 20))

    def _http_get(self, url: str, timeout: Union[int, None] = None) -> Dict[str, Any]:
        """GET a URL and return {status, content_type, text}; raises on network/HTTP errors."""
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/124.0.0.0 Safari/537.36"
                ),
                "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9,he;q=0.8",
            },
        )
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

    def test_network(self) -> Dict[str, Dict[str, Any]]:
        """Probe several public endpoints and report whether this server has outbound internet access.

        Returns a mapping of probe name -> {"ok": bool, "status"|"error": str, "content_type": str}.
        Call this first to learn which capabilities actually work in this environment.
        """
        probes: Dict[str, str] = {
            "example.com": "https://example.com",
            "github_api": "https://api.github.com",
            "wikipedia": "https://en.wikipedia.org/wiki/Internet",
            "jina_reader": "https://r.jina.ai/https://example.com",
            "duckduckgo_html": "https://html.duckduckgo.com/html/?q=test",
        }
        report: Dict[str, Dict[str, Any]] = {}
        for name, url in probes.items():
            try:
                got = self._http_get(url, timeout=12)
                report[name] = {
                    "ok": True,
                    "status": got["status"],
                    "content_type": str(got["content_type"])[:60],
                }
            except Exception as exc:
                report[name] = {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}
        return report

    def fetch_url(self, url: str, max_chars: int = 8000) -> Dict[str, Any]:
        """Fetch any web page and return its readable text (HTML stripped) and page title.

        :param url: full page address, e.g. https://news.ycombinator.com
        :param max_chars: truncate the returned text to this length
        :return: {"ok", "status", "title", "text", "truncated"} or {"ok": False, "error"}
        """
        try:
            got = self._http_get(url)
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}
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
        text = parsed["text"]
        return {
            "ok": True,
            "status": got["status"],
            "title": parsed["title"],
            "text": text[:max_chars],
            "truncated": len(text) > max_chars,
        }

    def read_page_markdown(self, url: str, max_chars: int = 8000) -> Dict[str, Any]:
        """Read any web page as clean Markdown via the free Jina Reader service (r.jina.ai).

        :param url: full page address to convert, e.g. https://en.wikipedia.org/wiki/Quantum_computing
        :param max_chars: truncate returned markdown to this length
        :return: {"ok", "markdown", "truncated"} or {"ok": False, "error"}
        """
        endpoint = "https://r.jina.ai/" + url
        headers: Dict[str, str] = {"Accept": "text/plain"}
        api_key = str(getattr(self.valves, "jina_api_key", "") or "")
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        req = urllib.request.Request(endpoint, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self._timeout(None)) as resp:
                limit = int(getattr(self.valves, "max_bytes", 2000000))
                raw = resp.read(limit)
                text = raw.decode("utf-8", errors="replace")
                return {
                    "ok": True,
                    "truncated": len(text) > max_chars,
                    "markdown": text[:max_chars],
                }
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}

    def search_web(self, query: str, max_results: int = 5) -> List[Dict[str, str]]:
        """Search the web using the DuckDuckGo HTML endpoint.

        :param query: natural language search query
        :param max_results: maximum number of results to return
        :return: list of {"title", "url", "snippet"} dicts (empty list on failure)
        """
        search_url = "https://html.duckduckgo.com/html/?q=" + urllib.parse.quote_plus(query)
        try:
            got = self._http_get(search_url)
        except Exception:
            return []
        body = str(got.get("text", ""))

        titles: List[Dict[str, str]] = []
        snippets: List[str] = []
        for attrs_str, inner in re.findall(r"<a\s+([^>]*)>(.*?)</a>", body, flags=re.S):
            cls_m = re.search(r'class="([^"]*)"', attrs_str)
            href_m = re.search(r'href="([^"]+)"', attrs_str)
            if not cls_m or not href_m:
                continue
            cls = cls_m.group(1)
            if "result__a" in cls:
                titles.append({"href": href_m.group(1), "inner": inner})
            elif "result__snippet" in cls:
                snippets.append(inner)

        results: List[Dict[str, str]] = []
        for idx, item in enumerate(titles[:max_results]):
            href = html_lib.unescape(item["href"])
            if "uddg=" in href:
                parsed_qs = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
                href = parsed_qs.get("uddg", [href])[0]
            title = html_lib.unescape(re.sub(r"<[^>]+>", "", item["inner"])).strip()
            snippet = ""
            if idx < len(snippets):
                snippet = html_lib.unescape(re.sub(r"<[^>]+>", "", snippets[idx])).strip()
            results.append({"title": title, "url": href, "snippet": snippet})
        return results

    def get_json(self, url: str) -> Dict[str, Any]:
        """Call a JSON REST API and return the parsed response data.

        :param url: endpoint that returns JSON, e.g. https://api.github.com/repos/python/cpython
        :return: {"ok", "status", "data"} or {"ok": False, "error"}
        """
        try:
            got = self._http_get(url)
        except Exception as exc:
            return {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}
        try:
            data = json.loads(str(got.get("text", "")))
            return {"ok": True, "status": got["status"], "data": data}
        except Exception as exc:
            return {"ok": False, "status": got["status"], "error": "invalid JSON: " + str(exc)}
