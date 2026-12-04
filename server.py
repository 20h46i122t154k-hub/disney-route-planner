#!/usr/bin/env python3
"""
Tokyo Disney Resort Real-Time Crowd & Smart Route Planner - Local Server & Live API Proxy
Zero-dependency Python 3 standard library HTTP server.
Serves static files and proxies live wait times from Queue-Times.com & ThemeParks.wiki v1.
"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
import urllib.request
import urllib.error
import json
import os
import socket
import threading
import time
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))

CACHE_TTL_SEC = 45
DEST_CACHE_TTL_SEC = 3600
REQUEST_TIMEOUT_SEC = 5

QUEUE_TIMES_URLS = {
    "tdl": "https://queue-times.com/parks/274/queue_times.json",
    "tds": "https://queue-times.com/parks/275/queue_times.json",
}

THEMEPARKS_DESTINATIONS_URL = "https://api.themeparks.wiki/v1/destinations"
THEMEPARKS_ENTITY_LIVE_URL = "https://api.themeparks.wiki/v1/entity/{entity_id}/live"

USER_AGENT = "DisneyRoutePlanner/1.0 (+https://localhost)"

_cache_lock = threading.Lock()
_live_cache = {}
_dest_cache = {"expires": 0.0, "ids": {}}


def _fetch_json(url: str, timeout: int = REQUEST_TIMEOUT_SEC):
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw)


def _resolve_themeparks_ids():
    now = time.time()
    with _cache_lock:
        if _dest_cache["ids"] and _dest_cache["expires"] > now:
            return dict(_dest_cache["ids"])

    data = _fetch_json(THEMEPARKS_DESTINATIONS_URL)
    ids = {}
    for dest in data.get("destinations", []):
        dest_name = (dest.get("name") or "").lower()
        slug = (dest.get("slug") or "").lower()
        if "tokyo disney" in dest_name or "tokyodisney" in slug:
            for park in dest.get("parks", []):
                p_name = (park.get("name") or "").lower()
                p_id = park.get("id")
                if not p_id:
                    continue
                if "disneyland" in p_name:
                    ids["tdl"] = p_id
                elif "disneysea" in p_name:
                    ids["tds"] = p_id

    if ids:
        with _cache_lock:
            _dest_cache["ids"] = dict(ids)
            _dest_cache["expires"] = now + DEST_CACHE_TTL_SEC
    return ids


def _fetch_queue_times(park: str):
    url = QUEUE_TIMES_URLS[park]
    data = _fetch_json(url)
    rides = []

    def add_ride(r):
        name = r.get("name")
        if not name:
            return
        is_open = bool(r.get("is_open", False))
        wait_val = r.get("wait_time")
        wait_time = int(wait_val) if isinstance(wait_val, (int, float)) else 0
        rides.append(
            {
                "name": name,
                "waitTime": max(0, wait_time),
                "isOpen": is_open,
                "status": "OPERATING" if is_open else "CLOSED",
                "lastUpdated": r.get("last_updated") or "",
            }
        )

    for land in data.get("lands", []):
        for ride in land.get("rides", []):
            add_ride(ride)
    for ride in data.get("rides", []):
        add_ride(ride)

    return rides


def _fetch_themeparks_wiki(park: str):
    ids = _resolve_themeparks_ids()
    entity_id = ids.get(park)
    if not entity_id:
        raise RuntimeError(f"ThemeParks.wiki entity ID not found for {park}")

    data = _fetch_json(THEMEPARKS_ENTITY_LIVE_URL.format(entity_id=entity_id))
    rides = []
    shows = []

    for item in data.get("liveData", []):
        entity_type = item.get("entityType")
        name = item.get("name")
        if not name:
            continue
        status = item.get("status") or "CLOSED"
        if entity_type == "ATTRACTION":
            queue = item.get("queue") or {}
            standby = queue.get("STANDBY") or {}
            wait_val = standby.get("waitTime")
            wait_time = int(wait_val) if isinstance(wait_val, (int, float)) else 0
            is_open = status == "OPERATING"
            rides.append(
                {
                    "name": name,
                    "waitTime": max(0, wait_time),
                    "isOpen": is_open,
                    "status": status,
                    "lastUpdated": item.get("lastUpdated") or "",
                }
            )
        elif entity_type == "SHOW":
            showtimes = []
            for st in item.get("showtimes", []):
                start_t = st.get("startTime")
                if start_t:
                    showtimes.append(start_t)
            if showtimes:
                shows.append({"name": name, "showtimes": showtimes})

    return rides, shows


def get_live_park_data(park: str):
    now = time.time()
    with _cache_lock:
        cached = _live_cache.get(park)
        if cached and cached["expires"] > now:
            return cached["payload"]

    rides = []
    shows = []
    sources = []
    errors = []

    try:
        rides = _fetch_queue_times(park)
        if rides:
            sources.append("Queue-Times.com")
    except Exception as exc:
        errors.append(f"Queue-Times: {exc}")

    # Secondary enrichment (shows + status) or fallback if Queue-Times failed/empty
    try:
        tp_rides, tp_shows = _fetch_themeparks_wiki(park)
        if tp_shows:
            shows = tp_shows
        if not rides and tp_rides:
            rides = tp_rides
            sources.append("ThemeParks.wiki")
        elif tp_rides:
            # Merge DOWN/REFURBISHMENT statuses if ThemeParks.wiki has richer status
            tp_status_by_name = {r["name"].lower(): r["status"] for r in tp_rides}
            for r in rides:
                st = tp_status_by_name.get(r["name"].lower())
                if st and st != "OPERATING" and not r["isOpen"]:
                    r["status"] = st
            sources.append("ThemeParks.wiki")
    except Exception as exc:
        errors.append(f"ThemeParks.wiki: {exc}")

    fetched_at = datetime.now(timezone.utc).isoformat()
    open_count = sum(1 for r in rides if r.get("isOpen"))

    if rides:
        payload = {
            "ok": True,
            "source": " + ".join(sources) if sources else "live",
            "park": park,
            "fetchedAt": fetched_at,
            "isParkOpen": open_count > 0,
            "openCount": open_count,
            "totalCount": len(rides),
            "rides": rides,
            "shows": shows,
            "error": None,
        }
        with _cache_lock:
            _live_cache[park] = {"expires": now + CACHE_TTL_SEC, "payload": payload}
        return payload

    payload = {
        "ok": False,
        "source": "fallback",
        "park": park,
        "fetchedAt": fetched_at,
        "isParkOpen": False,
        "openCount": 0,
        "totalCount": 0,
        "rides": [],
        "shows": [],
        "error": "; ".join(errors) if errors else "No live data available",
    }
    return payload


class DisneyRequestHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".webmanifest": "application/manifest+json; charset=utf-8",
        ".svg": "image/svg+xml; charset=utf-8",
        ".png": "image/png",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        if self.path.split("?", 1)[0] == "/sw.js":
            self.send_header("Service-Worker-Allowed", "/")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/live":
            params = parse_qs(parsed.query)
            park = (params.get("park", ["tdl"])[0] or "tdl").lower()
            if park not in QUEUE_TIMES_URLS:
                park = "tdl"
            payload = get_live_park_data(park)
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, format, *args):
        # Keep console logs tidy
        pass


def _get_lan_ip():
    """Return local Wi-Fi/LAN IPv4 address if available, else None."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    return None


def main():
    server = ThreadingHTTPServer((HOST, PORT), DisneyRequestHandler)
    lan_ip = _get_lan_ip()
    print("============================================================")
    print(" 東京ディズニーリゾート 混雑＆最適ルートプランナー (PWA対応)")
    print(f" PCブラウザ: http://localhost:{PORT}")
    if lan_ip:
        print(f" スマホ(同一Wi-Fi): http://{lan_ip}:{PORT}")
    print(" Ctrl+C でサーバーを停止します")
    print("============================================================")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nサーバーを停止しました。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
