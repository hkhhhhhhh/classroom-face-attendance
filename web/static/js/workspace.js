'use strict';
const $ = id => document.getElementById(id);
const main = document.querySelector('main');
const rid = Number(main.dataset.id);
const cid = Number(main.dataset.course);
const path = '/api/rounds/' + rid;
const methods = {absent:'未签到', manual:'手动签到', face:'刷脸签到', leave:'请假代签'};
const initial = $('initial');
let state = initial ? JSON.parse(initial.textContent) : null;
let scope = 'all', waiting = false, polling = false, version = 0;
let serverOffset = state ? state.now * 1000 - Date.now() : 0;

function notify(message, type='success') {
  $('toastContainer').replaceChildren();
  window.showToast(message,type);
}
function fail(error) {
  const box = document.querySelector('dialog[open] .error');
  if (box) box.textContent=error.message;
  else notify(error.message,'error');
}
async function api(url, body) {
  let response;
  try {
    response = await fetch(url, body === undefined ? {} : {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    });
  } catch {
    throw new Error('无法连接本机服务，请确认启动窗口仍在运行。');
  }
  if(response.status===401) location.assign('/login');
  if(!response.headers.get('Content-Type')?.includes('application/json')) throw new Error('请求失败，请重试。');
  const result=await response.json();
  if(!response.ok) throw new Error(result.error || '操作失败，请刷新后重试。');
  return result;
}
async function run(action) {
  if(waiting) return;
  waiting=true;
  version++;
  const box=document.querySelector('dialog[open] .error');
  if(box) box.textContent='';
  try { await action(); } catch(error) {fail(error);}
  finally {waiting=false;}
}
function openDialog(id) {
  const dialog=$(id);
  dialog.querySelector('.error').textContent='';
  dialog.showModal();
}
document.querySelectorAll('[data-close]').forEach(button=>{
  button.onclick=()=>button.closest('dialog').close();
});

if($('rosterCourse')){
  $('rosterCourse').onchange=e=>location.assign('/students?course='+e.target.value);
  const original=$('list').value;
  let editing=false;
  function editRoster(edit){
    editing=edit;
    const course=$('rosterCourse').selectedOptions[0];
    if(edit && course.dataset.active) return notify('请先结束本班签到。','info');
    $('editorTitle').textContent=edit?'编辑名单':'新建班级';
    $('subject').disabled=$('title').disabled=edit;
    $('subject').parentElement.hidden=$('title').parentElement.hidden=edit;
    $('list').value=edit?original:'';
    if(!edit) $('subject').value=$('title').value='';
    openDialog('editor');
  }
  $('create').onclick=()=>editRoster(false);
  $('edit').onclick=()=>editRoster(true);
  $('rosterForm').onsubmit=e=>{
    e.preventDefault();
    if(editing&&!confirm('用当前完整名单更新本班？移除或改名的学生将同时移除人脸模板，历史签到不受影响。'))return;
    run(async()=>{
      const result=await api('/api/classes',{course:editing?cid:null,subject:$('subject').value,
        title:$('title').value,roster:$('list').value});
      location.assign('/students?course='+result.course);
    });
  };
}
if($('newRound')){
  const form=$('newRound');
  function mode(){
    const active=$('course').selectedOptions[0].dataset.active;
    const timed=form.elements.mode.value==='timer';
    $('duration').hidden=$('minutes').disabled=!!active||!timed;
    form.querySelector('fieldset').hidden=!!active;
    $('start').textContent=active?'继续签到':'开始签到';
    $('hint').textContent=active?'该班已有进行中的场次。':timed?'到时自动结束，老师也可提前停止。':'由老师手动结束，关闭浏览器后仍可继续。';
  }
  form.onchange=mode;
  mode();
  form.onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      const active=$('course').selectedOptions[0].dataset.active;
      const id=active||(await api('/api/rounds',{course:Number($('course').value),minutes:$('minutes').disabled?0:Number($('minutes').value)})).id;
      location.assign('/attend?id='+id);
    });
  };
}
if($('historyDay')){
  function filter(){
    let count=0;
    document.querySelectorAll('tr[data-history]').forEach(row=>{
      row.hidden=!!(($('historyCourse').value&&$('historyCourse').value!==row.dataset.history)||
        ($('historyDay').value&&$('historyDay').value!==row.dataset.day));
      if(!row.hidden)count++;
    });
    $('noHistory').hidden=count>0||!document.querySelector('tr[data-history]');
  }
  $('historyDay').onchange=$('historyCourse').onchange=filter;
  $('clear').onclick=()=>{$('historyCourse').value=$('historyDay').value='';filter();};
}

