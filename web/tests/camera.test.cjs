// Run with node --test web/tests/camera.test.cjs. No hardware or network access.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../static/js/camera.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('registration and login submit only a username and password and open the dashboard',async()=>{
  const template=fs.readFileSync(path.join(__dirname,'../templates/login.html'),'utf8');
  const script=template.split('<script>')[1].split('</script>')[0];
  for(const action of ['register','login']){
    let submit,posted;
    const form={dataset:{action},addEventListener:(_,fn)=>{submit=fn;}};
    const els={loginForm:form,usernameInput:{value:'  周一组 '},passwordInput:{value:'Sample-pass'},
      pwToggle:{addEventListener(){}},loginBtn:{},loginError:{classList:{add(){},remove(){}}},loginErrorText:{}};
    const window={location:{}};
    vm.runInNewContext(script,{window,document:{getElementById:id=>els[id]},fetch:async(url,options)=>{
      posted=[url,JSON.parse(options.body)];
      return {json:async()=>({success:true,redirect:'/'})};
    }});
    await submit({preventDefault(){},currentTarget:form});
    assert.deepEqual(posted,['/api/'+action,{username:'周一组',password:'Sample-pass'}]);
    assert.equal(window.location.href,'/');
  }
});
test('a new account can open the first roster editor without an existing course',async()=>{
  const script=fs.readFileSync(path.join(__dirname,'../static/js/workspace.js'),'utf8');
  const els={rosterForm:{},list:{value:''},create:{},editorTitle:{},subject:{parentElement:{}},
    title:{parentElement:{}},editor:{querySelector:()=>({}),showModal(){this.open=true;}}};
  const document={getElementById:id=>els[id],querySelector:q=>q==='main'?{dataset:{course:''}}:null,
    querySelectorAll:()=>[]};
  let posted,redirect;
  vm.runInNewContext(script,{document,URLSearchParams,
    location:{search:'?new=1',assign:url=>{redirect=url;}},
    fetch:async(url,options)=>{
      posted=[url,JSON.parse(options.body)];
      return {ok:true,headers:{get:()=>'application/json'},json:async()=>({course:7})};
    }});
  assert.equal(els.editor.open,true);
  els.subject.value='读书会'; els.title.value='甲组'; els.list.value='A1 小周';
  els.rosterForm.onsubmit({preventDefault(){}});
  await settle();
  assert.deepEqual(posted,['/api/classes',{course:null,subject:'读书会',title:'甲组',roster:'A1 小周'}]);
  assert.equal(redirect,'/students?course=7');
});
test('history deletion is cancellable and confirms only the selected round',async()=>{
  const script=fs.readFileSync(path.join(__dirname,'../static/js/workspace.js'),'utf8');
  const requests=[], removed=[];
  const buttons=['6','5'].map(id=>({
    dataset:{deleteRound:id,courseLabel:'课程'+id,started:'2026-12-21 20:03:14'},
    closest:()=>({remove:()=>removed.push(id)})
  }));
  const dialog={showModal(){this.open=true;},close(){this.open=false;},querySelector:()=>({})};
  const cancel={closest:()=>dialog};
  const els={deleteRound:dialog,deleteTitle:{},deleteCourse:{},deleteTime:{},backupRound:{},confirmDelete:{}};
  const document={
    getElementById:id=>els[id],querySelector:q=>q==='main'?{dataset:{}}:null,
    querySelectorAll:q=>q==='[data-close]'?[cancel]:q==='[data-delete-round]'?buttons:[]
  };
  let reloaded=false;
  vm.runInNewContext(script,{document,location:{reload:()=>{reloaded=true;}},fetch:async(url,opts)=>{
    requests.push([url,opts.method,JSON.parse(opts.body)]);
    return {ok:true,status:200,headers:{get:()=>'application/json'},json:async()=>({deleted:5})};
  }});
  buttons[0].onclick();
  assert.equal(els.deleteCourse.textContent,'课程6');
  assert.equal(els.backupRound.href,'/api/rounds/6/export');
  cancel.onclick();
  assert.equal(dialog.open,false);
  assert.equal(requests.length,0);
  buttons[1].onclick();
  assert.equal(els.deleteTitle.textContent,'删除第 5 场签到？');
  await els.confirmDelete.onclick();
  assert.deepEqual(requests,[['/api/rounds/5/delete','POST',{confirm:true}]]);
  assert.deepEqual(removed,['5']);
  assert.ok(reloaded);
});
test('login and workspace start light and respect a later manual theme selection',()=>{
  const script=fs.readFileSync(path.join(__dirname,'../static/js/sidebar.js'),'utf8');
  const data=new Map([['theme','dark']]);
  function page(login){
    const root=new Map();
    let click;
    vm.runInNewContext(script,{
      localStorage:{getItem:key=>data.get(key),setItem:(k,v)=>data.set(k,v)},
      document:{
        documentElement:{setAttribute:(k,v)=>root.set(k,v),getAttribute:k=>root.get(k)},
        getElementById:id=>login && id==='loginForm',querySelectorAll:()=>[],
        addEventListener:(event,handler)=>{if(event==='click')click=handler;}
      },window:{},setInterval:()=>{}
    });
    return {theme:()=>root.get('data-theme'),toggle:()=>click({target:{closest:()=>true}})};
  }
  const login=page(true);
  assert.equal(login.theme(),'light');
  assert.equal(page(false).theme(),'light');
  login.toggle();
  const workspace=page(false);
  assert.equal(workspace.theme(),'dark');
  workspace.toggle();
  assert.equal(page(true).theme(),'light');
});
const management=fs.readFileSync(path.join(__dirname,'../static/js/management.js'),'utf8');
test('Excel preview requires confirmation to replace draft and preserves it on failure',async()=>{
  const el={xlsx:{},editor:{open:true},list:{value:'001 甲'},importHint:{dataset:{}}};
  let accept=false,fail=false;
  const env={$:id=>el[id],run:fn=>fn(),confirm:()=>accept,
    FileReader:class { readAsDataURL(){this.result='data:application/octet-stream;base64,mock';this.onload();} },
    api:async(path,body)=>{
      assert.equal(path,'/api/classes/preview');
      assert.equal(body.file,'mock');
      if(fail)throw new Error('重复学号');
      return {roster:'002 乙',size:1};
    }};
  vm.runInNewContext(management,env);
  el.xlsx.files=[{name:'虚构.xlsx',size:2000}];
  await el.xlsx.onchange();
  assert.equal(el.list.value,'001 甲');
  accept=true;
  await el.xlsx.onchange();
  assert.equal(el.list.value,'002 乙');
  fail=true;
  await assert.rejects(el.xlsx.onchange(),/重复学号/);
  assert.equal(el.list.value,'002 乙');
});
test('report filters, student details and class export share the selected interval',async()=>{
  const el={};
  for(const key of ['summaryPanel','summaryStatus','summaryRows','summaryCourse','summaryFrom','summaryTo',
    'summarySearch','summaryData','summaryRefresh','noStudents','downloadSummary','studentTitle','studentList'])el[key]={value:''};
  const node=()=>({children:[],append(child){this.children.push(child);},insertCell(){
    const cell=node();this.append(cell);return cell;
  },replaceChildren(fragment){this.children=fragment?.children||[];}});
  Object.assign(el.summaryRows,node());
  Object.assign(el.studentList,node());
  el.summaryCourse.value='3';
  el.summaryFrom.value='2026-03-01';
  el.summaryTo.value='2026-06-30';
  const period='?from=2026-03-01&to=2026-06-30';
  const student={number:'001',name:'甲',manual:1,face:0,present:1,absent:1,total:2,rate:50,leave:0};
  const env={$:id=>el[id],URLSearchParams,waiting:false,makeButton:(_,fn)=>fn,methods:{manual:'手动签到'},
    document:{createElement:node,createDocumentFragment:node},openDialog(){},run:fn=>fn(),
    api:async(path,body)=>{
      if(!body){
        assert.equal(path,'/api/classes/3/summary'+period);
        return {rounds:2,totals:student,students:[student]};
      }
      assert.equal(path,'/api/classes/3/student'+period);
      assert.equal(body.number,'001');
      return {records:[{id:7,stamp:'2026-05-01',method:'manual',markTime:'10:00'}]};
    }};
  vm.runInNewContext(management,env);
  await el.summaryRefresh.onclick();
  assert.equal(el.downloadSummary.href,'/api/classes/3/summary.csv'+period);
  assert.match(el.summaryStatus.textContent,/50%/);
  await el.summaryRows.children[0].children.at(-1).children[0]();
  assert.equal(el.studentList.children[0].href,'/reports?id=7');
  el.summarySearch.value='乙';
  el.summarySearch.oninput();
  assert.equal(el.noStudents.hidden,false);
});
const desktop=[
  {kind:'audioinput',deviceId:'mic',label:'Microphone'},
  {kind:'videoinput',deviceId:'built-in',label:'Integrated Camera'},
  {kind:'videoinput',deviceId:'usb',label:'Full HD webcam'}
];
function fakeStream(){
  const track=Object.assign(new EventTarget(),{
    label:'Full HD webcam',getSettings:()=>({deviceId:'usb'}),
    stop(){this.stopped=true;}
  });
  return {track,getVideoTracks:()=>[track],getTracks:()=>[track]};
}
function setup(){
  const media=new EventTarget();
  const el={cameraSelect:{
    replaceChildren(...items){this.options=items; this.value=items[0].value;},
    add(item){this.options.push(item);}
  },refreshCameras:{},cameraHint:{},enable:{},video:{play:async()=>{}},capture:{},error:{}};
  const dialog={open:true,querySelector:q=>el[q.slice(1)]};
  const requests=[];
  media.enumerateDevices=async()=>desktop;
  media.getUserMedia=async options=>{requests.push(options);return fakeStream();};
  const storage=new Map();
  const env={
    window:{isSecureContext:true},navigator:{mediaDevices:media},
    Option:class {constructor(text,value){Object.assign(this,{text,value});}},
    sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}
  };
  const create=vm.runInNewContext(source+'\ncreateCameraPicker',env);
  const picker=create(dialog,()=>{el.match=null;});
  return {...el,el,media,dialog,picker,requests,storage,env};
}
test('batch enrollment skips students, releases the camera and saves only the current student',async()=>{
  const {env,el,dialog,requests}=setup();
  const sent=[];
  let reloads=0;
  for(const key of ['cameraTitle','batch','queueTools','queueStatus','skipPerson'])el[key]={};
  el.camera=dialog;
  Object.assign(dialog,{open:false,showModal(){this.open=true;},close(){this.open=false;this.onclose();}});
  Object.assign(el.video,{videoWidth:640,videoHeight:480,currentTime:1,readyState:4});
  const buttons=['甲','乙','丙'].map((name,i)=>({dataset:{name,enroll:'00'+(i+1)}}));
  const document=Object.assign(new EventTarget(),{
    getElementById:id=>el[id],
    querySelector:q=>q==='main'?{dataset:{course:4}}:el.error,
    querySelectorAll:q=>q==='[data-ready="0"]'||q==='[data-enroll]'?buttons:[],
    createElement:()=>({getContext:()=>({drawImage(){}}),toDataURL:()=> 'synthetic'})
  });
  Object.assign(env,{document,window:Object.assign(new EventTarget(),{isSecureContext:true}),
    location:{reload(){reloads++;}},
    fetch:async(url,options)=>{
      assert.equal(url,'/api/classes/4/face');
      sent.push(JSON.parse(options.body));
      return {ok:true,status:200,headers:{get:()=>'application/json'},json:async()=>({success:true})};
    }
  });
  const workspace=fs.readFileSync(path.join(__dirname,'../static/js/workspace.js'),'utf8');
  vm.runInNewContext(source+'\n'+workspace,env);
  el.batch.onclick();
  assert.match(el.cameraTitle.textContent,/甲/);
  el.skipPerson.onclick();
  assert.equal(requests.length,0);
  await el.enable.onclick();
  const track=el.video.srcObject.track;
  await el.capture.onclick();
  assert.equal(track.stopped,true);
  assert.equal(el.video.srcObject,null);
  assert.equal(requests.length,1);
  assert.deepEqual(sent,[{number:'002',name:'乙',missingOnly:true,image:'synthetic',consent:true}]);
  assert.match(el.cameraTitle.textContent,/丙/);
  dialog.close();
  assert.equal(reloads,1);
});
test('first permission exposes device names, never opens on refresh',async()=>{
  const s=setup();
  s.media.enumerateDevices=async()=>s.requests.length?desktop:[{kind:'videoinput',deviceId:'',label:''}];
  s.picker.prepare();
  await s.refreshCameras.onclick();
  assert.equal(s.requests.length,0);
  assert.equal(s.cameraSelect.options.length,1);
  await s.enable.onclick();
  await settle();
  assert.equal(s.requests[0].audio,false);
  assert.equal(s.requests[0].video.deviceId,undefined);
  assert.equal(s.cameraSelect.options.length,3);
  assert.equal(s.cameraSelect.value,'usb');
  assert.match(s.cameraHint.textContent,/Full HD webcam/);
  assert.equal(s.capture.hidden,false);
});
test('explicit choice is exact, switching releases hardware and discards candidate',async()=>{
  const s=setup();
  s.picker.prepare();
  await settle();
  s.cameraSelect.value='usb';
  s.cameraSelect.onchange();
  assert.equal(s.requests.length,0);
  await s.enable.onclick();
  await settle();
  assert.equal(s.requests[0].video.deviceId.exact,'usb');
  const live=s.picker.stream;
  s.el.match='candidate';
  s.cameraSelect.value='built-in';
  s.cameraSelect.onchange();
  assert.equal(s.el.match,null);
  assert.equal(live.track.stopped,true);
  assert.equal(s.video.srcObject,null);
  assert.equal(s.capture.hidden,true);
  assert.equal(s.requests.length,1);
  s.picker.prepare();
  await settle();
  assert.equal(s.cameraSelect.value,'built-in');
});
test('disconnect releases preview and refreshes available devices',async()=>{
  const s=setup();
  s.picker.prepare();
  await s.enable.onclick();
  s.media.enumerateDevices=async()=>desktop.slice(0,2);
  s.picker.stream.track.dispatchEvent(new Event('ended'));
  await settle();
  assert.equal(s.picker.stream,null);
  assert.equal(s.cameraSelect.options.length,2);
  assert.match(s.error.textContent,/断开/);
  assert.equal(s.enable.disabled,false);
});
test('a late permission grant cannot replace the next preview',async()=>{
  const s=setup();
  let resolve;
  const get=s.media.getUserMedia;
  s.media.getUserMedia=()=>new Promise(done=>{resolve=done;});
  s.picker.prepare();
  const pending=s.enable.onclick();
  s.dialog.open=false;
  s.picker.stop();
  s.dialog.open=true;
  s.media.getUserMedia=get;
  s.picker.prepare();
  await s.enable.onclick();
  const current=s.picker.stream, late=fakeStream();
  resolve(late);
  await pending;
  assert.equal(late.track.stopped,true);
  assert.equal(s.picker.stream,current);
});
test('no secure camera API disables opening and explains local URL',()=>{
  const s=setup();
  s.env.window.isSecureContext=false;
  s.picker.prepare();
  assert.equal(s.enable.disabled,true);
  assert.match(s.cameraHint.textContent,/127\.0\.0\.1/);
});
for(const [code,clue] of Object.entries({
  NotAllowedError:'网站设置',NotReadableError:'占用',OverconstrainedError:'重新选择',NotFoundError:'连接',AbortError:'中断'
})){
  test(code+' gives a specific hint and allows retry',async()=>{
    const s=setup();
    s.media.getUserMedia=async()=>{throw {name:code};};
    s.picker.prepare();
    await s.enable.onclick();
    assert.ok(s.error.textContent.includes(code));
    assert.ok(s.error.textContent.includes(clue));
    assert.equal(s.capture.hidden,true);
    assert.equal(s.enable.disabled,false);
  });
}

