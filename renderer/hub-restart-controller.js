'use strict';

function createHubRestartController({document,ipcRenderer,flush,getView,restoreView}) {
  const button=document.getElementById('btn-hub-restart');
  const panel=document.createElement('section');panel.id='hub-restart-panel';panel.hidden=true;
  panel.setAttribute('aria-live','polite');
  const heading=document.createElement('strong'),summary=document.createElement('p'),list=document.createElement('ul');
  const close=document.createElement('button');close.type='button';close.textContent='收起';
  const dismiss=document.createElement('button');dismiss.type='button';dismiss.className='hub-restart-x';dismiss.textContent='×';
  dismiss.title='关闭';dismiss.setAttribute('aria-label','关闭重启进度');
  let busy=false, current=null, autoHideTimer=null;
  let dismissedPlan=null;
  const hide=()=>{panel.hidden=true;dismissedPlan=current?(current.id||current.createdAt||current.startedAt||'current'):null;if(autoHideTimer){clearTimeout(autoHideTimer);autoHideTimer=null;}};
  close.onclick=hide;dismiss.onclick=hide;
  panel.append(dismiss,heading,summary,list,close);document.body.append(panel);
  function render(plan) {
    if (!plan) return;
    current=plan;list.replaceChildren();
    // 审查 P2-8：× 过的这次重启，后续进度推送不再把面板顶出来；有失败/待核对时仍可从重启按钮再看。
    const wasDismissed=dismissedPlan!=null && dismissedPlan===(plan.id||plan.createdAt||plan.startedAt||'current');
    panel.hidden=wasDismissed;
    if(autoHideTimer){clearTimeout(autoHideTimer);autoHideTimer=null;}
    heading.textContent=plan.phase==='preparing' || plan.phase==='ready' ? '正在重启并保存现场' : '重启恢复工作现场';
    const rows=[...(plan.sessions || []),...(plan.groups || []).map(g=>({...g,title:g.title || '群聊 '+g.id.slice(0,8)}))];
    const restored=(plan.sessions || []).filter(s=>['restored','continued','completed','waiting'].includes(s.status)).length;
    summary.textContent=plan.error || (plan.cancelled ? `你选择了不续跑：${plan.sessions?.length || 0} 个会话保持休眠，要用时点开即可。` : plan.phase==='preparing' ? '正在保存并中断当前任务，新版启动后自动继续。'
      : `已恢复 ${restored}/${plan.sessions?.length || 0} 个会话；${rows.filter(s=>s.status==='continued').length} 项已续作。`);
    for (const row of rows) {
      const li=document.createElement('li'),label=document.createElement('span');
      label.textContent=(row.title || row.id)+'：'+(row.message || '准备恢复');li.append(label);
      if (row.status==='error') {
        const retry=document.createElement('button');retry.textContent='重试恢复';retry.type='button';
        retry.onclick=async()=>{retry.disabled=true;try {render(await ipcRenderer.invoke('hub-restart:retry',row.id));}
          catch(error){summary.textContent=error.message;}finally{retry.disabled=false;}};
        li.append(retry);
      }
      list.append(li);
    }
    // 恢复完成且没有需要用户处理的失败项：几秒后自动消失。
    const needsLook=!!plan.error || rows.some(r=>['error','uncertain','waiting','failed'].includes(r.status));
    if(plan.phase==='done' && !needsLook)autoHideTimer=setTimeout(hide,6000);
    // 审查复核：× 过之后不再弹回面板；恢复结束仍有待核对项时，只给一张可关的角落提示，点「查看」再展开。
    if(plan.phase==='done' && needsLook && wasDismissed){
      try{require('./ui-feedback').showHubNotice({document,key:'hub-restart-review',timeoutMs:0,
        text:`重启恢复有 ${rows.filter(r=>['error','uncertain','waiting','failed'].includes(r.status)).length || 1} 项需要你看一眼`,
        actions:[{label:'查看',onClick:()=>{dismissedPlan=null;panel.hidden=false;}}]});}catch{}
    }
  }
  ipcRenderer.on('hub-restart:progress',(_e,plan)=>render(plan));
  button?.addEventListener('click',async()=>{
    if(busy)return;
    busy=true;button.disabled=true;panel.hidden=false;
    heading.textContent='正在保存工作现场';summary.textContent='保存草稿与会话后，中断当前任务并重启。';list.replaceChildren();
    try {
      const view=getView();await flush();
      const result=await ipcRenderer.invoke('hub-restart:request',view);
      if(!result?.ok)throw new Error(result?.message || '重启失败');
    } catch(error) {render({phase:'failed',error:error.message});heading.textContent='重启未完成';}
    finally {busy=false;button.disabled=false;}
  });
  return {async restore(){
    try {
      const plan=await ipcRenderer.invoke('hub-restart:restore');
      if(plan){render(plan);if(plan.phase==='done' && plan.view && !plan.cancelled)await restoreView(plan.view);}
    }catch(error){render({phase:'failed',error:error.message});}
  },get current(){return current;}};
}
module.exports={createHubRestartController};
