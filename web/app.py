"""Local attendance web application. Start through Start-Web.cmd."""
import csv
from functools import cache
import io
import os
from pathlib import Path
import secrets
import sys
import tempfile
import time
from flask import Flask, request, session, render_template, redirect, Response
from werkzeug.serving import make_server
from werkzeug.exceptions import HTTPException
from itsdangerous import URLSafeTimedSerializer, BadData

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))
os.environ["OPENCV_OPENCL_RUNTIME"] = "disabled"
from core import accounts, database, store, management
from core.store import Problem, require, fmt

METHODS = {"absent":"未签到","manual":"手动签到","face":"刷脸签到","leave":"请假代签"}


def startup_password():
    # Avoid lookalikes in the terminal and browser. 54^14 gives over 80 bits.
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"
    return "".join(secrets.choice(alphabet) for _ in range(14))


def spreadsheet(value):
    raw = str(value)
    return "'" + raw if raw.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")) else raw


def export(data, scope, query):
    require(scope in ("all","present","absent"), "筛选条件无效。")
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(["场次","课程","班级","开始时间","结束时间","学号","姓名","状态","方式","签到时间"])
    for row in data["records"]:
        if query and not any(query in row[k].lower() for k in ("number","name")):
            continue
        present = row["method"] != "absent"
        if scope != "all" and present != (scope == "present"):
            continue
        writer.writerow([spreadsheet(v) for v in (
            data["id"],data["subject"],data["title"],fmt(data["started"]),fmt(data["ended"]),
            row["number"],row["name"],"已签到" if present else "未签到",METHODS[row["method"]],fmt(row["marked"]))])
    return Response(stream.getvalue().encode("utf-8-sig"), mimetype="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="attendance-{data["id"]}-{scope}.csv"'})


def create_app(path, password, clock=time.time, *, face_engine=None):
    local = not isinstance(path, database.Postgres) and password is not None
    store.initialize(path)
    app = Flask(__name__, root_path=str(BASE))
    app.config.update(SECRET_KEY=secrets.token_bytes(32), TRUSTED_HOSTS=["127.0.0.1"],
                      SESSION_COOKIE_NAME="roll_"+secrets.token_hex(6), SESSION_COOKIE_SAMESITE="Strict",
                      SESSION_COOKIE_HTTPONLY=True, MAX_CONTENT_LENGTH=1500000, HOST_ONLY="127.0.0.1")
    tokens = URLSafeTimedSerializer(app.secret_key, salt="face-confirm")
    app.jinja_env.globals.update(fmt=fmt, methods=METHODS)

    def tx():
        return store.transaction(path,clock,owner=session["user"])

    management.register(app, "/api", tx)

    @app.get("/api/classes/<int:cid>/summary.csv")
    def summary_csv(cid):
        with tx() as (db, _):
            report = management.report(db, cid, request.args)
        out = io.StringIO(newline="")
        writer = csv.writer(out)
        writer.writerow(["课程","班级","学号","姓名","应到","已签","刷脸","手动","请假","未签","签到率"])
        course = report["course"]
        for r in report["students"]:
            writer.writerow([spreadsheet(v) for v in (course["subject"], course["title"], r["number"],
                r["name"], r["total"], r["present"], r["face"], r["manual"], r["leave"], r["absent"],
                str(r["rate"]) + "%")])
        return Response(out.getvalue().encode("utf-8-sig"), mimetype="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="summary-{cid}.csv"'})

    @cache
    def face_service():
        # Class management, manual attendance and reports work without a model.
        try:
            from core.faces import FaceService
            return FaceService(face_engine)
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            raise Problem("人脸模块不可用，请使用手动签到。", 503) from exc

    @app.before_request
    def guard():
        require(request.host == app.config["HOST_ONLY"] and request.remote_addr == "127.0.0.1",
                "仅限本机访问。", 403)
        require(request.headers.get("Sec-Fetch-Site") in (None,"none","same-origin"), "请直接打开本机网址。", 403)
        if request.method not in ("GET","HEAD"):
            require(request.headers.get("Origin") == "http://"+request.host and request.is_json,
                    "请从当前页面操作。", 403)
            require(isinstance(request.get_json(),dict), "请求格式不正确。")
        if request.endpoint not in ("login","auth","register","static") and not session.get("user"):
            if request.path.startswith("/api/"):
                raise Problem("请重新登录。", 401)
            return redirect("/login")

    @app.after_request
    def protect(r):
        r.headers["Cache-Control"]="no-store"
        r.headers["X-Content-Type-Options"]="nosniff"
        r.headers["Referrer-Policy"]="no-referrer"
        camera = request.path in ("/students","/attend") and bool(session.get("user"))
        r.headers["Permissions-Policy"]="camera="+("(self)" if camera else "()")+", microphone=(), geolocation=()"
        r.headers["Content-Security-Policy"]=("default-src 'self'; script-src 'self'"+
            (" 'unsafe-inline'" if request.path=="/login" else "")+
            "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; "
            "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        return r

    @app.errorhandler(Problem)
    def bad(error):
        return {"success":False,"error":str(error)}, error.code

    @app.errorhandler(HTTPException)
    def invalid(error):
        return {"success":False,"error":"请求无效或页面不存在。"}, error.code

    @app.get("/login")
    def login():
        return render_template("login.html", local=local, registering=request.args.get("register")=="1")

    def signed_in(name):
        session.clear()
        session.update(user=name, name=name, nonce=secrets.token_hex(12))
        return {"success":True,"redirect":"/"}

    @app.post("/api/register")
    def register():
        name=accounts.username(request.json.get("username"))
        accounts.register(path, name, request.json.get("password"))
        return signed_in(name)

    @app.post("/api/login")
    def auth():
        name=accounts.username(request.json.get("username"))
        value=request.json.get("password")
        if local and name=="teacher":
            require(isinstance(value,str) and secrets.compare_digest(password.encode(),value.strip().encode()),
                    "请从当前网址对应的启动窗口复制本次密码。",401)
        else:
            accounts.authenticate(path, name, value)
        return signed_in(name)

    @app.get("/logout")
    def logout():
        session.clear()
        return redirect("/login")

    @app.get("/")
    @app.get("/students")
    @app.get("/attend")
    @app.get("/reports")
    def page():
        name = request.path[1:] or "dashboard"
        title = {"dashboard":"考勤首页","students":"班级与名单","attend":"课堂签到","reports":"考勤报表"}[name]
        with tx() as (db, now):
            courses = store.courses(db)
            cid = request.args.get("course",courses[0]["id"] if courses else None,type=int)
            selected = store.course(db,cid) if cid is not None else None
            roster = store.roster(db,cid) if selected else []
            rounds = store.history(db)
            today = [r for r in rounds if fmt(r["started"],"%Y-%m-%d")==fmt(now,"%Y-%m-%d")]
            rid = request.args.get("id",type=int)
            data = store.detail(db,rid,now) if rid and name in ("attend","reports") else None
            changes = store.changes(db,rid) if data else []
        return render_template("workspace.html", active_page=name, page_title=title, courses=courses, local=local,
                               course=selected, roster=roster, rounds=rounds, today=today, data=data, changes=changes)

    @app.post("/api/classes")
    def save():
        b=request.json
        cid=b.get("course")
        require(cid is None or type(cid) is int, "班级编号无效。")
        with tx() as (db, _):
            if cid is not None and "previous" in b:
                previous = "\n".join(r["number"]+" "+r["name"] for r in store.roster(db,cid))
                require(previous == b["previous"], "名单已变化，请刷新后重试。", 409)
            cid=store.save_roster(db,b.get("subject"),b.get("title"),b.get("roster"),cid)
        return {"course":cid}

    @app.post("/api/rounds")
    def begin():
        cid=request.json.get("course")
        require(type(cid) is int,"请选择班级。")
        with tx() as (db, now):
            rid=store.start(db,cid,request.json.get("minutes"),now)
        return {"id":rid}

    @app.get("/api/rounds/<int:rid>")
    def summary(rid):
        with tx() as (db,now):
            return store.detail(db,rid,now)

    @app.get("/api/rounds/<int:rid>/export")
    def download(rid):
        with tx() as (db,now):
            return export(store.detail(db,rid,now),request.args.get("scope","all"),request.args.get("q","").strip().lower())

    @app.post("/api/rounds/<int:rid>/end")
    def finish(rid):
        with tx() as (db,now):
            store.end(db,rid,now)
            return store.detail(db,rid,now)

    @app.post("/api/rounds/<int:rid>/delete")
    def delete_round(rid):
        require(request.json.get("confirm") is True, "请先确认删除该场签到。")
        with tx() as (db,_):
            store.delete_round(db,rid)
        return {"deleted":rid}

    @app.post("/api/rounds/<int:rid>/mark")
    @app.post("/api/rounds/<int:rid>/correct")
    def mark(rid):
        b=request.json
        number=store.field(b.get("number"),"学号",32)
        method=b.get("method")
        correction=request.path.endswith("/correct")
        require(isinstance(method,str) and method in METHODS,"签到方式无效。")
        if method=="face":
            try:
                token=tokens.loads(b.get("token") or "",max_age=20)
            except (BadData,TypeError,AttributeError):
                raise Problem("识别结果过期，请重新拍摄。",409)
            require(not correction and token==[session["nonce"],rid,number],"识别结果不匹配。",409)
        with tx() as (db,now):
            changed=store.update_mark(db,rid,number,method,now,b.get("note"),correction)
            return {**store.detail(db,rid,now),"changed":changed}

    @app.post("/api/classes/<int:cid>/face")
    def enroll(cid):
        b=request.json
        number=store.field(b.get("number"),"学号",32)
        remove=b.get("remove") is True
        require(remove or b.get("consent") is True,"请先确认已获授权。")
        with tx() as (db,_):
            store.check_enrollment(db,cid,number,b.get("name"),missing_only=b.get("missingOnly") is True)
        faces=face_service()
        probe=None if remove else faces.extract(b.get("image"))
        with tx() as (db,_):
            store.check_enrollment(db,cid,number,b.get("name"),missing_only=b.get("missingOnly") is True)
            if remove:
                faces.remove(db,cid,number)
            else:
                faces.register(db,cid,number,probe)
        return {"success":True}

    @app.post("/api/rounds/<int:rid>/match")
    def match(rid):
        continuous=request.json.get("continuous") is True
        with tx() as (db,_):
            current=store.info(db,rid)
            require(current["ended"] is None,"本场已结束。",409)
            if continuous:
                enrolled=store.has_features(db,current["course"])
                require(enrolled,"本班还没有人脸模板，请使用手动签到。",409)
        faces=face_service()
        probe=faces.extract(request.json.get("image"),for_attendance=True)
        with tx() as (db,_):
            current=store.info(db,rid)
            require(current["ended"] is None,"本场已结束。",409)
            number=faces.identify(db,current["course"],probe)
            student=store.student_mark(db,rid,number)
            require(student,"不在本次签到名单内。",409)
            if continuous and student["method"]!="absent":
                return {"alreadySigned":True,"name":student["name"]}
            require(student["method"]=="absent","该学生已签到，无需重复操作。",409)
            return {"number":number,"name":student["name"],"token":tokens.dumps([session["nonce"],rid,number])}

    return app


if __name__=="__main__":
    path=BASE/"data"/"attendance.sqlite3"
    checking = sys.argv[1:] == ["--check-ui"]
    if checking:
        path=Path(tempfile.mkdtemp(prefix="web-test-",dir=BASE.parent/"work"/"tmp"))/"test.sqlite3"
    elif sys.argv[1:] == ["--postgres"]:
        path=database.Postgres(os.environ.get("ATTENDANCE_POSTGRES_DSN",""))
    elif sys.argv[1:]:
        raise SystemExit("可选启动参数为 --check-ui 或 --postgres。")
    password=None if isinstance(path,database.Postgres) else startup_password()
    app=create_app(path,password)
    with make_server("127.0.0.1",0,app,threaded=False) as server:
        host=f"127.0.0.1:{server.server_port}"
        app.config["HOST_ONLY"]=host
        server.timeout=1
        print(f"\n课堂考勤 · 本机开发版\n打开 http://{host}/login\n可直接注册个人账号，已有账号用自己的密码登录。")
        if password:
            print(f"原本机账号 teacher（查看原有记录）\n本次密码 {password}")
        print("临时界面测试库" if checking else ("SQLite · web/data" if password else "PostgreSQL 测试库"))
        print("请使用测试名单。按 Ctrl+C 退出。",flush=True)
        next_expiry_check=0
        try:
            while True:
                server.handle_request()
                if time.monotonic() >= next_expiry_check:
                    with database.transaction(path) as db:
                        store.expire(db, int(time.time()))
                    next_expiry_check=time.monotonic()+1
        except KeyboardInterrupt:
            print("服务已关闭。")
