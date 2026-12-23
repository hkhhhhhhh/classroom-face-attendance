"""Standalone mobile API. The executable only serves a disposable loopback workspace."""
from collections import deque
from hashlib import sha256
from pathlib import Path
import re
import secrets
import sys
import tempfile
import threading
import time
from contextlib import contextmanager

from flask import Flask, g, request
from werkzeug.exceptions import HTTPException
from werkzeug.serving import make_server

WEB = Path(__file__).resolve().parent
sys.path.insert(0, str(WEB))
from core import accounts, database, store
from core.store import Problem, require

PREFIX = "/mobile/v1"
SESSION_SECONDS = 8 * 3600
LOCAL_HOST = "127.0.0.1:8765"


def create_mobile_app(target, clock=time.time, *, https_host=None):
    """Use an explicit trusted host for HTTPS. Never infer it from forwarded headers."""
    database.initialize(target)
    with database.transaction(target) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS mobile_sessions(
            digest TEXT PRIMARY KEY, username TEXT NOT NULL REFERENCES accounts(username),
            expires BIGINT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS mobile_expiry ON mobile_sessions(expires)")
    app = Flask(__name__, static_folder=None)
    app.config.update(MAX_CONTENT_LENGTH=512000)
    attempts = deque()
    lock = threading.Lock()

    @app.before_request
    def guard():
        if https_host:
            require(request.is_secure and request.host == https_host, "请使用指定的 HTTPS 服务。", 403)
        else:
            require(request.host == LOCAL_HOST and request.remote_addr == "127.0.0.1",
                    "仅限本机联调。", 403)
        if request.endpoint in (None, "health"):
            return
        for value in request.view_args.values():
            require(0 < value <= 2147483647, "编号无效。")
        if request.method == "POST":
            require(request.is_json and isinstance(request.get_json(), dict), "请提交 JSON 对象。")
        if request.endpoint in ("login", "register"):
            require(request.method == "POST", "请求方式无效。", 405)
            # Local process limit. A shared gateway limit is still required for deployment.
            now = clock()
            with lock:
                while attempts and attempts[0][0] <= now - 60:
                    attempts.popleft()
                require(sum(ip == request.remote_addr for _, ip in attempts) < 12,
                        "尝试过于频繁，请稍后再试。", 429)
                attempts.append((now, request.remote_addr))
            return
        match = re.fullmatch(r"Bearer ([A-Za-z0-9_-]{43})", request.headers.get("Authorization", ""))
        require(match, "请重新登录。", 401)
        g.digest = sha256(match.group(1).encode()).hexdigest()
        with database.transaction(target) as db:
            row = db.execute("SELECT username FROM mobile_sessions WHERE digest=? AND expires>?",
                             (g.digest, int(clock()))).fetchone()
        require(row, "登录已过期，请重新登录。", 401)
        g.user = row["username"]

    @app.after_request
    def protect(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.errorhandler(Problem)
    def error(exc):
        return {"error": str(exc)}, exc.code

    @app.errorhandler(HTTPException)
    def invalid(exc):
        return {"error": "请求无效或接口不存在。"}, exc.code

    def tx():
        return store.transaction(target, clock, owner=g.user)

    def sign_in(action):
        name = accounts.username(request.json.get("username"))
        action(target, name, request.json.get("password"))
        token = secrets.token_urlsafe(32)
        now = int(clock())
        expires = now + SESSION_SECONDS
        with database.transaction(target) as db:
            db.execute("DELETE FROM mobile_sessions WHERE expires<=?", (now,))
            db.execute("INSERT INTO mobile_sessions(digest,username,expires) VALUES(?,?,?)",
                       (sha256(token.encode()).hexdigest(), name, expires))
        return {"username": name, "token": token, "expires": expires}

    @app.get(PREFIX + "/health")
    def health():
        return {"service": "attendance-mobile-v1"}

    @app.post(PREFIX + "/register")
    def register():
        return sign_in(accounts.register)

    @app.post(PREFIX + "/login")
    def login():
        return sign_in(accounts.authenticate)

    @app.post(PREFIX + "/logout")
    def logout():
        with database.transaction(target) as db:
            db.execute("DELETE FROM mobile_sessions WHERE digest=?", (g.digest,))
        return {"success": True}

    @app.get(PREFIX + "/dashboard")
    def dashboard():
        with tx() as (db, now):
            classes = store.courses(db)
            rounds = store.history(db)
            today = [r for r in rounds if store.fmt(r["started"], "%Y-%m-%d") == store.fmt(now, "%Y-%m-%d")]
            return {"username": g.user, "today": len(today), "present": sum(r["present"] for r in today),
                    "classes": len(classes), "active": [r for r in rounds if r["ended"] is None]}

    @app.get(PREFIX + "/classes")
    def classes():
        with tx() as (db, _):
            return {"classes": store.courses(db)}

    @app.get(PREFIX + "/classes/<int:cid>")
    def roster(cid):
        with tx() as (db, _):
            current = store.course(db, cid)
            ongoing = store.active(db, cid)
            return {**current, "roster": store.roster(db, cid), "active": ongoing["id"] if ongoing else None}

    @app.post(PREFIX + "/classes")
    def save():
        body = request.json
        cid = body.get("course")
        require(cid is None or type(cid) is int and 0 < cid <= 2147483647, "班级编号无效。")
        with tx() as (db, _):
            if cid is not None:
                # Reject stale edits before replacing a roster and its linked templates.
                current = store.roster(db, cid)
                require(body.get("previous") == roster_text(current), "名单已变化，请重新打开班级。", 409)
            cid = store.save_roster(db, body.get("subject"), body.get("title"), body.get("roster"), cid)
            return {"course": cid}

    @app.get(PREFIX + "/rounds")
    def history():
        with tx() as (db, _):
            return {"rounds": store.history(db)}

    @app.post(PREFIX + "/rounds")
    def start():
        cid = request.json.get("course")
        require(type(cid) is int and 0 < cid <= 2147483647, "请选择班级。")
        with tx() as (db, now):
            return {"id": store.start(db, cid, request.json.get("minutes"), now)}

    @app.get(PREFIX + "/rounds/<int:rid>")
    def detail(rid):
        with tx() as (db, now):
            return store.detail(db, rid, now)

    @app.post(PREFIX + "/rounds/<int:rid>/end")
    def end(rid):
        with tx() as (db, now):
            store.end(db, rid, now)
            return store.detail(db, rid, now)

    @app.post(PREFIX + "/rounds/<int:rid>/mark")
    @app.post(PREFIX + "/rounds/<int:rid>/correct")
    def mark(rid):
        body = request.json
        method = body.get("method")
        require(method in ("manual", "leave", "absent"), "请选择手动签到、请假代签或撤销。")
        number = store.field(body.get("number"), "学号", 32)
        with tx() as (db, now):
            changed = store.update_mark(db, rid, number, method, now, body.get("note"),
                                        correction=request.path.endswith("/correct"))
            return {**store.detail(db, rid, now), "changed": changed}

    return app


def roster_text(rows):
    return "\n".join(row["number"] + " " + row["name"] for row in rows)


@contextmanager
def dev_servers():
    from app import create_app
    temp = WEB.parent / "work" / "tmp"
    temp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="mobile-", dir=temp) as folder:
        target = Path(folder) / "test.sqlite3"
        website = create_app(target, None)
        website.config["HOST_ONLY"] = "127.0.0.1:8766"
        with make_server("127.0.0.1", 8766, website) as web, \
                make_server("127.0.0.1", 8765, create_mobile_app(target)) as api:
            workers = [threading.Thread(target=s.serve_forever, daemon=True) for s in (web, api)]
            for worker in workers:
                worker.start()
            try:
                yield
            finally:
                api.shutdown()
                web.shutdown()
                for worker in workers:
                    worker.join()


if __name__ == "__main__":
    if sys.argv[1:] != ["--dev"]:
        raise SystemExit("本机临时联调请使用 --dev。")
    with dev_servers():
        print("每次启动使用新临时库，仅用虚构数据。\n网页 http://127.0.0.1:8766/login"
              "\n小程序 http://127.0.0.1:8765/mobile/v1\n按 Ctrl+C 退出。", flush=True)
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            pass