function makeButton(text, fn, style='secondary'){
  const button=document.createElement('button');
  button.type='button';
  button.textContent=text;
  button.className='btn btn-sm btn-'+style;
  button.onclick=fn;
  return button;
}
function render(){
  for(const key of ['total','present','absent'])$(key).textContent=state[key];
  $('percent').textContent=(100*state.present/state.total).toFixed(1)+'%';
  const query=$('search').value.trim().toLowerCase();
  const list=state.records.filter(s=>
    (scope==='all'||(scope==='absent')===(s.method==='absent'))&&
    (s.name.toLowerCase().includes(query)||s.number.toLowerCase().includes(query)));
  $('shown').textContent='当前显示 '+list.length+' 人 · 请假代签 '+list.filter(s=>s.method==='leave').length+' 人';
  $('export').href=path+'/export?'+new URLSearchParams({scope,q:query});
  const frag=document.createDocumentFragment();
  for(const s of list){
    const row=document.createElement('tr');
    const signed=s.method!=='absent';
    row.insertCell().textContent=s.number;
    row.insertCell().textContent=s.name;
    const badge=document.createElement('span');
    badge.className='badge '+(signed?'badge-green':'badge-amber');
    badge.textContent=signed?'已签到':'未签到';
    row.insertCell().append(badge);
    row.insertCell().textContent=signed?methods[s.method]:'—';
    row.insertCell().textContent=s.marked?new Date(s.marked*1000).toLocaleTimeString('zh-CN',{hour12:false}):'—';
    const actions=row.insertCell();
    if(state.ended)actions.append(makeButton('更正',()=>correct(s)));
    else if(signed)actions.append(makeButton('撤销',()=>mark(s,'absent')));
    else actions.append(makeButton('签到',()=>mark(s,'manual'),'primary'),makeButton('请假代签',()=>mark(s,'leave')));
    frag.append(row);
  }
  if(!list.length){
    const cell=document.createElement('tr').insertCell();
    cell.colSpan=6;
    cell.textContent='当前筛选条件下没有学生。';
    frag.append(cell.parentElement);
  }
  $('roll').replaceChildren(frag);
}
function mark(s,method){
  return run(async()=>{
    state=await api(path+'/mark',{number:s.number,method,token:s.token});
    if(method==='face')$('camera').close();
    render();
    notify(s.name+' · '+(state.changed?(method==='absent'?'已撤销签到':methods[method]+'成功'):'无需重复签到'));
  });
}
function correct(s){
  $('who').textContent=s.number+'　'+s.name+'　当前为'+methods[s.method];
  $('method').value=s.method==='absent'?'manual':'absent';
  $('note').value='';
  $('changeForm').onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      await api(path+'/correct',{number:s.number,method:$('method').value,note:$('note').value});
      location.reload();
    });
  };
  openDialog('correction');
}
let picker=null;
function stopCamera(){
  picker?.stop();
}
function showResult(){
  stopCamera();
  location.replace('/reports?id='+rid);
}
async function refresh(){
  if(waiting||polling||state.ended)return;
  polling=true;
  const ticket=version;
  try{
    const current=await api(path);
    if(ticket!==version)return;
    if(current.ended)return showResult();
    serverOffset=current.now*1000-Date.now();
    if(JSON.stringify(current.records)!==JSON.stringify(state.records)){state=current;render();}
  }catch(error){fail(error);}
  finally{polling=false;}
}
function tick(){
  if(!state.deadline||state.ended)return;
  const remaining=Math.max(0,Math.ceil((state.deadline*1000-Date.now()-serverOffset)/1000));
  $('countdown').textContent='剩余 '+Math.floor(remaining/60)+' 分 '+remaining%60+' 秒';
  if(!remaining){ stopCamera();refresh(); }
}
if(state){
  render();
  $('search').oninput=render;
  document.querySelectorAll('[data-scope]').forEach(el=>el.onclick=()=>{
    scope=el.dataset.scope;
    document.querySelectorAll('[data-scope]').forEach(b=>b.setAttribute('aria-pressed',String(b===el)));
    render();
  });
  if(!state.ended){
    $('end').onclick=()=>{
      if(confirm('确认结束本场签到并生成报表？'))run(async()=>{await api(path+'/end',{});showResult();});
    };
    setInterval(refresh,3500);
    setInterval(tick,1000);
    tick();
  }
}