// Exercise the real camera and attendance scripts together using a synthetic
// video clock, a minimal dialog and a simulated signed-match API.
function classroom({changed=true}={}){
  const s=setup(), el=s.el, dialog=s.dialog;
  const timers=new Set(), intervals=new Map(), posted=[];
  let now=100000, nextStudent='A';
  const roster={now:100,deadline:160,present:0,absent:2,total:2,records:
    ['A','B'].map(number=>({number,name:'学生'+number,method:'absent'}))};
  for(const key of ['cameraTitle','matchText','scanTime','scanCount','endScanRound',
    'openScan','end','search','countdown','total','present','absent','percent','shown','export','roll']){
    el[key]={value:'',dataset:{},replaceChildren(){}};
  }
  el.initial={textContent:JSON.stringify(roster)};
  el.camera=dialog;
  Object.assign(el.video,{videoWidth:640,videoHeight:480,currentTime:0,readyState:4});
  Object.assign(dialog,{open:false,showModal(){this.open=true;},close(){this.open=false;this.onclose();}});
  const cell=()=>({append(){}});
  const document=Object.assign(new EventTarget(),{
    hidden:false,getElementById:id=>el[id],
    querySelector:q=>q==='main'?{dataset:{id:1,course:1}}:dialog.open?el.error:null,
    querySelectorAll:()=>[],createDocumentFragment:cell,
    createElement:tag=>tag==='canvas'?{getContext:()=>({drawImage(){}}),toDataURL:()=> 'frame'}:{insertCell:cell}
  });
  const response=(body,status=200)=>({status,ok:status===200,headers:{get:()=>'application/json'},
    json:async()=>structuredClone(body)});
  const env=Object.assign(s.env,{
    document,window:Object.assign(new EventTarget(),{isSecureContext:true}),
    performance:{now:()=>now},Date:class extends Date{static now(){return now;}},
    URLSearchParams,AbortController,confirm:()=>true,
    setTimeout:fn=>{timers.add(fn);return fn;},clearTimeout:fn=>timers.delete(fn),
    setInterval:(fn,ms)=>intervals.set(ms,fn),
    location:{replace:url=>{s.redirect=url;}},
    fetch:async(url,options)=>{
      const body=options.body && JSON.parse(options.body);
      if(url.endsWith('/match')){
        assert.equal(body.continuous,true);
        if(typeof nextStudent==='function')return nextStudent(options.signal);
        if(!nextStudent)return response({error:'请确保画面中只有一张清晰的正脸。'},422);
        const row=roster.records.find(r=>r.number===nextStudent);
        return response(row.method==='absent'?{...row,token:'signed-'+row.number}:{alreadySigned:true,name:row.name});
      }
      if(url.endsWith('/mark')){
        assert.equal(body.token,'signed-'+body.number);
        posted.push(body.number);
        roster.records.find(r=>r.number===body.number).method=body.method;
        roster.present++;
        roster.absent--;
        return response({...roster,changed});
      }
      if(now>=160000 || url.endsWith('/end'))roster.ended=160;
      return response(roster);
    }
  });
  const workspace=fs.readFileSync(path.join(__dirname,'../static/js/workspace.js'),'utf8');
  vm.runInNewContext(source+'\n'+workspace,env);
  el.openScan.onclick();
  return Object.assign(s,{posted,document,timers,response,
    step(student,elapsed=600){
      assert.equal(timers.size,1);
      const [fn]=timers;
      timers.delete(fn);
      now+=elapsed;
      el.video.currentTime+=elapsed/1000;
      nextStudent=student;
      return fn();
    },
    expire(){now=160000;intervals.get(1000)();}
  });
}

