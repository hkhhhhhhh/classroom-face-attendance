// Run with node --test web/tests/camera.test.cjs. No hardware or network access.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../static/js/camera.js'),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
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
