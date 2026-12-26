"""Standalone mobile API. The executable only serves a disposable loopback workspace."""
from collections import deque
from functools import cache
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
from core import accounts, database, store, management
from core.store import Problem, require

PREFIX = "/mobile/v1"
SESSION_SECONDS = 8 * 3600
LOCAL_HOST = "127.0.0.1:8765"


def create_mobile_app(target, clock=time.time, *, https_host=None, face_engine=None, local_host=LOCAL_HOST):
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
    scans = {}  # Single-process development server. One scan per login, no images retained.
    scan_lock = threading.Lock()

    @cache
    def face_service():
        try:
            from core.faces import FaceService
            return FaceService(face_engine)
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            raise Problem("人脸模块不可用，请使用手动签到。", 503) from exc

    @app.before_request
    def guard():
        if https_host:
            require(request.is_secure and request.host == https_host, "请使用指定的 HTTPS 服务。", 403)
            require(request.endpoint not in ("enroll", "scan", "stop_scan", "match"),
                    "刷脸功能仅限本机联调。", 403)
        else:
            require(request.host == local_host and request.remote_addr == "127.0.0.1",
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
        if exc.code == 413:
            return {"error": "画面过大，请降低分辨率后重试。"}, 413
        return {"error": "请求无效或接口不存在。"}, exc.code

    def tx():
        return store.transaction(target, clock, owner=g.user)

    management.register(app, PREFIX, tx)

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
        with scan_lock:
            scans.pop(g.digest, None)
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

    def course_detail(db, cid):
        current = store.course(db, cid)
        ongoing = store.active(db, cid)
        return {**current, "roster": store.roster(db, cid), "active": ongoing["id"] if ongoing else None}

    @app.get(PREFIX + "/classes/<int:cid>")
    def roster(cid):
        with tx() as (db, _):
            return course_detail(db, cid)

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
            return {"course": cid, "detail": course_detail(db, cid)}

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
            return round_detail(db, rid, now)

    def round_detail(db, rid, now):
        data = store.detail(db, rid, now)
        data["canScan"] = data["ended"] is None and bool(store.has_features(db, data["course"]))
        return data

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
            return {**round_detail(db, rid, now), "changed": changed}

    @app.post(PREFIX + "/classes/<int:cid>/face")
    def enroll(cid):
        body = request.json
        number = store.field(body.get("number"), "学号", 32)
        name = body.get("name")
        with tx() as (db, _):
            store.check_enrollment(db, cid, number, name, missing_only=body.get("missingOnly") is True)
            if body.get("remove") is True:
                face_service().remove(db, cid, number)
                return {"success": True}
        require(body.get("consent") is True, "请先确认已获授权。")
        service = face_service()
        probe = service.extract(body.get("image"))
        with tx() as (db, _):
            store.check_enrollment(db, cid, number, name, missing_only=body.get("missingOnly") is True)
            service.register(db, cid, number, probe)
        return {"success": True}

    def scan_course(db, rid):
        current = store.info(db, rid)
        require(current["ended"] is None, "本场已结束，请返回查看报表。", 409)
        cid = current["course"]
        require(store.has_features(db, cid), "本班还没有人脸模板，请使用手动签到。", 409)
        return cid

    @app.post(PREFIX + "/rounds/<int:rid>/scan")
    def scan(rid):
        with tx() as (db, _):
            scan_course(db, rid)
        now = clock()
        with scan_lock:
            for key in [k for k, v in scans.items() if now - v["time"] >= 30]:
                del scans[key]
            sid = secrets.token_urlsafe(24)
            scans[g.digest] = dict(id=sid, rid=rid, time=now, seq=0, pending=None, busy=False)
        return {"scan": sid}

    @app.post(PREFIX + "/rounds/<int:rid>/stop")
    def stop_scan(rid):
        with scan_lock:
            state = scans.get(g.digest)
            if state and state["rid"] == rid and state["id"] == request.json.get("scan"):
                del scans[g.digest]
        return {"success": True}

    @app.post(PREFIX + "/rounds/<int:rid>/match")
    def match(rid):
        body = request.json
        seq = body.get("seq")
        entered = clock()
        with scan_lock:
            state = scans.get(g.digest)
            require(state and state["rid"] == rid and state["id"] == body.get("scan")
                    and entered - state["time"] < 30, "识别已中断，请重新开启。", 409)
            require(not state["busy"] and type(seq) is int and seq == state["seq"] + 1,
                    "画面重复或顺序错误，请重新开启。", 409)
            previous = state["pending"]
            # Consume the sequence even on a bad frame. A failed match breaks the pair.
            state.update(time=entered, seq=seq, pending=None, busy=True)
        try:
            with tx() as (db, _):
                scan_course(db, rid)
            service = face_service()
            image = body.get("image")
            probe = service.extract(image, for_attendance=True)
            fingerprint = sha256(image.encode("ascii")).digest()
            with scan_lock:
                require(scans.get(g.digest) is state, "摄像头已关闭。", 409)
                with tx() as (db, now):
                    require(db.execute("SELECT 1 FROM mobile_sessions WHERE digest=? AND expires>?",
                                       (g.digest, now)).fetchone(), "登录已过期，请重新登录。", 401)
                    cid = scan_course(db, rid)
                    number = service.identify(db, cid, probe)
                    student = store.student_mark(db, rid, number)
                    require(student, "不在本次签到名单内。", 409)
                    result = {"name": student["name"], "number": number}
                    if student["method"] != "absent":
                        return {**result, "status": "already"}
                    if (previous and previous[0] == number and previous[1] != fingerprint
                            and 0 <= clock() - previous[2] <= 4):
                        store.update_mark(db, rid, number, "face", now)
                        return {**result, "status": "signed"}
                    state["pending"] = (number, fingerprint, entered)
                    return {**result, "status": "pending"}
        finally:
            with scan_lock:
                state["busy"] = False

    return app


def roster_text(rows):
    return "\n".join(row["number"] + " " + row["name"] for row in rows)


@contextmanager
def dev_servers(api_port=8765, web_port=8766, *, face_engine=None):
    from app import create_app
    temp = WEB.parent / "work" / "tmp"
    temp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="mobile-", dir=temp) as folder:
        target = Path(folder) / "test.sqlite3"
        website = create_app(target, None, face_engine=face_engine)
        mobile = create_mobile_app(target, face_engine=face_engine, local_host=f"127.0.0.1:{api_port}")
        website.config["HOST_ONLY"] = f"127.0.0.1:{web_port}"
        with make_server("127.0.0.1", web_port, website) as web, \
                make_server("127.0.0.1", api_port, mobile) as api:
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
