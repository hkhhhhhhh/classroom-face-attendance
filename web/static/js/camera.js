'use strict';

function cameraMessage(error) {
  const code=error?.name || 'UnknownError';
  const messages={
    NotAllowedError:'浏览器未允许使用摄像头。点击地址栏左侧的网站设置，把“摄像头”改为“允许”后重试。若仍被拒绝，请检查 Windows 的相机访问及桌面应用权限。',
    SecurityError:'浏览器限制了相机访问。请在 Edge 或 Chrome 中直接打开启动窗口显示的本机网址。',
    NotFoundError:'未找到可用摄像头。请检查连接、设备是否已启用，然后刷新设备。',
    OverconstrainedError:'所选设备已不可用或不支持当前设置。请刷新设备，重新选择摄像头。',
    NotReadableError:'无法读取摄像头。请关闭可能占用它的相机、会议软件或其他网页，检查连接后重试。',
    AbortError:'摄像头启动中断。请检查连接、关闭其他使用相机的应用后重试。'
  };
  return (messages[code] || '摄像头未能启动。请刷新设备或更换摄像头，也可先用手动签到。')+'（'+code+'）';
}

function createCameraPicker(dialog, resetMatch, onReady=()=>{}) {
  const devices=navigator.mediaDevices;
  const select=dialog.querySelector('#cameraSelect');
  const refresh=dialog.querySelector('#refreshCameras');
  const hint=dialog.querySelector('#cameraHint');
  const enable=dialog.querySelector('#enable');
  const video=dialog.querySelector('#video');
  const capture=dialog.querySelector('#capture');
  const error=dialog.querySelector('.error');
  const storageKey='attendance.camera';
  let chosen='', stream=null, attempt=0, listing=0;
  // A device preference stays in this tab. Restricted browsers can disable storage.
  try { chosen=sessionStorage.getItem(storageKey)||''; } catch {}

  function stop() {
    attempt++;
    listing++;
    if(stream)stream.getTracks().forEach(track=>track.stop());
    stream=video.srcObject=null;
    video.hidden=capture.hidden=true;
    select.disabled=refresh.disabled=enable.disabled=enable.hidden=false;
    resetMatch();
  }

  async function list() {
    if(!dialog.open || enable.disabled)return;
    if(!devices?.enumerateDevices){
      hint.textContent='浏览器不支持列出设备，请使用默认摄像头。';
      return;
    }
    const ticket=++listing;
    let inputs;
    try {
      inputs=(await devices.enumerateDevices()).filter(d=>d.kind==='videoinput' && d.deviceId);
    } catch {
      if(dialog.open && ticket===listing)hint.textContent='暂时无法读取设备列表，请检查网站权限后刷新设备。';
      return;
    }
    if(!dialog.open || ticket!==listing)return;
    const track=stream?.getVideoTracks()[0];
    const activeId=track?.getSettings?.().deviceId;
    const preferred=activeId || chosen;
    select.replaceChildren(new Option('浏览器默认摄像头',''));
    inputs.forEach((d,i)=>select.add(new Option(d.label || '摄像头 '+(i+1),d.deviceId)));
    const found=inputs.some(d=>d.deviceId===preferred);
    select.value=found ? preferred : '';
    if(track)hint.textContent='当前使用 '+(track.label || '摄像头')+'。切换设备将停止预览。';
    else if(!inputs.some(d=>d.label))hint.textContent=error.textContent
      ? '暂时无法显示设备名称。处理下方提示后，可刷新设备再试。'
      : '还看不到设备名称？请先点击下方开启按钮，在浏览器中允许使用摄像头。';
    else if(chosen && !found)hint.textContent='原先选择的摄像头不可用，请重新选择。';
    else hint.textContent='请选择要使用的摄像头，确认后再开启。';
  }

  function prepare() {
    stop();
    select.replaceChildren(new Option('浏览器默认摄像头',''));
    if(!window.isSecureContext || !devices?.getUserMedia){
      hint.textContent='当前页面无法调用摄像头。请用 Edge 或 Chrome 打开 Start-Web.cmd 显示的 127.0.0.1 网址。';
      select.disabled=enable.disabled=refresh.disabled=true;
      return;
    }
    hint.textContent='正在查找摄像头…';
    list();
  }

  select.onchange=()=>{
    chosen=select.value;
    try {
      if(chosen)sessionStorage.setItem(storageKey,chosen);
      else sessionStorage.removeItem(storageKey);
    } catch {}
    stop();
    error.textContent='';
    hint.textContent='已选择设备。请点击下方按钮开启摄像头。';
  };
  refresh.onclick=list;
  devices?.addEventListener?.('devicechange',list);
  enable.onclick=async()=>{
    const ticket=++attempt;
    listing++;
    const id=select.value;
    select.disabled=refresh.disabled=enable.disabled=true;
    error.textContent='';
    hint.textContent='正在开启摄像头，请留意浏览器的授权提示…';
    const constraints={width:{ideal:640},height:{ideal:480}};
    if(id)constraints.deviceId={exact:id};
    try {
      const live=await devices.getUserMedia({video:constraints,audio:false});
      if(!dialog.open || ticket!==attempt){
        live.getTracks().forEach(track=>track.stop());
        return;
      }
      stream=live;
      const track=live.getVideoTracks()[0];
      const disconnected=()=>{
        if(ticket!==attempt || !dialog.open)return;
        stop();
        error.textContent='摄像头已断开或访问权限已取消。请检查连接和权限后重新开启。';
        list();
      };
      track.addEventListener('ended',disconnected,{once:true});
      if(track.readyState==='ended')return disconnected();
      video.srcObject=live;
      video.hidden=false;
      await video.play();
      if(!dialog.open || ticket!==attempt)return;
      enable.hidden=true;
      capture.hidden=false;
      select.disabled=enable.disabled=refresh.disabled=false;
      onReady(live);
    } catch(e) {
      if(!dialog.open || ticket!==attempt)return;
      stop();
      error.textContent=cameraMessage(e);
    }
    list();
  };
  return {prepare,stop,get stream(){return stream;}};
}

