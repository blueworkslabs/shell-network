"""Exercise the installed command against synthetic T3 and user service interfaces."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlencode

SCOPE = "orchestration:read orchestration:operate settings:write source-control:write"


class OAuth(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/oauth/mcp/register":
            reply = {"client_id": "client"}
        elif self.path == "/oauth/mcp/decision":
            auth = json.loads(body)["authorization"]
            reply = {"redirectTo": auth["redirect_uri"] + "?" + urlencode(
                {"state": auth["state"], "code": "sample"})}
        elif self.path == "/oauth/mcp/token":
            reply = {"access_token": "private-fixture", "expires_in": 2592000,
                     "scope": self.server.scope}
        else:
            return self.send_error(404)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(reply).encode())


class Renewal(unittest.TestCase):
    def test_bad_grant_preserves_batch_then_reload_is_retried_without_reissue(self):
        with tempfile.TemporaryDirectory() as work, HTTPServer(("127.0.0.1", 0), OAuth) as server:
            root = Path(work)
            (root / "userdata").mkdir()
            db = sqlite3.connect(root / "userdata/statev2.sqlite")
            db.execute("CREATE TABLE auth_sessions(session_id, scopes, expires_at, revoked_at)")
            files = root / "secrets"
            files.mkdir(mode=0o700)
            for name, scopes in [("ws-session", ["orchestration:read"]),
                                 ("watchdog-operate", ["orchestration:read", "orchestration:operate"]),
                                 ("approval-one", ["orchestration:operate"])]:
                db.execute("INSERT INTO auth_sessions VALUES (?,?,?,NULL)",
                           (name, json.dumps(scopes), "2020-01-01T00:00:00Z"))
                db.execute("INSERT INTO auth_sessions VALUES (?,?,?,NULL)",
                           ("shell-network-" + name, json.dumps(scopes), "2099-01-01T00:00:00Z"))
                (files / (name + ".json")).write_text(json.dumps(dict(
                    token="old", sessionId=name, scopes=scopes, expiresAt="2020-01-01T00:00:00Z")))
            (files / "mcp-token.json").write_text(json.dumps(dict(
                access="full-access", access_token="old", scope=SCOPE, expires_at_ms=1)))
            for path in files.iterdir():
                path.chmod(0o600)
            cli = root / "t3"
            cli.write_text("""#!/usr/bin/env python3
import json, os, sys
args = sys.argv
with open('issues', 'a') as log:
    print('issued', file=log)
if 'shell-network-approval-one' in args and os.path.exists('bad-approval'):
    args.extend(['--scope', 'terminal:operate'])
print(json.dumps(dict(credential='private-fixture', token='private-fixture',
    sessionId=args[args.index('--label')+1], expiresAt='2099-01-01T00:00:00Z',
    scopes=[args[i+1] for i,v in enumerate(args) if v=='--scope'])))
""")
            cli.chmod(0o700)
            ctl = root / "systemctl"
            ctl.write_text('#!/bin/sh\necho "$@" >> reloads\ntest -f ready\n')
            ctl.chmod(0o700)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)

            def run(action, success):
                result = subprocess.run([Path(__file__).resolve().with_name("sn-auth"), action,
                                         "--base", root, "--secrets", files, "--bridge", "one",
                                         "--approval", "one", "--origin", f"http://127.0.0.1:{server.server_port}"],
                                        cwd=root, env=dict(os.environ, PATH=work + ":" + os.environ["PATH"]),
                                        capture_output=True, timeout=10)
                self.assertNotIn(b"private-fixture", result.stdout + result.stderr)
                self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)

            db.commit()
            before = {p: p.read_bytes() for p in files.iterdir()}
            run("status", True)
            self.assertFalse((root / "issues").exists())
            db.execute("UPDATE auth_sessions SET revoked_at=1 WHERE session_id='approval-one'")
            db.commit()
            server.scope = SCOPE
            run("renew", False)
            self.assertFalse((root / "issues").exists(), "must not reissue revoked grants")
            db.execute("UPDATE auth_sessions SET revoked_at=NULL")
            db.commit()
            db.close()
            server.scope = SCOPE + " terminal:operate"
            run("renew", False)
            self.assertEqual(before, {p: p.read_bytes() for p in files.iterdir()})
            self.assertFalse((root / "reloads").exists())
            server.scope = SCOPE
            bad = root / "bad-approval"
            bad.touch()
            run("renew", False)
            self.assertEqual(before, {p: p.read_bytes() for p in files.iterdir()})
            self.assertFalse((root / "reloads").exists())
            bad.unlink()
            run("renew", False)  # service manager unavailable after replacement
            for path in before:
                self.assertIn(b"private-fixture", path.read_bytes())
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            issued = (root / "issues").read_bytes()
            (root / "ready").touch()
            run("renew", True)
            run("renew", True)
            self.assertEqual((root / "issues").read_bytes(), issued)
            self.assertEqual((root / "reloads").read_text().splitlines(),
                             ["--user try-restart t3-one-bridge.service t3-watchdog.service"] * 2)


if __name__ == "__main__":
    unittest.main()