if($('camera')){
  const dialog=$('camera');
  const video=$('video');
  let target=null, match=null;
  if(typeof createCameraPicker==='function' && $('cameraSelect'))picker=createCameraPicker(dialog,()=>{
    match=null;
    $('matchText').textContent='';
    $('approve').hidden=true;
  });
  function camera(person){
    if(!picker)return notify('摄像头组件未加载。请重启 Start-Web.cmd，用新网址登录。','error');
    target=person;
    $('cameraTitle').textContent=target?'录入人脸 · '+target.name+' '+target.number:'刷脸签到';
    $('capture').textContent=target?'拍摄并保存模板':'拍摄识别';
    openDialog('camera');
    picker.prepare();
  }
  dialog.onclose=()=>{if(!dialog.open)stopCamera();};
  window.addEventListener('pagehide',stopCamera);
  document.addEventListener('visibilitychange',()=>{if(document.hidden&&dialog.open)dialog.close();});
  if($('openScan'))$('openScan').onclick=()=>camera(null);
  document.querySelectorAll('[data-enroll]').forEach(b=>b.onclick=()=>camera({number:b.dataset.enroll,name:b.dataset.name}));
  document.querySelectorAll('[data-remove]').forEach(b=>b.onclick=()=>{
    if(confirm('确认移除 '+b.dataset.name+' 的人脸模板？后续刷脸需重新录入。'))run(async()=>{
      await api('/api/classes/'+cid+'/face',{number:b.dataset.remove,name:b.dataset.name,remove:true});
      location.reload();
    });
  });
  $('capture').onclick=()=>run(async()=>{
    const stream=picker.stream;
    match=null;
    $('approve').hidden=true;
    $('matchText').textContent='';
    dialog.querySelector('.error').textContent='';
    if(!stream||!video.videoWidth)throw new Error('请等画面稳定后再拍摄。');
    const frame=document.createElement('canvas');
    frame.width=640;
    frame.height=Math.round(640*video.videoHeight/video.videoWidth);
    frame.getContext('2d').drawImage(video,0,0,frame.width,frame.height);
    const image=frame.toDataURL('image/jpeg',0.9);
    if(target){
      await api('/api/classes/'+cid+'/face',{...target,image,consent:true});
      stopCamera();
      location.reload();
    }else{
      const result=await api(path+'/match',{image});
      if(picker.stream!==stream||!dialog.open)return;
      match=result;
      $('matchText').textContent='请核对本人及学号　'+match.name+' · '+match.number+'（20 秒内确认）';
      $('approve').hidden=false;
    }
  });
  $('approve').onclick=()=>{if(match)mark(match,'face');};
}
