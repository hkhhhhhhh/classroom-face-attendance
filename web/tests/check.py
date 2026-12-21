"""Run with .venv python -I -B -X utf8 web/tests/check.py. No camera or real student data."""
import csv
import io
import sqlite3
from contextlib import closing
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

WEB = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(WEB))
from app import create_app, startup_password
from core import database, store
HOST = 'http://127.0.0.1'


class WebTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=WEB.parent/"work"/"tmp")
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/"test.sqlite3"
        self.now = int(time.time())
        self.boot()

    def boot(self, engine=None):
        self.app = create_app(self.path,"temporary",lambda:self.now,face_engine=engine)
        self.app.testing=True
        self.c=self.app.test_client()
        self.post('/api/login',username='teacher',password='temporary',role='teacher')

    def post(self,url,status=200,**data):
        r=self.c.post(url,json=data,headers={"Origin":HOST},base_url=HOST)
        self.assertEqual(r.status_code,status,r.data[:300])
        return r.json

    def get(self,url):
        r=self.c.get(url,base_url=HOST)
        self.assertEqual(r.status_code,200,r.data[:300])
        return r

    def start(self,cid=1,minutes=0):
        return '/api/rounds/'+str(self.post('/api/rounds',course=cid,minutes=minutes)['id'])

    def test_self_registration(self):
        self.assertEqual(self.c.get('/logout',base_url=HOST).location,'/login')
        self.assertIn('创建账号', self.get('/login').text)
        self.assertIn('data-action="register"', self.get('/login?register=1').text)
        user = dict(username='晨跑小组', password='new-account-pass')
        self.post('/api/register', 409, username='Teacher', password=user['password'])
        self.post('/api/register', 400, username='晨跑小组', password='short')
        self.assertTrue(self.post('/api/register', **user)['success'])
        self.assertIn('创建第一份名单', self.get('/').text)
        self.assertIn('新建班级', self.get('/students?new=1').text)
        self.assertIn('首次签到', self.get('/attend').text)
        self.assertNotIn('高等数学', self.get('/reports').text)
        cid = self.post('/api/classes',subject='晨跑',title='第一组',roster='A1 小明')['course']
        p = self.start(cid)
        self.post(p+'/mark',number='A1',method='manual')
        self.boot()
        self.assertNotIn('晨跑', self.get('/').text)
        self.assertEqual(self.c.get(p,base_url=HOST).status_code,404)
        self.assertEqual(self.c.get('/logout',base_url=HOST).location,'/login')
        self.post('/api/login',401,username='晨跑小组', password='wrong-pass')
        self.post('/api/register',409,**user)
        self.assertEqual(self.c.get(p,base_url=HOST).status_code,401)
        self.post('/api/login', **user)
        self.assertEqual(self.get(p).json['present'],1)
        with database.transaction(self.path) as db:
            self.assertEqual(db.execute('SELECT actor FROM changes').fetchone()['actor'],user['username'])
            digest = db.execute('SELECT password_hash FROM accounts WHERE username=?',
                                (user['username'],)).fetchone()['password_hash']
            self.assertTrue(digest.startswith('scrypt:'))
            self.assertNotIn(user['password'],digest)

    def test_workspace_boundaries(self):
        course = dict(subject='活动签到',title='周一组',roster='A001 小李')
        self.post('/api/register',username='Alice',password='Alice-test')
        a = self.c
        cid = self.post('/api/classes',**course)['course']
        p = self.start(cid)
        self.c = self.app.test_client()
        self.post('/api/register',409,username='ALICE',password='Alice-test')
        self.post('/api/register',username='Bob',password='Bobby-test')
        self.assertNotIn('活动签到',self.get('/').text)
        other = self.post('/api/classes',**course)['course']
        self.assertNotEqual(cid,other)
        self.post('/api/classes',409,**course)
        for url in [p,p+'/export','/reports?id='+p.split('/')[-1],'/attend?id='+p.split('/')[-1],
                    '/students?course='+str(cid)]:
            self.assertEqual(self.c.get(url,base_url=HOST).status_code,404,url)
        self.post('/api/classes',404,course=cid,roster='123 入侵')
        self.post('/api/classes/'+str(cid)+'/face',404,remove=True,number='A001',name='小李')
        self.post('/api/rounds',404,course=cid,minutes=0)
        self.post(p+'/mark',404,method='manual',number='A001')
        self.post(p+'/match',404,continuous=True)
        self.post(p+'/end',404)
        b,self.c = self.c,a
        self.assertIsNone(self.get(p).json['ended'])
        self.post(p+'/end')
        self.c = b
        self.post(p+'/correct',404,method='manual',number='A001',note='修改')
        self.post(p+'/delete',404,confirm=True)
        self.c = a
        self.assertEqual(self.get(p).json['present'],0)

    def test_upgrade_preserves_legacy_data(self):
        path = self.path.with_name('old.sqlite3')
        with closing(sqlite3.connect(path)) as old:
            old.executescript("""
                CREATE TABLE courses(id INTEGER PRIMARY KEY,subject TEXT NOT NULL,title TEXT NOT NULL,UNIQUE(subject,title));
                CREATE TABLE roster(course INTEGER REFERENCES courses(id),number TEXT,name TEXT,feature BLOB,
                                    PRIMARY KEY(course,number));
                CREATE TABLE rounds(id INTEGER PRIMARY KEY,course INTEGER REFERENCES courses(id),
                                    started INTEGER, deadline INTEGER,ended INTEGER,stop TEXT);
                CREATE TABLE marks(rid INTEGER REFERENCES rounds(id),number TEXT,name TEXT,method TEXT,marked INTEGER,
                                   PRIMARY KEY(rid,number));
                INSERT INTO courses VALUES(7,'原课程','一班');
                INSERT INTO roster VALUES(7,'A','原学生',X'112233');
                INSERT INTO rounds VALUES(21,7,100,NULL,120,'手动结束');
                INSERT INTO marks VALUES(21,'A','原学生','manual',110);
            """)
        for _ in range(2):
            store.initialize(path)
        with store.transaction(path) as (db,now):
            self.assertEqual(store.detail(db,21,now)['present'],1)
            self.assertEqual(list(store.features(db,7))[0]['feature'],b'\x11\x22\x33')
            self.assertEqual(store.start(db,7,0,now),22)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(),[])
        backups = list(path.parent.glob("before-accounts-*.sqlite3"))
        self.assertEqual(len(backups),1)
        with closing(sqlite3.connect(backups[0])) as old:
            self.assertEqual(old.execute("SELECT * FROM courses").fetchone(),(7,'原课程','一班'))
            self.assertEqual(old.execute("SELECT count(*) FROM rounds").fetchone()[0],1)

    def test_upgrade_rolls_back_on_invalid_reference(self):
        path = self.path.with_name('broken.sqlite3')
        with closing(sqlite3.connect(path)) as old:
            old.executescript("""CREATE TABLE courses(id INTEGER PRIMARY KEY,subject TEXT,title TEXT);
                                 CREATE TABLE roster(course INTEGER REFERENCES courses(id));
                                 INSERT INTO roster VALUES(77);""")
        with self.assertRaises(RuntimeError):
            store.initialize(path)
        with closing(sqlite3.connect(path)) as old:
            self.assertEqual(len(old.execute("PRAGMA table_info(courses)").fetchall()),3)
            self.assertFalse(old.execute("PRAGMA table_info(accounts)").fetchall())

    def test_startup_login(self):
        password = startup_password()
        self.assertRegex(password, r'^[A-HJ-KM-NP-Za-hj-km-np-z2-9]{14}$')
        app = create_app(self.path, password)
        host = '127.0.0.1:50123'
        app.config['HOST_ONLY'] = host
        origin = 'http://' + host
        client = app.test_client()
        page = client.get('/login', base_url=origin).text
        self.assertIn(host, page)
        self.assertNotIn(password, page)

        def login(value):
            return client.post('/api/login', base_url=origin, headers={'Origin':origin},
                               json=dict(username='teacher', role='teacher', password=value))

        self.assertEqual(login('temporary').status_code, 401)
        self.assertEqual(login(password[:5] + ' ' + password[5:]).status_code, 401)
        self.assertEqual(login('  ' + password + '\r\n').status_code, 200)
        self.assertEqual(client.get('/', base_url=origin).status_code, 200)
        self.post('/api/login', 401, username='teacher', role='teacher', password='Temporary')

    def test_history_and_restart(self):
        first=self.start()
        self.post('/api/rounds',409,course=1,minutes=5)
        self.post(first+'/mark',number='T001',method='manual')
        self.now+=1
        self.assertFalse(self.post(first+'/mark',number='T001',method='manual')['changed'])
        self.post(first+'/mark',number='T002',method='leave')
        self.assertEqual(self.post(first+'/end')['present'],2)
        self.post(first+'/mark',409,number='T003',method='manual')
        second=self.start()
        self.assertNotEqual(first,second)
        self.post(second+'/end')
        self.boot()
        self.assertEqual(self.get(first).json['present'],2)
        self.assertEqual(self.get(second).json['absent'],3)
        self.post(first+'/correct',400,number='T002',method='absent')
        self.post(first+'/correct',number='T002',method='absent',note='误点')
        self.assertEqual(self.get(first).json['present'],1)
        self.assertIn('误点',self.get('/reports?id=1').text)
        self.assertEqual(self.get(second).json['present'],0)

    def test_deadline_and_early_end(self):
        p=self.start(minutes=1)
        self.now+=59
        self.post(p+'/mark',number='T001',method='manual')
        self.now+=1
        self.post(p+'/mark',409,number='T002',method='manual')
        self.assertEqual(self.get(p).json['ended'],self.now)
        self.assertEqual(self.get(p).json['present'],1)
        q=self.start(minutes=10)
        self.assertEqual(self.post(q+'/end')['stop'],'手动结束')
        third=self.start(minutes=1)
        self.now+=90
        self.boot()
        self.assertEqual(self.get(third).json['ended'],self.now-30)

    def test_delete_completed_round(self):
        self.boot(TestEngine(512))
        self.post('/api/classes/1/face',number='T001',name='学生甲',consent=True,image=sample_jpeg())
        first=self.start()
        self.post(first+'/mark',number='T001',method='manual')
        self.post(first+'/end')
        second=self.start()
        self.post(second+'/mark',number='T002',method='leave')
        self.post(second+'/delete',409,confirm=True)
        for url in ['/','/reports']:
            page=self.get(url).text
            self.assertIn('data-delete-round="1"',page)
            self.assertIn('>删除场次</button>',page)
            self.assertNotIn('data-delete-round="2"',page)
            self.assertIn('无法撤销',page)
        self.post(second+'/end')
        self.post(second+'/correct',number='T003',method='manual',note='补签')
        url=second+'/delete'
        self.post(url,400)
        self.post(url,400,confirm='true')
        guest=self.app.test_client()
        self.assertEqual(guest.post(url,json={'confirm':True},headers={'Origin':HOST},base_url=HOST).status_code,401)
        self.assertEqual(self.c.get(url,base_url=HOST).status_code,405)
        self.assertEqual(self.get(second).json['present'],2)
        self.assertEqual(self.post(url,confirm=True),{'deleted':2})
        self.post(url,404,confirm=True)
        for suffix in ['', '/export']:
            self.assertEqual(self.c.get(second+suffix,base_url=HOST).status_code,404)
        self.boot()
        self.assertEqual(self.get(first).json['present'],1)
        self.assertIn('data-remove="T001"',self.get('/students').text)
        self.assertNotIn('data-delete-round="2"',self.get('/reports').text)
        with store.transaction(self.path) as (db,_):
            self.assertEqual([r['id'] for r in store.history(db)],[1])
            self.assertEqual(db.execute('SELECT DISTINCT rid FROM changes').fetchall()[0][0],1)
            self.assertEqual(db.execute('SELECT count(*) FROM changes WHERE rid=2').fetchone()[0],0)
            self.assertEqual(db.execute('SELECT count(*) FROM marks WHERE rid=2').fetchone()[0],0)
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(),[])
        self.post(first+'/delete',confirm=True)
        self.assertIn('还没有签到记录',self.get('/reports').text)
        self.assertEqual(self.start(),'/api/rounds/3')

    def test_rosters_and_scopes(self):
        self.post('/api/classes',400,subject='课程',title='一班',roster='001 甲\n001 乙')
        course=self.post('/api/classes',subject='测试课',title='同名班',roster='学号,姓名\n001,小林\n002\t小林')['course']
        p=self.start(course)
        q=self.start()
        self.post(p+'/mark',404,number='T001',method='manual')
        self.post(p+'/mark',number='001',method='manual')
        self.assertEqual(self.post(p+'/mark',number='001',method='absent')['present'],0)
        self.post(p+'/mark',number='002',method='leave')
        self.assertEqual(self.get(q).json['present'],0)
        self.post('/api/classes',409,course=course,roster='003 学生丙')
        self.post(p+'/end')
        self.post('/api/classes',course=course,roster='003 学生丙')
        self.assertEqual(self.get(p).json['total'],2)
        self.assertEqual(self.get(self.start(course)).json['total'],1)
        for scope,num in [('present','002'),('absent','001')]:
            r=self.get(p+'/export?scope='+scope)
            rows=list(csv.reader(io.StringIO(r.data.decode("utf-8-sig"))))
            self.assertEqual(len(rows),2)
            self.assertEqual(rows[1][5:7],[num,'小林'])
        self.assertIn('请假代签',self.get(p+'/export?q=002').data.decode("utf-8-sig"))

    def test_ui(self):
        p=self.start()
        for url in ['/login','/','/attend','/students','/reports','/attend?id=1']:
            page=self.get(url).text
            self.assertIn('lang="zh-CN" data-theme="light"',page)
            self.assertEqual(page.count('/static/js/sidebar.js'),1)
        for url in ['/students','/attend?id=1']:
            page=self.get(url)
            self.assertIn('camera=(self), microphone=()',page.headers['Permissions-Policy'])
            self.assertIn('id="cameraSelect"',page.text)
            self.assertIn('id="refreshCameras"',page.text)
            self.assertLess(page.text.index('/static/js/camera.js'),page.text.index('/static/js/workspace.js'))
        with self.get('/static/js/camera.js') as js:
            self.assertIn('createCameraPicker',js.text)
        self.assertIn('确认授权并开始连续签到',self.get('/attend?id=1').text)
        self.assertIn('拍摄并保存模板',self.get('/students').text)
        self.assertNotIn('id="endScanRound"',self.get('/students').text)
        self.post(p+'/end')
        report=self.get('/reports?id=1')
        self.assertIn('更正签到记录',report.text)
        self.assertNotIn('id="cameraSelect"',report.text)
        self.assertIn('camera=()',report.headers['Permissions-Policy'])
        self.assertEqual(self.app.test_client().get(p,base_url=HOST).status_code,401)

    def test_face_offline(self):
        from core import recognition
        from core.faces import FaceService
        import base64
        import numpy as np
        import cv2
        frame=np.zeros((480,640,3),np.uint8)
        self.assertIsNone(recognition._detect_faces(frame))
        self.assertEqual(recognition._get_recognizer().feature(frame[:112,:112].copy()).size,128)
        blank='data:image/jpeg;base64,'+base64.b64encode(cv2.imencode('.jpg',frame)[1]).decode()
        p=self.start()
        self.assertIn('未检测到人脸',self.post(p+'/match',422,image=blank)['error'])
        self.assertEqual(self.get(p).json['present'],0)
        service=FaceService()
        for scores in [[(.65,'001'),(.63,'002')],[(.30,'001')]]:
            with patch.object(service,'_scores',return_value=scores), self.assertRaises(store.Problem):
                service.identify(None,1,None)

    def test_side_by_side_faces_skip_enrolment_and_attendance(self):
        from core import recognition
        import numpy as np
        url='/api/classes/1/face'
        image=sample_jpeg()
        data=dict(number='T001',name='学生甲',consent=True,image=image)
        faces=np.zeros((2,15),dtype='float32')
        faces[:,:4]=[[15,30,30,40],[55,30,30,40]]
        faces[:,14]=.95
        with patch.object(recognition,'_detect_faces',return_value=faces), \
                patch.object(recognition,'_get_recognizer') as recognizer:
            message=self.post(url,422,**data)['error']
            self.assertIn('检测到多人',message)
            self.assertIn('靠近摄像头',message)
            self.assertNotIn('data-remove="T001"',self.get('/students').text)
            recognizer.assert_not_called()
        with patch.object(recognition,'get_embedding',return_value=np.ones(128,dtype='float32')):
            self.post(url,**data)
        p=self.start()
        with patch.object(recognition,'_detect_faces',return_value=faces), \
                patch.object(recognition,'_get_recognizer') as recognizer:
            hint=self.post(p+'/match',422,continuous=True,image=image)['error']
            self.assertIn('靠近摄像头',hint)
            self.assertIn('稍往后站',hint)
            recognizer.assert_not_called()
        with patch.object(recognition,'_detect_faces',return_value=faces[:1]):
            self.assertIn('画面模糊',self.post(p+'/match',422,continuous=True,image=image)['error'])
        self.assertEqual(self.get(p).json['present'],0)

    def test_foreground_face_only_during_attendance(self):
        from core import recognition
        import numpy as np
        image=sample_jpeg()
        # 100x100 synthetic image. The smallest face comes first and has
        # the highest detection score, so detector order must not decide.
        faces=np.zeros((3,15),dtype='float32')
        faces[:,:4]=[[3,12,10,14],[30,25,40,50],[85,32,14,28]]
        faces[:,14]=[.99,.92,.88]
        data=dict(number='T001',name='学生甲',consent=True,image=image)
        url='/api/classes/1/face'
        with patch.object(recognition,'_detect_faces',return_value=faces) as detect, \
                patch.object(recognition,'is_blurry',return_value=False) as blur, \
                patch.object(recognition,'_get_recognizer') as factory:
            model=factory.return_value
            vec=np.eye(128,dtype='float32')
            model.feature.return_value=vec[0]
            self.assertIn('录入时检测到多人',self.post(url,422,for_attendance=True,**data)['error'])
            model.feature.assert_not_called()
            detect.return_value=faces[1:2]
            self.post(url,**data)
            p=self.start()
            detect.return_value=faces
            model.reset_mock()
            match=self.post(p+'/match',continuous=True,image=image)
            self.assertEqual(match['number'],'T001')
            self.assertEqual(blur.call_args.args[0].shape,(50,40,3))
            np.testing.assert_array_equal(model.alignCrop.call_args.args[1],faces[1])
            self.assertEqual(model.feature.call_count,1)
            # An unknown foreground face cannot fall back to a known bystander.
            model.feature.side_effect=[vec[1],vec[0]]
            self.post(p+'/match',422,continuous=True,image=image)
            self.assertEqual(model.feature.call_count,2)
            blur.return_value=True
            self.assertIn('画面模糊',self.post(p+'/match',422,continuous=True,image=image)['error'])
            self.assertEqual(model.feature.call_count,2)
            self.assertEqual(self.get(p).json['present'],0)

    def test_queue_framing(self):
        from core import recognition
        from core.face_engine import InvalidFrame
        import numpy as np
        front=(220,120,200,240)
        far=(35,65,58,74)
        edge=(-20,140,75,105)
        def select(*boxes):
            return recognition._attendance_face(np.array(boxes,dtype='float32'),640,480)
        for boxes in [(front,), (far,front), (edge,front,far), (front,far,edge)]:
            np.testing.assert_array_equal(select(*boxes),front)
        for boxes in [
                (far,), ((300,210,40,60),), ((12,150,155,190),),
                (front,(425,150,175,185)),  # similar areas
                (front,(540,138,65,210)),   # thin but similarly tall profile
                (front,(310,210,60,80)),    # overlapping faces
                ((5,80,210,255),far),       # largest is off centre
                ((180,-10,240,350),far),    # primary face is cropped
                ((285,190,70,100),(30,70,25,35))]:
            with self.subTest(boxes=boxes), self.assertRaises(InvalidFrame):
                select(*boxes)

    def test_synthetic_features(self):
        from core import face_templates as templates
        from core.face_engine import SFaceEngine, LEGACY_KEY
        import numpy as np
        vec=np.eye(128,dtype='float32')[0]
        protected=templates.protect(vec.tobytes())
        self.assertNotEqual(protected,vec.tobytes())
        self.assertEqual(templates.protect(protected,True),vec.tobytes())
        self.assertEqual(SFaceEngine.profile.template_key,LEGACY_KEY)
        with patch('core.recognition.get_embedding',return_value=vec):
            url='/api/classes/1/face'
            jpeg=sample_jpeg()
            self.post(url,number='T001',name='学生甲',consent=True,image=jpeg)
            self.post(url,409,number='T002',name='学生乙',consent=True,image=jpeg)
            self.boot()
            p=self.start()
            match=self.post(p+'/match',image=jpeg)
            self.assertEqual(match['number'],'T001')
            self.assertEqual(self.get(p).json['present'],0)
            self.post(p+'/mark',number=match['number'],method='face',token=match['token'])
            self.assertEqual(self.post(p+'/end')['present'],1)
            self.post(url,number='T001',name='学生甲',remove=True)

    def test_legacy_template(self):
        from core.face_templates import protect
        from core.face_engine import SFaceEngine
        import numpy as np
        vec=np.zeros(128,dtype='float32')
        vec[0]=1
        # Write precisely the original layout, without going through the new encoder.
        old=protect(vec.tobytes())
        with store.transaction(self.path) as (db,_):
            db.execute("UPDATE roster SET feature=? WHERE number='T001'",(old,))
        self.boot()
        p=self.start()
        with patch.object(SFaceEngine,'extract_for_attendance',return_value=vec):
            self.assertEqual(self.post(p+'/match',image=sample_jpeg())['number'],'T001')
        with store.transaction(self.path) as (db,_):
            self.assertEqual(db.execute("SELECT feature FROM roster WHERE number='T001'").fetchone()[0],old)
        # Same size does not imply compatible weights.
        other=TestEngine(128)
        self.boot(other)
        self.post(p+'/match',409,image=sample_jpeg())
        self.assertEqual(other.calls,0)
        self.assertEqual(self.post(p+'/mark',number='T001',method='manual')['present'],1)

    def test_template_corruption(self):
        from core import face_templates as templates
        from core.face_engine import SFaceEngine
        profile=SFaceEngine.profile
        header=templates.MAGIC+profile.template_key.encode('ascii')+b'\0'
        for raw in (b'truncated',header+b'x',header+bytes(512)):
            with self.assertRaises(store.Problem):
                templates.load(templates.protect(raw),profile)

    def test_replace_engine(self):
        jpeg=sample_jpeg()
        url='/api/classes/1/face'
        first=dict(number='T001',name='学生甲',consent=True,image=jpeg)
        second=dict(number='T002',name='学生乙',consent=True,image=jpeg)
        engine=TestEngine(512)
        self.boot(engine)
        self.post(url,**first)
        engine.score=.60  # below the new duplicate threshold, above the original one
        engine.identity=2
        self.post(url,**second)
        engine.identity=1
        self.boot(engine)
        p=self.start()
        engine.score=.70
        self.post(p+'/match',422,image=jpeg)
        engine.score=1.0
        result=self.post(p+'/match',image=jpeg)
        self.assertEqual(result['number'],'T001')
        self.post(p+'/mark',409,number='T002',method='face',token=result['token'])
        self.post(p+'/mark',number='T001',method='face',token=result['token'])
        self.post(p+'/end')
        newer=TestEngine(512,version='v2')
        self.boot(newer)
        p=self.start()
        self.post(p+'/match',409,image=jpeg)
        self.assertEqual(newer.calls,0)
        self.post(p+'/end')
        self.post(url,**first)
        p=self.start()
        self.post(p+'/match',409,image=jpeg)  # T002 still needs re-enrolment
        self.post(p+'/end')
        self.post(url,number='T002',name='学生乙',remove=True)
        self.assertEqual(self.post(self.start()+'/match',image=jpeg)['number'],'T001')

    def test_engine_failures_and_manual_fallback(self):
        import numpy as np
        engine=TestEngine(512)
        self.boot(engine)
        url='/api/classes/1/face'
        data=dict(number='T001',name='学生甲',consent=True,image=sample_jpeg())
        for bad in (np.ones(128),np.zeros(512),np.full(512,np.nan)):
            with patch.object(engine,'extract',return_value=bad):
                self.post(url,422,**data)
        self.post(url,**data)
        p=self.start()
        with patch.object(engine,'extract',side_effect=RuntimeError('model unavailable')):
            self.post(p+'/match',503,image=data['image'])
        engine.score=float('nan')
        self.post(p+'/match',503,image=data['image'])
        self.assertEqual(self.get(p).json['present'],0)
        self.assertEqual(self.post(p+'/mark',number='T001',method='manual')['present'],1)

    def test_without_face_modules(self):
        with patch.dict(sys.modules,{'core.faces':None,'core.recognition':None,'cv2':None}):
            self.boot()
            p=self.start()
            self.post(p+'/match',503,image='unused')
            self.post(p+'/mark',number='T001',method='manual')
            self.assertEqual(self.post(p+'/end')['present'],1)
            self.assertIn('T001',self.get(p+'/export').text)

    def test_continuous_scan(self):
        engine=TestEngine(512)
        self.boot(engine)
        image=sample_jpeg()
        empty=self.start()
        self.post(empty+'/match',409,continuous=True,image=image)
        self.post(empty+'/end')
        self.post('/api/classes/1/face',number='T001',name='学生甲',image=image,consent=True)
        p=self.start(minutes=1)
        def scan(status=200):
            return self.post(p+'/match',status,continuous=True,image=image)

        self.post(p+'/mark',number='T001',method='leave')
        self.assertEqual(scan(),{'alreadySigned':True,'name':'学生甲'})
        self.assertEqual(self.get(p).json['records'][0]['method'],'leave')
        self.post(p+'/mark',number='T001',method='manual')
        self.assertEqual(scan(),{'alreadySigned':True,'name':'学生甲'})
        self.assertEqual(self.get(p).json['records'][0]['method'],'manual')
        self.post(p+'/mark',number='T001',method='absent')
        scan()
        match=scan()
        self.assertEqual(self.get(p).json['present'],0)
        mark=dict(number='T001',method='face',token=match['token'])
        self.assertTrue(self.post(p+'/mark',**mark)['changed'])
        self.assertFalse(self.post(p+'/mark',**mark)['changed'])
        self.assertEqual(scan(),{'alreadySigned':True,'name':'学生甲'})
        self.post(p+'/mark',number='T001',method='absent')
        late=scan()
        self.now+=60
        self.post(p+'/mark',409,number='T001',method='face',token=late['token'])
        scan(409)
        self.assertEqual(self.get(p).json['present'],0)


def sample_jpeg():
    import base64
    from PIL import Image
    buf=io.BytesIO()
    Image.new('RGB',(100,100)).save(buf,format='JPEG')
    return 'data:image/jpeg;base64,'+base64.b64encode(buf.getvalue()).decode()


class TestEngine:
    """Synthetic features and adjustable scores, never loaded by the app."""
    def __init__(self,dimensions,version='v1'):
        from core.face_engine import Profile
        self.profile=Profile('synthetic',version,dimensions,.90,.12,.80)
        self.score=1.0
        self.calls=0
        self.identity=1

    def extract(self,bgr):
        import numpy as np
        return np.full(self.profile.dimensions,self.identity,dtype='float32')

    def similarity(self,probe,saved):
        self.calls+=1
        return self.score if saved[0]==1 else 0.0


if __name__=='__main__':
    unittest.main(verbosity=2)
