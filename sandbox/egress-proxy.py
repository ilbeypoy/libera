#!/usr/bin/env python3
"""
Allowlist egress proxy for the sandbox network (fail-closed).

Runs in a small container that is dual-homed: it sits on the INTERNAL docker
network `lb-sandbox-net` (the sandbox's only link — that network has no route to
the internet) and on a normal bridge (which does). So the ONLY way a sandbox can
reach the outside world is by speaking HTTP-proxy to us, and we forward a request
ONLY if its host is on the allowlist. Anything else is refused. Because the
sandbox network is --internal, code that ignores HTTP(S)_PROXY and tries a raw
connection simply has no route out — the allowlist can't be bypassed.

Supports HTTPS via CONNECT tunnelling and plain absolute-form HTTP. Stdlib only.

Env:
  ALLOW  comma-separated host suffixes, e.g. "eodhd.com,www.eodhd.com"
  PORT   listen port (default 8899)
"""
import os
import select
import socket
import sys
import threading
from urllib.parse import urlsplit

ALLOW = [h.strip().lower() for h in os.environ.get("ALLOW", "").split(",") if h.strip()]
PORT = int(os.environ.get("PORT", "8899"))
BUFSIZE = 65536


def log(*a):
    print("[egress]", *a, file=sys.stderr, flush=True)


def host_allowed(host: str) -> bool:
    host = (host or "").lower().split(":")[0]
    # exact host or a subdomain of an allowed suffix
    return any(host == a or host.endswith("." + a) for a in ALLOW)


def recv_headers(conn) -> bytes:
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(BUFSIZE)
        if not chunk:
            break
        data += chunk
        if len(data) > 1 << 20:  # 1MB header cap
            break
    return data


def pipe(a, b):
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 60)
            if not r:
                break
            for s in r:
                other = b if s is a else a
                buf = s.recv(BUFSIZE)
                if not buf:
                    return
                other.sendall(buf)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.close()
            except OSError:
                pass


def refuse(conn, code=403, msg="Forbidden by egress allowlist"):
    try:
        conn.sendall(f"HTTP/1.1 {code} {msg}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    except OSError:
        pass
    conn.close()


def handle(conn):
    try:
        conn.settimeout(30)
        head = recv_headers(conn)
        if not head:
            conn.close()
            return
        line = head.split(b"\r\n", 1)[0].decode("latin1", "replace")
        parts = line.split(" ")
        if len(parts) < 3:
            return refuse(conn, 400, "Bad Request")
        method, target = parts[0], parts[1]

        if method.upper() == "CONNECT":
            host, _, port = target.partition(":")
            port = int(port or 443)
            if not host_allowed(host):
                log("DENY CONNECT", host)
                return refuse(conn)
            try:
                upstream = socket.create_connection((host, port), timeout=15)
            except OSError as e:
                log("upstream fail", host, e)
                return refuse(conn, 502, "Bad Gateway")
            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            log("ALLOW CONNECT", host)
            pipe(conn, upstream)
            return

        # Plain HTTP, absolute-form target (http://host/path)
        sp = urlsplit(target)
        host = sp.hostname or ""
        port = sp.port or 80
        if not sp.scheme or not host or not host_allowed(host):
            log("DENY", method, host)
            return refuse(conn)
        try:
            upstream = socket.create_connection((host, port), timeout=15)
        except OSError:
            return refuse(conn, 502, "Bad Gateway")
        # rewrite request-line to origin-form and forward the original headers/body
        path = sp.path or "/"
        if sp.query:
            path += "?" + sp.query
        rest = head.split(b"\r\n", 1)[1]
        upstream.sendall(f"{method} {path} HTTP/1.1\r\n".encode("latin1") + rest)
        log("ALLOW", method, host)
        pipe(conn, upstream)
    except Exception as e:  # noqa: BLE001 — proxy must never crash on one bad client
        log("handler error", e)
        try:
            conn.close()
        except OSError:
            pass


def main():
    if not ALLOW:
        log("WARNING: ALLOW is empty — all egress will be refused (fail-closed)")
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", PORT))
    srv.listen(128)
    log(f"listening on :{PORT}  allow={ALLOW}")
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
