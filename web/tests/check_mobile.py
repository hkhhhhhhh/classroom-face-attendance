"""Disposable mobile/web integration tests. No camera or regular database."""
from pathlib import Path
import base64
from io import BytesIO
import sys
import tempfile
import unittest
from unittest.mock import patch

WEB = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WEB))
from app import create_app
from mobile import create_mobile_app, PREFIX, LOCAL_HOST, SESSION_SECONDS
from core import database, store
from core.face_engine import Profile, InvalidFrame
from PIL import Image

ORIGIN = "http://127.0.0.1"
BASE = "http://" + LOCAL_HOST
USER = {"username": "Test甲", "password": " local-pass "}
CLASS = {"subject": "数学", "title": "虚构一组", "roster": "001 同学甲\n002 同学乙"}


def frame(level):
    out = BytesIO()
    Image.new("RGB", (160, 160), (level,) * 3).save(out, format="JPEG")
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


class TestEngine:
    """Synthetic grey levels only. No camera, photos or real identities."""
    profile = Profile("test", "v1", 2, .75, .1, .5)

    def extract(self, bgr):
        level = bgr[0, 0, 0]
        if level < 10:
            raise InvalidFrame("模拟模糊画面")
        return [1, 0] if level < 128 else [0, 1]

    def similarity(self, probe, saved):
        return probe @ saved


