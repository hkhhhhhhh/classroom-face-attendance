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
async function api(url, body, signal) {
  let response;
  try {
    response = await fetch(url, body === undefined ? {} : {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal
    });
  } catch {
    throw new Error('无法连接本机服务，请确认启动窗口仍在运行。');
  }
  if(response.status===401) location.assign('/login');
  if(!response.headers.get('Content-Type')?.includes('application/json')) throw new Error('请求失败，请重试。');
  const result=await response.json();
  if(!response.ok) throw Object.assign(new Error(result.error || '操作失败，请刷新后重试。'),{status:response.status});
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

if($('rosterForm')){
  if($('rosterCourse')) $('rosterCourse').onchange=e=>location.assign('/students?course='+e.target.value);
  const original=$('list').value;
  let editing=false;
  function editRoster(edit){
    editing=edit;
    const course=$('rosterCourse')?.selectedOptions[0];
    if(edit && course.dataset.active) return notify('请先结束本班签到。','info');
    $('editorTitle').textContent=edit?'编辑名单':'新建班级';
    $('subject').disabled=$('title').disabled=edit;
    $('subject').parentElement.hidden=$('title').parentElement.hidden=edit;
    $('list').value=edit?original:'';
    if($('xlsx')){
      $('xlsx').value='';
      $('importHint').textContent=$('importHint').dataset.initial;
      $('copyHint').hidden=true;
    }
    if(!edit) $('subject').value=$('title').value='';
    openDialog('editor');
  }
  $('create').onclick=()=>editRoster(false);
  if($('duplicate'))$('duplicate').onclick=()=>{
    editRoster(false);
    $('subject').value=$('renameSubject').defaultValue;
    $('list').value=original;
    $('copyHint').hidden=false;
    $('title').focus();
  };
  if($('edit')) $('edit').onclick=()=>editRoster(true);
  if(!cid && new URLSearchParams(location.search).get('new')==='1')editRoster(false);
  $('rosterForm').onsubmit=e=>{
    e.preventDefault();
    if(editing&&!confirm('用当前完整名单更新本班？移除或改名的学生将同时移除人脸模板，历史签到不受影响。'))return;
    run(async()=>{
      const result=await api('/api/classes',{course:editing?cid:null,subject:$('subject').value,
        title:$('title').value,roster:$('list').value,...(editing?{previous:original.trimEnd()}:{})});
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

if($('deleteRound')){
  const dialog=$('deleteRound');
  const submit=$('confirmDelete');
  document.querySelectorAll('[data-delete-round]').forEach(button=>{
    button.onclick=()=>{
      if(waiting)return;
      const {deleteRound:id,courseLabel,started}=button.dataset;
      const url='/api/rounds/'+id;
      $('deleteTitle').textContent='删除第 '+id+' 场签到？';
      $('deleteCourse').textContent=courseLabel;
      $('deleteTime').textContent='开始时间　'+started;
      $('backupRound').href=url+'/export';
      submit.onclick=()=>run(async()=>{
        submit.disabled=true;
        try{
          await api(url+'/delete',{confirm:true});
          dialog.close();
          button.closest('tr').remove();
          // Refresh dashboard totals and backfill its eight latest rows.
          if(!$('historyDay') || !document.querySelector('tr[data-history]')){
            location.reload();
            return;
          }
          $('historyDay').onchange();
          if($('summaryPanel')?.open)$('summaryRefresh').click();
          notify('第 '+id+' 场签到已删除');
        }finally{submit.disabled=false;}
      });
      openDialog('deleteRound');
    };
  });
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
  if($('scanCount'))$('scanCount').textContent='已签 '+state.present+' / '+state.total+'　未签 '+state.absent;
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
    state=await api(path+'/mark',{number:s.number,method});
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
  if($('camera')?.open)$('camera').close();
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
  if($('scanTime'))$('scanTime').textContent=$('countdown').textContent;
  if(!remaining){
    stopCamera();
    if($('camera')?.open)$('camera').close();
    refresh();
  }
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
      if(confirm('确认结束本场签到并生成报表？')){
        stopCamera();
        run(async()=>{await api(path+'/end',{});showResult();});
      }
    };
    if($('endScanRound'))$('endScanRound').onclick=$('end').onclick;
    setInterval(refresh,3500);
    setInterval(tick,1000);
    tick();
  }
}

if($('camera')){
  const dialog=$('camera');
  const video=$('video');
  const canvas=document.createElement('canvas');
  let target=null, stopScan=null, lastFrame=-1;

  function show(message,kind='info'){
    const box=$('matchText');
    if(!box)return;
    box.dataset.kind=kind;
    if(box.textContent!==message)box.textContent=message;
  }
  function reset(){
    stopScan?.();
    stopScan=null;
    lastFrame=-1;
    show('');
    canvas.width=0;
  }
  function frame(){
    if(!picker.stream || !video.videoWidth || !video.videoHeight || video.readyState<2)return null;
    const track=picker.stream.getVideoTracks()[0];
    if(!track || track.muted || track.readyState==='ended' || video.paused)return null;
    if(!target && video.currentTime===lastFrame)return null;
    lastFrame=video.currentTime;
    const scale=Math.min(640/video.videoWidth,1280/video.videoHeight);
    canvas.width=Math.round(scale*video.videoWidth);
    canvas.height=Math.round(scale*video.videoHeight);
    canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',0.9);
  }
  async function record(result){
    // A submitted write may finish after a pause. Keep the roster in sync, but
    // never reuse a stale recognition result in another camera session.
    const ticket=++version;
    const updated=await api(path+'/mark',{method:'face',number:result.number,token:result.token});
    if(ticket===version){
      version++;
      state=updated;
      render();
    }
  }
  function beginScan(stream){
    if(target)return;
    $('capture').textContent='暂停识别';
    const active=()=>dialog.open && !document.hidden && picker.stream===stream && !state.ended &&
      (!state.deadline || Date.now()+serverOffset<state.deadline*1000);
    stopScan=startContinuousScan({
      active,
      complete:()=>state.absent===0,
      readFrame:frame,
      identify:(image,signal)=>api(path+'/match',{image,continuous:true},signal),
      record,
      show,
      onError:error=>{
        stopCamera();
        fail(error);
        if(error.status===409)refresh();
      }
    });
  }
  if(typeof createCameraPicker==='function' && $('cameraSelect'))
    picker=createCameraPicker(dialog,reset,beginScan);

  let queue=null;
  function camera(person){
    if(!picker || (!person && (!$('scanTime') || typeof startContinuousScan!=='function')))
      return notify('摄像头组件未加载。请重启 Start-Web.cmd，用新网址登录。','error');
    target=person;
    $('cameraTitle').textContent=target?'录入人脸 · '+target.name+' '+target.number:'连续刷脸签到';
    $('capture').textContent=target?'拍摄并保存模板':'暂停识别';
    if(!target && !state.deadline)$('scanTime').textContent='手动结束';
    if($('queueTools'))$('queueTools').hidden=!queue;
    if(queue)$('queueStatus').textContent='第 '+(queue.index+1)+' / '+queue.people.length+' 人 · 本次已录入 '+queue.saved+' 人';
    if(!dialog.open)openDialog('camera');
    else dialog.querySelector('.error').textContent='';
    picker.prepare();
  }
  function advance(){
    stopCamera();
    if(++queue.index<queue.people.length)return camera(queue.people[queue.index]);
    dialog.close();
  }
  if($('batch')){
    $('batch').onclick=()=>{
      if(waiting)return;
      const people=Array.from(document.querySelectorAll('[data-ready="0"]'),b=>({
        number:b.dataset.enroll,name:b.dataset.name,missingOnly:true
      }));
      if(!people.length)return;
      queue={people,index:0,saved:0};
      camera(people[0]);
    };
    $('skipPerson').onclick=()=>{if(queue&&!waiting)advance();};
  }
  dialog.onclose=()=>{
    if(dialog.open)return;
    stopCamera();
    const saved=queue?.saved;
    queue=null;
    if(saved)location.reload();
  };
  window.addEventListener('pagehide',stopCamera);
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden && dialog.open){
      stopCamera();
      $('cameraHint').textContent='页面已切到后台，摄像头已关闭。请重新开启。';
    }
  });
  if($('openScan'))$('openScan').onclick=()=>camera(null);
  document.querySelectorAll('[data-enroll]').forEach(b=>b.onclick=()=>camera({number:b.dataset.enroll,name:b.dataset.name}));
  document.querySelectorAll('[data-remove]').forEach(b=>b.onclick=()=>{
    if(confirm('确认移除 '+b.dataset.name+' 的人脸模板？后续刷脸需重新录入。'))run(async()=>{
      await api('/api/classes/'+cid+'/face',{number:b.dataset.remove,name:b.dataset.name,remove:true});
      location.reload();
    });
  });
  $('capture').onclick=()=>{
    if(!picker?.stream)return;
    if(target){
      return run(async()=>{
        const image=frame();
        if(!image)throw new Error('请等画面稳定后再拍摄。');
        const batch=queue;
        await api('/api/classes/'+cid+'/face',{...target,image,consent:true});
        if(batch && queue===batch && dialog.open){
          batch.saved++;
          return advance();
        }
        stopCamera();
        location.reload();
      });
    }
    if(stopScan){
      stopScan();
      stopScan=null;
      $('capture').textContent='继续识别';
      show('已暂停识别，摄像头仍在预览。','wait');
    }else beginScan(picker.stream);
  };
}
