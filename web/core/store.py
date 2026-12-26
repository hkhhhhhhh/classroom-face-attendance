"""Account-scoped attendance operations. Each session owns an immutable roster snapshot."""
import re
from . import database
import time
from contextlib import contextmanager
from datetime import datetime


class Problem(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


def require(condition, message, code=400):
    if not condition:
        raise Problem(message, code)


def field(value, label, limit=50):
    require(isinstance(value, str) and 0 < len(value.strip()) <= limit and value.isprintable(),
            f"请填写有效的{label}，最多 {limit} 个字符。")
    return value.strip()


def parse_roster(text):
    require(isinstance(text, str), "请填写名单。")
    students = {}
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        parts = re.split(r"[\s,，]+", line.strip(), maxsplit=1)
        if not students and parts == ["学号", "姓名"]:
            continue
        require(len(parts) == 2, f"第 {n} 行缺少姓名，请按“学号 姓名”填写。")
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}", parts[0]),
                f"第 {n} 行学号有误。请以字母或数字开头，仅使用英文字母、数字、短横线或下划线，最多 32 位。")
        number, name = parts
        require(number not in students, f"第 {n} 行的学号 {number} 重复了。")
        students[number] = field(name, "姓名")
    require(1 <= len(students) <= 1000, "每个班级请填写 1 至 1000 名学生。")
    return students


def expire(db, now):
    db.execute("""UPDATE rounds SET ended=deadline,stop='到时结束'
                  WHERE ended IS NULL AND deadline<=?""", (now,))


@contextmanager
def transaction(path, clock=time.time, *, owner="teacher"):
    with database.transaction(path, owner=owner) as db:
        # Serialize operations for one workspace, including the read/modify/write
        # sequence for attendance. Different PostgreSQL accounts can run in parallel.
        lock = " FOR UPDATE" if db.postgres else ""
        require(db.execute("SELECT username FROM accounts WHERE username=?" + lock, (owner,)).fetchone(),
                "请重新登录。", 401)
        now = int(clock())
        db.execute("""UPDATE rounds SET ended=deadline,stop='到时结束'
                      WHERE ended IS NULL AND deadline<=?
                      AND course IN (SELECT id FROM courses WHERE owner=?)""", (now, owner))
        yield db, now


def initialize(path):
    database.initialize(path)
    if not isinstance(path, database.Postgres):
        with transaction(path) as (db, _):
            if not courses(db):
                save_roster(db, "高等数学", "计算机一班（示例）", "T001 学生甲\nT002 学生乙\nT003 学生丙")


def courses(db):
    return [dict(r) for r in db.execute("""
        SELECT c.id,c.subject,c.title,count(s.number) AS size,count(s.feature) AS enrolled,
               (SELECT id FROM rounds WHERE course=c.id AND ended IS NULL) AS active
        FROM courses c LEFT JOIN roster s ON s.course=c.id
        WHERE c.owner=? GROUP BY c.id ORDER BY c.id DESC""", (db.owner,))]


def roster(db, cid):
    course(db, cid)
    return [dict(r) for r in db.execute("""SELECT number,name,feature IS NOT NULL AS enrolled
            FROM roster WHERE course=? ORDER BY number""", (cid,))]


def changes(db, rid):
    info(db, rid)
    return [dict(r) for r in db.execute("SELECT * FROM changes WHERE rid=? ORDER BY id DESC", (rid,))]


def check_enrollment(db, cid, number, name, *, missing_only=False):
    course(db, cid)
    row = db.execute("SELECT name,feature IS NOT NULL AS enrolled FROM roster WHERE course=? AND number=?", (cid, number)).fetchone()
    require(row and row["name"] == name, "名单已变化，请刷新。", 409)
    require(not missing_only or not row["enrolled"], "该学生已有模板，请跳过或返回名单核对。", 409)
    require(not active(db, cid), "请先结束本班签到。", 409)


def active(db, cid):
    return db.execute("SELECT id FROM rounds WHERE course=? AND ended IS NULL", (cid,)).fetchone()


def has_features(db, cid):
    course(db, cid)
    return db.execute("SELECT 1 FROM roster WHERE course=? AND feature IS NOT NULL LIMIT 1", (cid,)).fetchone()


def features(db, cid):
    course(db, cid)
    return db.execute("SELECT number,feature FROM roster WHERE course=? AND feature IS NOT NULL", (cid,))


def set_feature(db, cid, number, value):
    course(db, cid)
    db.execute("UPDATE roster SET feature=? WHERE course=? AND number=?", (value, cid, number))


def student_mark(db, rid, number):
    info(db, rid)
    return db.execute("SELECT name,method FROM marks WHERE rid=? AND number=?", (rid, number)).fetchone()


def end(db, rid, now):
    info(db, rid)
    db.execute("UPDATE rounds SET ended=?,stop='手动结束' WHERE id=? AND ended IS NULL", (now, rid))