// A single scan loop owns one stream. No capture is queued until the previous
// request settles. Stopping invalidates pending results as well as timers.
function startContinuousScan({active, complete, readFrame, identify, record, show, onError}) {
  const controller=new AbortController();
  const live=()=>!controller.signal.aborted && active();
  let timer, previous=null, finishedHere=false, unmatched=false;

  function stop(){
    clearTimeout(timer);
    controller.abort();
    previous=null;
  }

  async function scan(){
    if(!live())return;
    let delay=550;
    try{
      if(complete()){
        previous=null;
        unmatched=false;
        if(!finishedHere)show('全班已签到。','success');
        delay=1500;
        return;
      }
      finishedHere=false;
      const frame=readFrame();
      if(!frame){
        previous=null;
        show('正在等待摄像头画面…','wait');
        return;
      }
      const started=performance.now();
      const match=await identify(frame,controller.signal);
      if(!live())return;
      unmatched=false;
      if(match.alreadySigned){
        previous=null;
        // Older servers return only the flag. Don't stop the stream or
        // attribute this result to the previous student without an identity.
        show(match.name ? match.name+'，已签到。' : '已签到。','success');
        delay=900;
        return;
      }
      if(!match.number || !match.token)throw new Error('识别结果异常，请重新开启摄像头。');
      if(previous?.number!==match.number || performance.now()-previous.started>4000){
        previous={number:match.number,started};
        show('正在核对，请保持正对镜头…');
        return;
      }
      previous=null;
      await record(match);
      if(!live())return;
      finishedHere=complete();
      show((match.name || match.number)+'，签到成功！','success');
      delay=1500;
    }catch(error){
      if(!live())return;
      previous=null;
      if(error.status===422){
        // As in the mini program, keep the identity hint across retryable frames.
        if(error.message.startsWith('没有明确匹配'))unmatched=true;
        show(unmatched ? '未录入人脸信息' : error.message,'wait');
      }else{
        stop();
        onError(error);
      }
    }finally{
      if(live())timer=setTimeout(scan,delay);
    }
  }

  show('连续识别中，请靠近摄像头并正对画面中央。');
  timer=setTimeout(scan,350);
  return stop;
}
