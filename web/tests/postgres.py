"""Opt-in smoke test for a disposable, empty PostgreSQL database only."""
import os
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from app import create_app
from mobile import create_mobile_app, PREFIX, LOCAL_HOST
from core import database, store


def check(target):
    with database.transaction(target) as db:
        if db.execute("""SELECT 1 FROM information_schema.tables
                         WHERE table_schema=current_schema() LIMIT 1""").fetchone():
            raise RuntimeError("只允许使用独立空测试库。")
    now = [1800000000]
    app = create_app(target,None,lambda:now[0])
    app.testing = True
    origin = "http://127.0.0.1"
    a, b = app.test_client(), app.test_client()

    def post(client,url,status=200,**body):
        r = client.post(url,json=body,base_url=origin,headers={"Origin":origin})
        assert r.status_code == status, (url,r.status_code,r.json)
        return r.json

    data = dict(subject="活动",title="一组",roster="001 甲\n002 乙")
    for client,user in ((a,"小王"),(b,"小陈")):
        post(client,"/api/register",username=user,password="Test-Only-123")
        assert client.get("/",base_url=origin).status_code == 200
        cid = post(client,"/api/classes",**data)["course"]
        post(client,"/api/classes",409,**data)
    with store.transaction(target, owner="小陈") as (db,_):
        store.set_feature(db,cid,"001",b"binary-test")
        assert list(store.features(db,cid))[0]["feature"] == b"binary-test"
    rid = post(b,"/api/rounds",course=cid,minutes=1)["id"]
    path = f"/api/rounds/{rid}"
    api = create_mobile_app(target, lambda: now[0]).test_client()
    base = "http://" + LOCAL_HOST
    auth = api.post(PREFIX + "/login", base_url=base, json={"username": "小陈", "password": "Test-Only-123"})
    bearer = {"Authorization": "Bearer " + auth.json["token"]}
    assert api.get(PREFIX + "/dashboard", base_url=base, headers=bearer).json["active"][0]["id"] == rid
    assert api.get(PREFIX + f"/classes/{cid}", base_url=base, headers=bearer).json["roster"][0]["enrolled"]
    assert api.post(PREFIX + f"/rounds/{rid}/mark", base_url=base, headers=bearer,
                    json={"number": "002", "method": "leave"}).json["present"] == 1
    assert b.get(path,base_url=origin).json["present"] == 1
    assert api.post(PREFIX + "/logout", base_url=base, headers=bearer, json={}).status_code == 200
    assert api.get(PREFIX + "/dashboard", base_url=base, headers=bearer).status_code == 401
    post(a,path+"/end",404)
    post(b,path+"/mark",method="manual",number="001")
    now[0] += 65
    assert b.get(path,base_url=origin).json["ended"] == now[0]-5
    assert b.get("/reports",base_url=origin).status_code == 200
    assert b.get(path+"/export",base_url=origin).status_code == 200
    post(a,path+"/delete",404,confirm=True)
    post(b,path+"/delete",confirm=True)
    store.initialize(target)
    assert post(b,"/api/rounds",course=cid,minutes=0)["id"] > rid
    print("PostgreSQL smoke test passed")


if __name__ == "__main__":
    check(database.Postgres(os.environ["ATTENDANCE_TEST_POSTGRES_DSN"]))
