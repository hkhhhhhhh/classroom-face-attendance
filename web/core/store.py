"""Local-only teacher workspace. Each session owns an immutable roster snapshot."""
import re
import sqlite3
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


SCHEMA = """
CREATE TABLE IF NOT EXISTS courses(
 id INTEGER PRIMARY KEY, subject TEXT NOT NULL, title TEXT NOT NULL, UNIQUE(subject,title));
CREATE TABLE IF NOT EXISTS roster(
 course INTEGER NOT NULL REFERENCES courses(id), number TEXT NOT NULL, name TEXT NOT NULL,
 feature BLOB, PRIMARY KEY(course,number));
CREATE TABLE IF NOT EXISTS rounds(
 id INTEGER PRIMARY KEY, course INTEGER NOT NULL REFERENCES courses(id),
 started INTEGER NOT NULL, deadline INTEGER, ended INTEGER, stop TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS active_course ON rounds(course) WHERE ended IS NULL;
CREATE TABLE IF NOT EXISTS marks(
 rid INTEGER NOT NULL REFERENCES rounds(id), number TEXT NOT NULL, name TEXT NOT NULL,
 method TEXT NOT NULL DEFAULT 'absent' CHECK(method in ('absent','manual','leave','face')),
 marked INTEGER, PRIMARY KEY(rid,number));
CREATE TABLE IF NOT EXISTS changes(
 id INTEGER PRIMARY KEY, rid INTEGER NOT NULL, number TEXT NOT NULL, previous TEXT NOT NULL,
 method TEXT NOT NULL, changed INTEGER NOT NULL, actor TEXT NOT NULL, note TEXT NOT NULL);
"""


def expire(db, now):
    db.execute("UPDATE rounds SET ended=deadline,stop='到时结束' WHERE ended IS NULL AND deadline<=?", (now,))


def connect(path):
    db = sqlite3.connect(path, timeout=8)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA secure_delete=ON")
    return db


@contextmanager
def transaction(path, clock=time.time):
    db = connect(path)
    try:
        with db:
            db.execute("BEGIN IMMEDIATE")
            now = int(clock())
            expire(db, now)
            yield db, now
    finally:
        db.close()


def initialize(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    db = connect(path)
    try:
        db.executescript(SCHEMA)
    finally:
        db.close()
    with transaction(path) as (db, _):
        if not db.execute("SELECT 1 FROM courses LIMIT 1").fetchone():
            save_roster(db, "高等数学", "计算机一班（示例）", "T001 学生甲\nT002 学生乙\nT003 学生丙")


def course(db, cid):
    row = db.execute("SELECT * FROM courses WHERE id=?", (cid,)).fetchone()
    require(row, "班级不存在。", 404)
    return dict(row)


def save_roster(db, subject, title, text, cid=None):
    students = parse_roster(text)
    if cid is None:
        try:
            cid = db.execute("INSERT INTO courses(subject,title) VALUES(?,?)",
                             (field(subject, "课程名"), field(title, "班级名"))).lastrowid
        except sqlite3.IntegrityError:
            raise Problem("这个课程班级已经存在，请在原名单上编辑。", 409)
    else:
        course(db, cid)
        require(not db.execute("SELECT 1 FROM rounds WHERE course=? AND ended IS NULL", (cid,)).fetchone(),
                "正在签到，结束后再修改名单。", 409)
        for row in db.execute("SELECT number,name FROM roster WHERE course=?", (cid,)).fetchall():
            if students.get(row["number"]) != row["name"]:
                db.execute("DELETE FROM roster WHERE course=? AND number=?", (cid, row["number"]))
    db.executemany("INSERT OR IGNORE INTO roster(course,number,name) VALUES(?,?,?)",
                   [(cid, num, name) for num, name in students.items()])
    return cid


def start(db, cid, minutes, now):
    course(db, cid)
    require(type(minutes) is int and 0 <= minutes <= 720, "请设定 1 至 720 分钟，或选择手动结束。")
    try:
        rid = db.execute("INSERT INTO rounds(course,started,deadline) VALUES(?,?,?)",
                         (cid, now, now + minutes*60 if minutes else None)).lastrowid
    except sqlite3.IntegrityError:
        raise Problem("该班正在签到，请先进入当前场次。", 409)
    added = db.execute("""INSERT INTO marks(rid,number,name)
                         SELECT ?,number,name FROM roster WHERE course=?""", (rid,cid))
    require(added.rowcount, "班级名单为空，无法开始签到。")
    return rid


def info(db, rid):
    row = db.execute("""SELECT r.*,c.subject,c.title FROM rounds r JOIN courses c
                        ON c.id=r.course WHERE r.id=?""", (rid,)).fetchone()
    require(row, "未找到该场签到。", 404)
    return dict(row)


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
                  VALUES(?,?,?,?,?,'teacher',?)""", (rid,num,before,method,now,note))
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
        SELECT r.*,c.subject,c.title, count(*) AS total, SUM(m.method!='absent') AS present
        FROM rounds r JOIN courses c ON c.id=r.course JOIN marks m ON m.rid=r.id
        GROUP BY r.id ORDER BY r.started DESC,r.id DESC""")]


def fmt(ts, pattern="%Y-%m-%d %H:%M:%S"):
    return datetime.fromtimestamp(ts).strftime(pattern) if ts is not None else "—"