def course(db, cid):
    row = db.execute("SELECT id,subject,title FROM courses WHERE id=? AND owner=?", (cid, db.owner)).fetchone()
    require(row, "班级不存在。", 404)
    return dict(row)


def save_roster(db, subject, title, text, cid=None):
    students = parse_roster(text)
    if cid is None:
        row = db.execute("""INSERT INTO courses(owner,subject,title) VALUES(?,?,?)
                            ON CONFLICT(owner,subject,title) DO NOTHING RETURNING id""",
                         (db.owner, field(subject, "课程名"), field(title, "班级名"))).fetchone()
        require(row, "这个课程班级已经存在，请在原名单上编辑。", 409)
        cid = row["id"]
    else:
        course(db, cid)
        require(not active(db, cid),
                "正在签到，结束后再修改名单。", 409)
        for row in db.execute("SELECT number,name FROM roster WHERE course=?", (cid,)).fetchall():
            if students.get(row["number"]) != row["name"]:
                db.execute("DELETE FROM roster WHERE course=? AND number=?", (cid, row["number"]))
    db.executemany("INSERT INTO roster(course,number,name) VALUES(?,?,?) ON CONFLICT(course,number) DO NOTHING",
                   [(cid, num, name) for num, name in students.items()])
    return cid


def start(db, cid, minutes, now):
    course(db, cid)
    require(type(minutes) is int and 0 <= minutes <= 720, "请设定 1 至 720 分钟，或选择手动结束。")
    # Never reuse a deleted ID: an old tab or confirmation must not target a later class.
    require(not active(db, cid), "该班正在签到，请先进入当前场次。", 409)
    rid = db.execute("""UPDATE round_sequence SET last_id=last_id+1
                        WHERE singleton=1 RETURNING last_id""").fetchone()["last_id"]
    db.execute("INSERT INTO rounds(id,course,started,deadline) VALUES(?,?,?,?)",
               (rid, cid, now, now + minutes*60 if minutes else None))
    added = db.execute("""INSERT INTO marks(rid,number,name)
                         SELECT ?,number,name FROM roster WHERE course=?""", (rid,cid))
    require(added.rowcount, "班级名单为空，无法开始签到。")
    return rid


def info(db, rid):
    row = db.execute("""SELECT r.*,c.subject,c.title FROM rounds r JOIN courses c
                        ON c.id=r.course WHERE r.id=? AND c.owner=?""", (rid,db.owner)).fetchone()
    require(row, "未找到该场签到。", 404)
    return dict(row)


def delete_round(db, rid):
    require(info(db, rid)["ended"] is not None, "请先结束该场签到，再删除记录。", 409)
    db.execute("DELETE FROM changes WHERE rid=?", (rid,))
    db.execute("DELETE FROM marks WHERE rid=?", (rid,))
    db.execute("DELETE FROM rounds WHERE id=?", (rid,))


def update_mark(db, rid, num, method, now, note="", correction=False):
    current = info(db, rid)
    require((current["ended"] is not None) == correction,
            "场次状态已变化，请刷新后再操作。", 409)
    require(method in ("absent", "manual", "leave", "face"), "请选择有效的签到方式。")
    note = field(note, "更正理由", 100) if correction else ""
    row = db.execute("SELECT method FROM marks WHERE rid=? AND number=?", (rid,num)).fetchone()
    require(row, "不在本次签到名单内。", 404)
    before = row["method"]
    if before == method or (method == "face" and before != "absent"):
        return False
    db.execute("UPDATE marks SET method=?,marked=? WHERE rid=? AND number=?",
               (method, None if method=="absent" else now, rid, num))
    db.execute("""INSERT INTO changes(rid,number,previous,method,changed,actor,note)
                  VALUES(?,?,?,?,?,?,?)""", (rid,num,before,method,now,db.owner,note))
    return True


def detail(db, rid, now):
    obj = info(db, rid)
    obj["records"] = [dict(r) for r in db.execute(
        "SELECT number,name,method,marked FROM marks WHERE rid=? ORDER BY number", (rid,))]
    obj["present"] = sum(r["method"] != "absent" for r in obj["records"])
    obj["total"] = len(obj["records"])
    obj["absent"] = obj["total"] - obj["present"]
    obj["now"] = now
    return obj


def history(db):
    return [dict(r) for r in db.execute("""
        SELECT r.*,c.subject,c.title, count(*) AS total, SUM(CASE WHEN m.method!='absent' THEN 1 ELSE 0 END) AS present
        FROM rounds r JOIN courses c ON c.id=r.course JOIN marks m ON m.rid=r.id
        WHERE c.owner=? GROUP BY r.id,c.id ORDER BY r.started DESC,r.id DESC""", (db.owner,))]


def fmt(ts, pattern="%Y-%m-%d %H:%M:%S"):
    return datetime.fromtimestamp(ts).strftime(pattern) if ts is not None else "—"