class MobileTest(unittest.TestCase):
    def setUp(self):
        temp = WEB.parent / "work" / "tmp"
        temp.mkdir(parents=True, exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=temp)
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "temp.sqlite3"
        self.now = 1800000000
        self.clock = lambda: self.now
        self.api = create_mobile_app(self.path, self.clock).test_client()
        self.web = create_app(self.path, "temporary", self.clock).test_client()

    def call(self, route, token=None, status=200, body=None):
        headers = {"Authorization": "Bearer " + token} if token else {}
        response = self.api.open(PREFIX + route, base_url=BASE, headers=headers,
                                 method="POST" if body is not None else "GET", json=body)
        self.assertEqual(response.status_code, status, route)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertNotIn("Set-Cookie", response.headers)
        return response.json

    def browser(self, route, data):
        response = self.web.post("/api/" + route, base_url=ORIGIN, headers={"Origin": ORIGIN}, json=data)
        self.assertEqual(response.status_code, 200, route)
        return response.json

    def test_sessions(self):
        self.call("/register", status=409, body=dict(USER, username="teacher"))
        self.call("/login", status=401, body={"username": "teacher", "password": "temporary"})
        self.call("/register", status=400, body=dict(USER, password="short"))
        first = self.call("/register", body=USER)
        self.assertEqual(first["username"], "test甲")
        self.call("/register", status=409, body=dict(USER, username="test甲"))
        self.call("/login", status=401, body=dict(USER, password="local-pass"))
        second = self.call("/login", body=USER)["token"]
        with database.transaction(self.path) as db:
            rows = db.execute("SELECT digest FROM mobile_sessions").fetchall()
            self.assertEqual(len(rows), 2)
            self.assertTrue(all(len(x["digest"]) == 64 and x["digest"] != second for x in rows))
        self.api = create_mobile_app(self.path, self.clock).test_client()
        self.call("/logout", first["token"], body={})
        self.call("/classes", first["token"], 401)
        self.assertEqual(self.call("/classes", second)["classes"], [])
        self.now += SESSION_SECONDS
        self.call("/dashboard", second, 401)
        self.call("/dashboard?token=" + second, status=401)
        self.call("/dashboard", "invalid", 401)

    def test_shared_workflow(self):
        self.browser("register", USER)
        cid = self.browser("classes", CLASS)["course"]
        token = self.call("/login", body=USER)["token"]
        self.assertEqual(self.call("/classes", token)["classes"][0]["id"], cid)
        rid = self.call("/rounds", token, body={"course": cid, "minutes": 1})["id"]
        path = "/rounds/" + str(rid)
        self.call("/rounds", token, 409, {"course": cid, "minutes": 0})
        self.call("/classes", token, 409, dict(CLASS, course=cid, previous=CLASS["roster"]))
        self.call(path + "/mark", token, 400, {"number": "001", "method": "face"})
        data = {"number": "001", "method": "manual"}
        self.assertTrue(self.call(path + "/mark", token, body=data)["changed"])
        self.assertFalse(self.call(path + "/mark", token, body=data)["changed"])
        self.call(path + "/mark", token, body={"number": "002", "method": "leave"})
        dashboard = self.call("/dashboard", token)
        self.assertEqual((dashboard["classes"], dashboard["present"], dashboard["today"]), (1, 2, 1))
        self.assertEqual(dashboard["active"][0]["id"], rid)
        self.assertEqual(self.web.get("/api" + path, base_url=ORIGIN).json["present"], 2)
        self.now += 60
        self.call(path + "/mark", token, 409, data)
        self.assertEqual(self.call("/dashboard", token)["active"], [])
        self.assertEqual(self.call("/rounds", token)["rounds"][0]["ended"], self.now)
        self.call(path + "/correct", token, 400, dict(data, method="absent"))
        self.call(path + "/correct", token, body=dict(data, method="absent", note="模拟更正"))
        self.assertEqual(self.web.get("/api" + path, base_url=ORIGIN).json["absent"], 1)
        self.browser("classes", dict(CLASS, course=cid, roster="003 学生丙"))
        self.call("/classes", token, 409, dict(CLASS, course=cid, previous=CLASS["roster"]))
        self.call("/classes", token, body=dict(CLASS, course=cid, previous="003 学生丙"))
        self.assertEqual(self.call(path, token)["total"], 2)

    def test_save_returns_current_roster_without_templates(self):
        self.setup_faces()
        self.call(self.course + "/face", self.token, body=self.student)
        edited = dict(course=self.cid, previous=CLASS["roster"], roster="003 同学丙\n001 同学甲")
        saved = self.call("/classes", self.token, body=edited)
        self.assertEqual(saved["course"], self.cid)
        self.assertEqual(saved["detail"], self.call(self.course, self.token))
        self.assertEqual(saved["detail"]["roster"], [
            {"number": "001", "name": "同学甲", "enrolled": True},
            {"number": "003", "name": "同学丙", "enrolled": False}])
        self.call("/classes", self.token, 409, edited)

    def test_isolation(self):
        a = self.call("/register", body=USER)["token"]
        b = self.call("/register", body=dict(USER, username="Test乙"))["token"]
        self.browser("login", USER)
        cid = self.call("/classes", a, body=dict(CLASS, owner="test乙"))["course"]
        course = "/classes/" + str(cid)
        with store.transaction(self.path, self.clock, owner="test甲") as (db, _):
            store.set_feature(db, cid, "001", b"mock")
        record = self.call(course, a)["roster"][0]
        self.assertEqual(set(record), {"number", "name", "enrolled"})
        self.assertTrue(record["enrolled"])
        info = {"course": cid, "minutes": 0}
        rid = self.call("/rounds", a, body=info)["id"]
        route = "/rounds/" + str(rid)
        self.assertEqual(self.call("/dashboard?owner=test甲", b)["classes"], 0)
        self.assertEqual(self.call("/rounds", b)["rounds"], [])
        self.assertEqual(self.call("/classes", b)["classes"], [])
        for url in [course, route]:
            self.call(url, b, 404)
        self.call("/classes", b, 404, dict(CLASS, course=cid))
        self.call("/rounds", b, 404, info)
        mark = {"number": "001", "method": "leave"}
        self.call(route + "/mark", b, 404, mark)
        self.call(route + "/end", b, 404, {})
        self.call(route + "/end", a, body={})
        self.call(route + "/correct", b, 404, dict(mark, note="禁止跨账号"))
        self.assertEqual(self.web.get("/api" + route, base_url=ORIGIN).json["present"], 0)

    def test_boundaries(self):
        route = PREFIX + "/register"
        self.assertEqual(self.api.post(route, base_url=BASE, json=[]).status_code, 400)
        self.assertEqual(self.api.post(route, base_url=BASE, data="{}").status_code, 400)
        self.assertEqual(self.api.post(route, base_url=ORIGIN, json=USER).status_code, 403)
        self.assertEqual(self.api.post(route, base_url=BASE, json=USER,
                        environ_overrides={"REMOTE_ADDR": "192.0.2.1"}).status_code, 403)
        self.assertEqual(self.web.post("/api/register", base_url=ORIGIN, json=USER).status_code, 403)
        self.assertEqual(self.web.get("/api/rounds/1", base_url=ORIGIN,
                         headers={"Authorization": "Bearer fake"}).status_code, 401)
        client = create_mobile_app(self.path, https_host="test.invalid").test_client()
        for base in ("http://test.invalid", "https://wrong.invalid"):
            self.assertEqual(client.post(route, base_url=base, json=USER).status_code, 403)
        self.assertEqual(client.post(route, base_url="https://test.invalid", json=USER).status_code, 200)
        for path in ["/classes/1/face", "/rounds/1/scan", "/rounds/1/match", "/rounds/1/stop"]:
            self.assertEqual(client.post(PREFIX + path, base_url="https://test.invalid", json={}).status_code, 403)

    def test_limit(self):
        for _ in range(12):
            self.call("/login", status=401, body=USER)
        self.call("/register", status=429, body=USER)
        self.now += 60
        self.call("/register", body=USER)

    def setup_faces(self):
        self.api = create_mobile_app(self.path, self.clock, face_engine=TestEngine()).test_client()
        self.token = self.call("/register", body=USER)["token"]
        self.cid = self.call("/classes", self.token, body=CLASS)["course"]
        self.course = f"/classes/{self.cid}"
        self.student = dict(number="001", name="同学甲", consent=True, image=frame(60))

    def begin(self):
        self.setup_faces()
        self.call(self.course + "/face", self.token, body=self.student)
        rid = self.call("/rounds", self.token, body=dict(course=self.cid, minutes=1))["id"]
        self.path_round = f"/rounds/{rid}"
        self.sid = self.call(self.path_round + "/scan", self.token, body={})["scan"]

    def match(self, seq, level, status=200, token=None):
        body = dict(scan=self.sid, seq=seq, image=frame(level))
        return self.call(self.path_round + "/match", token or self.token, status, body).get("status")

    def test_enroll_replace_remove(self):
        self.setup_faces()
        url = self.course + "/face"
        a = self.token
        b = self.call("/register", body=dict(USER, username="demoB"))["token"]
        self.call(url, b, 404, self.student)
        self.call(url, a, 400, dict(self.student, consent=False))
        self.call(url, a, 413, dict(self.student, image="x" * 512000))
        self.call(url, a, 409, dict(self.student, name="旧姓名"))
        self.call(url, a, 422, dict(self.student, image=frame(0)))
        self.call(url, a, body=self.student)
        self.call(url, a, 409, dict(self.student, name="同学乙", number="002"))
        self.call(url, a, body=dict(self.student, image=frame(150)))
        self.assertTrue(self.call(self.course, a)["roster"][0]["enrolled"])
        self.call(url, a, body=dict(number="001", name="同学甲", remove=True))
        self.assertFalse(self.call(self.course, a)["roster"][0]["enrolled"])
        rid = self.call("/rounds", a, body=dict(course=self.cid, minutes=0))["id"]
        self.assertFalse(self.call(f"/rounds/{rid}", a)["canScan"])
        self.call(f"/rounds/{rid}/scan", a, 409, {})

    def test_unmatched_keeps_scanning_without_marking(self):
        self.begin()
        self.assertTrue(self.call(self.path_round, self.token)["canScan"])
        self.assertEqual(self.match(1, 40), "pending")
        for seq in range(2, 6):
            response = self.call(self.path_round + "/match", self.token, 422,
                                 dict(scan=self.sid, seq=seq, image=frame(170 + seq)))
            self.assertTrue(response["error"].startswith("没有明确匹配"))
        self.assertEqual(self.match(6, 50), "pending")
        self.assertEqual(self.call(self.path_round, self.token)["present"], 0)
        self.assertEqual(self.match(7, 60), "signed")
        self.assertEqual(self.match(8, 70), "already")
        self.assertEqual(self.call(self.path_round, self.token)["present"], 1)

    def test_face_confirm_and_web(self):
        self.begin()
        self.browser("login", USER)
        self.assertEqual(self.match(1, 40), "pending")
        self.match(1, 40, 409)
        self.assertEqual(self.match(2, 40), "pending")
        self.assertEqual(self.match(3, 50), "signed")
        self.assertEqual(self.match(4, 60), "already")
        detail = self.web.get("/api" + self.path_round, base_url=ORIGIN).json
        self.assertEqual((detail["present"], detail["records"][0]["method"]), (1, "face"))
        self.browser(self.path_round[1:] + "/mark", dict(number="001", method="leave"))
        self.assertEqual(self.match(5, 50), "already")
        self.assertEqual(self.call(self.path_round, self.token)["records"][0]["method"], "leave")

    def test_face_pair_resets(self):
        self.begin()
        self.assertEqual(self.match(1, 30), "pending")
        self.now += 5
        self.assertEqual(self.match(2, 40), "pending")
        self.match(3, 0, 422)
        self.assertEqual(self.match(4, 50), "pending")
        self.match(5, 180, 422)
        self.assertEqual(self.match(6, 70), "pending")
        self.call(self.path_round + "/stop", self.token, body={"scan": self.sid})
        self.match(7, 60, 409)
        self.sid = self.call(self.path_round + "/scan", self.token, body={})["scan"]
        self.assertEqual(self.match(1, 40), "pending")
        self.now += 30
        self.match(2, 60, 409)
        self.assertEqual(self.call(self.path_round, self.token)["present"], 0)

    def test_face_session_and_deadline(self):
        self.begin()
        other = self.call("/login", body=USER)["token"]
        stranger = self.call("/register", body=dict(USER, username="demoB"))["token"]
        self.call(self.path_round + "/scan", stranger, 404, {})
        self.call(self.course + "/face", self.token, 409, self.student)
        self.match(1, 40, 409, other)
        self.match(1, 40, 409, stranger)
        self.now += 59
        self.sid = self.call(self.path_round + "/scan", self.token, body={})["scan"]
        self.assertEqual(self.match(1, 40), "pending")
        self.now += 1
        self.match(2, 50, 409)
        self.assertEqual(self.call(self.path_round, self.token)["present"], 0)

    def test_real_models_no_face(self):
        from core import recognition
        self.assertIsNotNone(recognition._get_recognizer())
        a = self.call("/register", body=USER)["token"]
        cid = self.call("/classes", a, body=CLASS)["course"]
        response = self.call(f"/classes/{cid}/face", a, 422,
                             dict(number="001", name="同学甲", consent=True, image=frame(90)))
        self.assertIn("未检测到人脸", response["error"])

    def test_sface_with_synthetic_landmarks(self):
        # Exercise real SFace alignment, inference, encryption and matching on noise.
        # Only the detector output is substituted. This is not an accuracy test.
        import numpy as np
        texture = np.random.default_rng(7).integers(20, 230, (160, 160, 3), dtype=np.uint8)

        def picture(offset):
            out = BytesIO()
            Image.fromarray(texture + offset).save(out, format="JPEG", quality=90)
            return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()

        landmarks = np.array([[20, 16, 120, 130, 57, 62, 104, 62, 80, 88, 61, 111, 99, 111, 1]],
                             dtype=np.float32)
        a = self.call("/register", body=USER)["token"]
        cid = self.call("/classes", a, body=CLASS)["course"]
        with patch("core.recognition._detect_faces", return_value=landmarks):
            self.call(f"/classes/{cid}/face", a, body=dict(number="001", name="同学甲",
                                                         consent=True, image=picture(0)))
            rid = self.call("/rounds", a, body=dict(course=cid, minutes=0))["id"]
            path = f"/rounds/{rid}"
            sid = self.call(path + "/scan", a, body={})["scan"]
            for seq, expected in [(1, "pending"), (2, "signed"), (3, "already")]:
                result = self.call(path + "/match", a, body=dict(scan=sid, seq=seq, image=picture(seq)))
                self.assertEqual((result["number"], result["status"]), ("001", expected))


if __name__ == "__main__":
    unittest.main(verbosity=2)
