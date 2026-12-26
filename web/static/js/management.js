'use strict';

// Works only with roster metadata and reports. No camera or model dependencies.
if($('xlsx')){
  const input=$('xlsx'), hint=$('importHint'), list=$('list');
  hint.dataset.initial=hint.textContent;
  input.onchange=()=>{
    const file=input.files[0];
    if(!file)return;
    input.value='';
    return run(async()=>{
      if(!/\.xlsx$/i.test(file.name)||file.size>350*1024)throw new Error('请选择不超过 350 KB 的 .xlsx 文件。');
      const original=list.value;
      const encoded=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result.split(',')[1]);
        reader.onerror=()=>reject(new Error('文件读取失败。'));
        reader.readAsDataURL(file);
      });
      const preview=await api('/api/classes/preview',{file:encoded});
      if(!$('editor').open||list.value!==original)return;
      if(original.trim()&&!confirm('用导入的 '+preview.size+' 人替换编辑框中的名单？核对并保存后才会更新班级。'))return;
      list.value=preview.roster;
      hint.textContent='已读入 '+preview.size+' 人，请核对学号、姓名后再保存。';
    });
  };
}

if($('rename')){
  const subject=$('renameSubject'), title=$('renameTitle');
  $('rename').onclick=()=>{
    $('renameForm').reset();
    openDialog('renameDialog');
  };
  $('renameForm').onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      await api('/api/classes/'+cid+'/rename',{
        previous:{id:cid,subject:subject.defaultValue,title:title.defaultValue},
        subject:subject.value,title:title.value
      });
      location.reload();
    });
  };
  const filter=()=>{
    let shown=0;
    const q=$('filterRoster').value.trim().toLowerCase();
    for(const button of document.querySelectorAll('[data-enroll]')){
      const row=button.closest('tr');
      row.hidden=($('missingOnly').checked&&button.dataset.ready==='1')||
        !(button.dataset.name+' '+button.dataset.enroll).toLowerCase().includes(q);
      if(!row.hidden)shown++;
    }
    $('visibleCount').textContent='显示 '+shown+' 人';
  };
  $('filterRoster').oninput=$('missingOnly').onchange=filter;
}

if($('summaryPanel')){
  const panel=$('summaryPanel'), status=$('summaryStatus'), body=$('summaryRows');
  let version=0, students=[], path, period;
  function personal(student){
    $('studentTitle').textContent=student.name+' · '+student.number;
    const list=$('studentList');
    list.textContent='正在读取…';
    openDialog('studentHistory');
    return run(async()=>{
      const data=await api(path+'/student'+period,{number:student.number,name:student.name});
      list.replaceChildren();
      for(const row of data.records){
        const link=document.createElement('a');
        link.className='course-link';
        link.href='/reports?id='+row.id;
        link.textContent='#'+row.id+'　'+row.stamp+'　'+methods[row.method]+' '+row.markTime;
        list.append(link);
      }
      if(!data.records.length)list.textContent='暂无记录';
    });
  }
  function draw(){
    const q=$('summarySearch').value.trim().toLowerCase();
    const rows=document.createDocumentFragment();
    for(const s of students){
      if(!(s.name+' '+s.number).toLowerCase().includes(q))continue;
      const row=document.createElement('tr');
      for(const value of [s.number,s.name,s.total,s.present,s.face,s.manual,s.leave,s.absent,s.rate+'%']){
        row.insertCell().textContent=value;
      }
      row.insertCell().append(makeButton('查看明细',()=>{if(!waiting)return personal(s);}));
      rows.append(row);
    }
    body.replaceChildren(rows);
    $('noStudents').hidden=!!body.children.length;
  }
  async function load(){
    const ticket=++version;
    path='/api/classes/'+$('summaryCourse').value;
    period='?'+new URLSearchParams({from:$('summaryFrom').value,to:$('summaryTo').value});
    $('summaryData').hidden=true;
    status.textContent='正在汇总…';
    try{
      const data=await api(path+'/summary'+period);
      if(ticket!==version)return;
      const t=data.totals;
      if(!data.rounds){status.textContent='该时段没有已结束的场次。';return;}
      status.textContent=data.rounds+' 场　应到 '+t.total+' 人次　已签 '+t.present+'（含请假 '+t.leave+'）　未签 '+t.absent+'　签到率 '+t.rate+'%';
      students=data.students;
      $('downloadSummary').href=path+'/summary.csv'+period;
      draw();
      $('summaryData').hidden=false;
    }catch(error){if(ticket===version)status.textContent=error.message;}
  }
  panel.ontoggle=()=>{if(panel.open)load();};
  for(const field of ['summaryCourse','summaryFrom','summaryTo'])$(field).onchange=load;
  $('summaryRefresh').onclick=load;
  $('summarySearch').oninput=draw;
}
