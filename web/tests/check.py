"""Run with .venv python -I -B -X utf8 web/tests/check.py. No camera or real student data."""
import csv
import io
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

WEB = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(WEB))
from app import create_app
from core import store
HOST = 'http://127.0.0.1'


class WebTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=WEB.parent/"work"/"tmp")
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/"test.sqlite3"
        self.now = int(time.time())
        self.boot()

    def boot(self):
        self.app = create_app(self.path,"temporary",lambda:self.now)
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
            self.assertIn('lang="zh-CN"',self.get(url).text)
        for url in ['/students','/attend?id=1']:
            page=self.get(url)
            self.assertIn('camera=(self), microphone=()',page.headers['Permissions-Policy'])
            self.assertIn('id="cameraSelect"',page.text)
            self.assertIn('id="refreshCameras"',page.text)
            self.assertLess(page.text.index('/static/js/camera.js'),page.text.index('/static/js/workspace.js'))
        with self.get('/static/js/camera.js') as js:
            self.assertIn('createCameraPicker',js.text)
        self.post(p+'/end')
        report=self.get('/reports?id=1')
        self.assertIn('更正签到记录',report.text)
        self.assertNotIn('id="cameraSelect"',report.text)
        self.assertIn('camera=()',report.headers['Permissions-Policy'])
        self.assertEqual(self.app.test_client().get(p,base_url=HOST).status_code,401)

    def test_face_offline(self):
        from core import faces
        import base64
        import numpy as np
        import cv2
        frame=np.zeros((480,640,3),np.uint8)
        self.assertIsNone(faces.recognition._detect_faces(frame))
        self.assertEqual(faces.recognition._get_recognizer().feature(frame[:112,:112].copy()).size,128)
        blank='data:image/jpeg;base64,'+base64.b64encode(cv2.imencode('.jpg',frame)[1]).decode()
        p=self.start()
        self.post(p+'/match',422,image=blank)
        self.assertEqual(self.get(p).json['present'],0)
        with self.assertRaises(store.Problem):
            faces.candidate([(.65,'001'),(.63,'002')])
        with self.assertRaises(store.Problem):
            faces.candidate([(.30,'001')])

    def test_synthetic_features(self):
        from core import faces
        import numpy as np
        vec=np.eye(128,dtype='float32')[0]
        protected=faces.protect(vec.tobytes())
        self.assertNotEqual(protected,vec.tobytes())
        self.assertEqual(faces.protect(protected,True),vec.tobytes())
        with patch.object(faces,'feature',return_value=vec):
            url='/api/classes/1/face'
            self.post(url,number='T001',name='学生甲',consent=True)
            self.post(url,409,number='T002',name='学生乙',consent=True)
            p=self.start()
            match=self.post(p+'/match',image='synthetic')
            self.assertEqual(match['number'],'T001')
            self.assertEqual(self.get(p).json['present'],0)
            self.post(p+'/mark',number=match['number'],method='face',token=match['token'])
            self.assertEqual(self.post(p+'/end')['present'],1)
            self.post(url,number='T001',name='学生甲',remove=True)


if __name__=='__main__':
    unittest.main(verbosity=2)
