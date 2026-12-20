"""Teacher-only local web application. Start through Start-Web.cmd."""
import csv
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
from core import store
from core.store import Problem, require, fmt

METHODS = {"absent":"未签到","manual":"手动签到","face":"刷脸签到","leave":"请假代签"}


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


def create_app(path, password, clock=time.time):
    store.initialize(path)
    app = Flask(__name__, root_path=str(BASE))
    app.config.update(SECRET_KEY=secrets.token_bytes(32), TRUSTED_HOSTS=["127.0.0.1"],
                      SESSION_COOKIE_NAME="roll_"+secrets.token_hex(6), SESSION_COOKIE_SAMESITE="Strict",
                      SESSION_COOKIE_HTTPONLY=True, MAX_CONTENT_LENGTH=1500000, HOST_ONLY="127.0.0.1")
    tokens = URLSafeTimedSerializer(app.secret_key, salt="face-confirm")
    app.jinja_env.globals.update(fmt=fmt, methods=METHODS)

    def tx():
        return store.transaction(path,clock)

    @app.before_request
    def guard():
        require(request.host == app.config["HOST_ONLY"] and request.remote_addr == "127.0.0.1",
                "仅限本机访问。", 403)
        require(request.headers.get("Sec-Fetch-Site") in (None,"none","same-origin"), "请直接打开本机网址。", 403)
        if request.method not in ("GET","HEAD"):
            require(request.headers.get("Origin") == "http://"+request.host and request.is_json,
                    "请从当前页面操作。", 403)
            require(isinstance(request.get_json(),dict), "请求格式不正确。")
        if request.endpoint not in ("login","auth","static") and session.get("role") != "teacher":
            if request.path.startswith("/api/"):
                raise Problem("请重新登录。", 401)
            return redirect("/login")

    @app.after_request
    def protect(r):
        r.headers["Cache-Control"]="no-store"
        r.headers["X-Content-Type-Options"]="nosniff"
        r.headers["Referrer-Policy"]="no-referrer"
        camera = request.path in ("/students","/attend") and session.get("role")=="teacher"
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
        return render_template("login.html")

    @app.post("/api/login")
    def auth():
        body=request.json
        value=body.get("password")
        require(body.get("username")=="teacher" and body.get("role")=="teacher" and
                isinstance(value,str) and secrets.compare_digest(password.encode(),value.encode()),
                "登录失败，请使用本次启动窗口中的密码。",401)
        session.clear()
        session.update(role="teacher",user="teacher",name="授课教师",nonce=secrets.token_hex(12))
        return {"success":True,"redirect":"/"}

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
            courses = [dict(r) for r in db.execute("""SELECT c.*,count(s.number) AS size,
                count(s.feature) AS enrolled,(SELECT id FROM rounds WHERE course=c.id AND ended IS NULL) AS active
                FROM courses c LEFT JOIN roster s ON s.course=c.id GROUP BY c.id ORDER BY c.id DESC""")]
            cid = request.args.get("course",courses[0]["id"],type=int)
            selected = store.course(db,cid)
            roster = [dict(r) for r in db.execute("""SELECT number,name,feature IS NOT NULL AS enrolled
                       FROM roster WHERE course=? ORDER BY number""",(cid,))]
            rounds = store.history(db)
            today = [r for r in rounds if fmt(r["started"],"%Y-%m-%d")==fmt(now,"%Y-%m-%d")]
            rid = request.args.get("id",type=int)
            data = store.detail(db,rid,now) if rid and name in ("attend","reports") else None
            changes = []
            if data:
                changes = [dict(r) for r in db.execute("SELECT * FROM changes WHERE rid=? ORDER BY id DESC",(rid,))]
        return render_template("workspace.html", active_page=name, page_title=title, courses=courses,
                               course=selected, roster=roster, rounds=rounds, today=today, data=data, changes=changes)

    @app.post("/api/classes")
    def save():
        b=request.json
        cid=b.get("course")
        require(cid is None or type(cid) is int, "班级编号无效。")
        with tx() as (db, _):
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
            db.execute("UPDATE rounds SET ended=?,stop='手动结束' WHERE id=? AND ended IS NULL",(now,rid))
            return store.detail(db,rid,now)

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
        from core import faces
        b=request.json
        number=store.field(b.get("number"),"学号",32)
        remove=b.get("remove") is True
        require(remove or b.get("consent") is True,"请先确认已获授权。")
        vec=None if remove else faces.feature(b.get("image"))
        with tx() as (db,_):
            row=db.execute("SELECT name FROM roster WHERE course=? AND number=?",(cid,number)).fetchone()
            require(row and row["name"]==b.get("name"),"名单已变化，请刷新。",409)
            require(not db.execute("SELECT id FROM rounds WHERE course=? AND ended IS NULL",(cid,)).fetchone(),
                    "请先结束本班签到。",409)
            if not remove:
                matches=faces.ranking(db,cid,vec,number)
                require(not matches or matches[0][0]<.42,"与其他学生的人脸相似，请核对身份。",409)
            db.execute("UPDATE roster SET feature=? WHERE course=? AND number=?",
                       (None if remove else faces.protect(vec.tobytes()),cid,number))
        return {"success":True}

    @app.post("/api/rounds/<int:rid>/match")
    def match(rid):
        from core import faces
        with tx() as (db,_):
            require(store.info(db,rid)["ended"] is None,"本场已结束。",409)
        vector=faces.feature(request.json.get("image"))
        with tx() as (db,_):
            current=store.info(db,rid)
            require(current["ended"] is None,"本场已结束。",409)
            number=faces.candidate(faces.ranking(db,current["course"],vector))
            student=db.execute("SELECT * FROM marks WHERE rid=? AND number=?",(rid,number)).fetchone()
            require(student and student["method"]=="absent","该学生已签到，无需重复操作。",409)
            return {"number":number,"name":student["name"],"token":tokens.dumps([session["nonce"],rid,number])}

    return app


if __name__=="__main__":
    path=BASE/"data"/"attendance.sqlite3"
    checking = sys.argv[1:] == ["--check-ui"]
    if checking:
        path=Path(tempfile.mkdtemp(prefix="web-test-",dir=BASE.parent/"work"/"tmp"))/"test.sqlite3"
    password=secrets.token_urlsafe(10)
    app=create_app(path,password)
    with make_server("127.0.0.1",0,app,threaded=False) as server:
        host=f"127.0.0.1:{server.server_port}"
        app.config["HOST_ONLY"]=host
        server.timeout=1
        print(f"\n课堂考勤 · 本机开发版\n打开 http://{host}/login\n教师账号 teacher\n本次密码 {password}")
        print("临时界面测试库" if checking else "数据保存在 web/data 内。请使用测试名单。按 Ctrl+C 退出。",flush=True)
        try:
            while True:
                server.handle_request()
                with store.transaction(path):
                    pass  # Enforce deadlines even with the browser closed.
        except KeyboardInterrupt:
            print("服务已关闭。")
