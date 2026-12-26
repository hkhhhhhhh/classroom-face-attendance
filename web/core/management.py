"""Account-scoped course operations and reports shared by both HTTP clients."""
from datetime import date, datetime, time, timedelta
from flask import request
from . import store, roster_excel
from .store import require


def rename(db, cid, body):
    course = store.course(db, cid)
    require(not store.active(db, cid), "签到期间不能更改课程和班级名称。", 409)
    require(body.get("previous") == course, "班级信息有变化，请刷新后再试。", 409)
    subject = store.field(body.get("subject"), "课程名")
    title = store.field(body.get("title"), "班级名")
    require(not db.execute("SELECT id FROM courses WHERE owner=? AND subject=? AND title=? AND id<>?",
                           (db.owner, subject, title, cid)).fetchone(), "该课程班级已经存在。", 409)
    db.execute("UPDATE courses SET subject=?,title=? WHERE id=? AND owner=?", (subject, title, cid, db.owner))
    return store.course(db, cid)


def _period(params):
    try:
        start, end = (date.fromisoformat(params[k]) if params.get(k) else None for k in ("from", "to"))
        require(not start or not end or start <= end, "开始日期不能晚于结束日期。")
        return (int(datetime.combine(start, time.min).timestamp()) if start else 0,
                int(datetime.combine(end + timedelta(days=1), time.min).timestamp()) if end else 253402300800)
    except (ValueError, TypeError, OverflowError, OSError):
        raise store.Problem("日期无效，请重新选择。") from None


def _counts():
    return dict(face=0, manual=0, leave=0, absent=0, total=0, present=0)


def report(db, cid, params, person=None):
    course = store.course(db, cid)
    start, stop = _period(params)
    where = " FROM rounds r JOIN marks m ON m.rid=r.id WHERE r.course=? AND r.ended IS NOT NULL AND r.started>=? AND r.started<?"
    args = (cid, start, stop)
    if person is not None:
        number = store.field(person.get("number"), "学号", 32)
        name = store.field(person.get("name"), "姓名")
        rows = db.execute("SELECT r.id,r.started,m.method,m.marked" + where +
                          " AND m.number=? AND m.name=? ORDER BY r.started DESC,r.id DESC", (*args, number, name))
        return {"records": [dict(row, stamp=store.fmt(row["started"]),
                                 markTime=store.fmt(row["marked"], "%H:%M:%S") if row["marked"] else "")
                            for row in rows]}

    # Use each round's frozen roster. Don't attribute earlier sessions to a reused number.
    people = {}
    totals = _counts()
    for row in db.execute("SELECT m.number,m.name,m.method,COUNT(*) AS n" + where +
                          " GROUP BY m.number,m.name,m.method ORDER BY m.number,m.name", args):
        key = (row["number"], row["name"])
        if key not in people:
            people[key] = dict(number=key[0], name=key[1], **_counts())
        for bucket in (people[key], totals):
            bucket[row["method"]] += row["n"]
            bucket["total"] += row["n"]
            if row["method"] != "absent":
                bucket["present"] += row["n"]
    for bucket in [totals, *people.values()]:
        bucket["rate"] = round(bucket["present"] * 100 / bucket["total"], 1) if bucket["total"] else None
    rounds = db.execute("""SELECT COUNT(*) AS n FROM rounds WHERE course=? AND ended IS NOT NULL
                           AND started>=? AND started<?""", args).fetchone()["n"]
    return dict(course=course, rounds=rounds, totals=totals, students=list(people.values()))


def register(app, prefix, tx):
    @app.post(prefix + "/classes/preview")
    def preview_roster():
        return roster_excel.preview(request.json.get("file"))

    @app.post(prefix + "/classes/<int:cid>/rename")
    def rename_course(cid):
        with tx() as (db, _):
            return rename(db, cid, request.json)

    @app.get(prefix + "/classes/<int:cid>/summary")
    def class_report(cid):
        with tx() as (db, _):
            return report(db, cid, request.args)

    @app.post(prefix + "/classes/<int:cid>/student")
    def student_report(cid):
        with tx() as (db, _):
            return report(db, cid, request.args, request.json)