test('one authorisation signs two students, skips repeats and keeps the window open',async()=>{
  const s=classroom();
  assert.equal(s.timers.size,0);
  await s.enable.onclick();
  await s.step('A');
  assert.deepEqual(s.posted,[]);
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，签到成功！');
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，已签到。');
  await s.step('B');
  await s.step('B');
  await s.step('B');
  assert.equal(s.el.matchText.textContent,'学生B，签到成功！');
  assert.deepEqual(s.posted,['A','B']);
  assert.match(s.el.scanCount.textContent,/未签 0/);
  assert.equal(s.dialog.open,true);
  assert.equal(s.requests.length,1);
  const track=s.video.srcObject.track;
  s.dialog.close();
  assert.equal(track.stopped,true);
  assert.equal(s.timers.size,0);
});
test('a concurrent sign-in still displays the matched student name',async()=>{
  const s=classroom({changed:false});
  await s.enable.onclick();
  await s.step('A');
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，签到成功！');
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，已签到。');
  assert.deepEqual(s.posted,['A']);
});
test('remaining at the camera never stops scanning, even with legacy nameless replies',async()=>{
  const s=classroom();
  await s.enable.onclick();
  const stream=s.video.srcObject;
  await s.step('A');
  await s.step('A');
  for(let i=0;i<15;i++){
    await s.step(()=>s.response({alreadySigned:true}),900);
    assert.equal(s.video.srcObject,stream);
    assert.equal(s.el.matchText.textContent,'已签到。');
    assert.equal(s.error.textContent,'');
  }
  assert.deepEqual(s.posted,['A']);
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，已签到。');
  await s.step('B');
  await s.step('B');
  assert.deepEqual(s.posted,['A','B']);
  assert.equal(s.requests.length,1);
});
test('unmatched faces keep the hint and scan running until the next match',async()=>{
  const s=classroom();
  await s.enable.onclick();
  const stream=s.video.srcObject;
  const unmatched='没有明确匹配，请重新拍摄或使用手动签到。';
  const blurry='画面模糊，请保持稳定并改善光线。';
  const failed=error=>s.step(()=>s.response({error},422));
  await s.step('A');
  await s.step('A');
  await s.step('B');
  for(const message of [unmatched,unmatched,blurry,'未检测到人脸，请正对摄像头。']){
    await failed(message);
    assert.equal(s.el.matchText.textContent,'未录入人脸信息');
    assert.equal(s.el.matchText.dataset.kind,'wait');
    assert.equal(s.video.srcObject,stream);
    assert.deepEqual(s.posted,['A']);
  }
  await s.step('B');
  assert.match(s.el.matchText.textContent,/正在核对/);
  assert.deepEqual(s.posted,['A']);
  await failed(blurry);
  assert.equal(s.el.matchText.textContent,blurry);
  await failed(unmatched);
  await s.step('A');
  assert.equal(s.el.matchText.textContent,'学生A，已签到。');
  await failed(blurry);
  assert.equal(s.el.matchText.textContent,blurry);
  await failed(unmatched);
  await s.step('B');
  assert.deepEqual(s.posted,['A']);
  await s.step('B');
  assert.equal(s.el.matchText.textContent,'学生B，签到成功！');
  assert.deepEqual(s.posted,['A','B']);
  assert.equal(s.requests.length,1);
});
test('pausing clears an unmatched hint without hiding subsequent camera errors',async()=>{
  const s=classroom();
  await s.enable.onclick();
  const unknown=()=>s.response({error:'没有明确匹配，请重新拍摄或使用手动签到。'},422);
  await s.step(unknown);
  s.capture.onclick();
  s.capture.onclick();
  await s.step(()=>s.response({error:'未检测到人脸'},422));
  assert.equal(s.el.matchText.textContent,'未检测到人脸');
  await s.step(unknown);
  const track=s.video.srcObject.track;
  await s.step(()=>s.response({error:'人脸模块不可用，请使用手动签到。'},503));
  assert.equal(s.error.textContent,'人脸模块不可用，请使用手动签到。');
  assert.equal(track.stopped,true);
  assert.equal(s.timers.size,0);
  assert.deepEqual(s.posted,[]);
});
test('ambiguous foreground prompts the queue to step back and requires two fresh matches',async()=>{
  const s=classroom();
  await s.enable.onclick();
  await s.step('A');
  const message='检测到多人，请当前同学靠近摄像头并居中，其他同学稍往后站。';
  await s.step(()=>s.response({error:message},422));
  assert.equal(s.el.matchText.textContent,message);
  assert.equal(s.el.matchText.dataset.kind,'wait');
  assert.equal(s.dialog.open,true);
  await s.step('A');
  assert.deepEqual(s.posted,[]);
  await s.step('A');
  assert.deepEqual(s.posted,['A']);
  assert.equal(s.el.matchText.dataset.kind,'success');
  assert.equal(s.requests.length,1);
});
test('a different student, bad frame, stale frame and pause each break the match streak',async()=>{
  const s=classroom();
  await s.enable.onclick();
  await s.step('A');
  await s.step('B');
  await s.step(null);
  await s.step('B');
  await s.step('B',5000);
  await s.step('B',0);
  await s.step('B');
  s.capture.onclick();
  assert.equal(s.timers.size,0);
  s.capture.onclick();
  await s.step('B');
  assert.deepEqual(s.posted,[]);
  await s.step('B');
  assert.deepEqual(s.posted,['B']);
});
test('a muted camera invalidates the first match and a service failure releases the stream',async()=>{
  const s=classroom();
  await s.enable.onclick();
  const track=s.video.srcObject.track;
  await s.step('A');
  track.muted=true;
  await s.step('A');
  track.muted=false;
  await s.step('A');
  assert.deepEqual(s.posted,[]);
  await s.step(()=>s.response({error:'人脸模块不可用，请使用手动签到。'},503));
  assert.equal(s.error.textContent,'人脸模块不可用，请使用手动签到。');
  assert.equal(track.stopped,true);
  assert.equal(s.timers.size,0);
  assert.equal(s.dialog.open,true);
});
for(const action of ['close','pause','switch','hidden','deadline','end']){
  test(action+' cancels a delayed second match without recording it',async()=>{
    const s=classroom();
    await s.enable.onclick();
    await s.step('A');
    let finish, pendingSignal;
    const pending=s.step(signal=>new Promise(resolve=>{finish=resolve;pendingSignal=signal;}));
    assert.equal(s.timers.size,0);
    if(action==='close')s.dialog.close();
    if(action==='pause')s.capture.onclick();
    if(action==='switch')s.cameraSelect.onchange();
    if(action==='hidden'){s.document.hidden=true;s.document.dispatchEvent(new Event('visibilitychange'));}
    if(action==='deadline')s.expire();
    if(action==='end')s.el.endScanRound.onclick();
    assert.equal(pendingSignal.aborted,true);
    finish(s.response({number:'A',token:'signed-A'}));
    await pending;
    await settle();
    assert.equal(s.timers.size,0);
    assert.deepEqual(s.posted,[]);
    if(action!=='pause')assert.equal(s.video.srcObject,null);
    if(['deadline','end'].includes(action))assert.equal(s.redirect,'/reports?id=1');
  });
}
