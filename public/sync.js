'use strict';
const $ = s => document.querySelector(s);
const fmtTime = value => value ? new Date(value).toLocaleString() : '尚无记录';
async function api(path, options = {}) {
  const response = await fetch(path, { cache:'no-store', ...options, headers:{'Content-Type':'application/json', ...(options.headers||{})} });
  const body = response.status === 204 ? null : await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(body && body.error || `HTTP ${response.status}`);
  return body;
}
function setMessage(text, kind='') { const el=$('#message'); el.textContent=text; el.className='message '+kind; }
function paintStatus(s) {
  $('#statePill').textContent=s.state || (s.configured?'已连接':'未配置');
  $('#statePill').className='pill '+(s.state==='已同步'?'ok':s.state==='同步失败'?'bad':s.conflictCount?'warn':'neutral');
  $('#connectionPill').textContent=s.configured?'已连接':'尚未连接';
  $('#connectionPill').className='pill '+(s.configured?'ok':'neutral');
  $('#lastSync').textContent=fmtTime(s.lastSyncAt);
  $('#pushed').textContent=String(s.pushed||0);
  $('#pulled').textContent=String(s.pulled||0);
  $('#conflictCount').textContent=String(s.conflictCount||0);
  $('#repoLine').textContent=s.configured?`仓库：${s.remoteUrl} · 分支：${s.branch}`:'尚未连接 GitHub 私有仓库';
  $('#phaseLine').textContent=s.phase || (s.busy ? (s.activeOperation || '正在处理') : '等待操作');
  $('#phaseLine').classList.toggle('busy', !!s.busy);
  $('#errorBox').hidden=!s.lastError;
  $('#errorBox').textContent=s.lastError||'';
  $('#runBtn').disabled=!s.configured || !!s.busy;
  $('#disableBtn').disabled=!s.configured || !!s.busy;
  $('#connectBtn').disabled=!!s.busy || s.state==='同步中' || s.state==='连接中';
  if(s.configured){ $('#remoteUrl').value=s.remoteUrl; $('#branch').value=s.branch; }
}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function refresh() {
  try {
    const [status, conflicts] = await Promise.all([api('/api/sync/status'), api('/api/sync/conflicts')]);
    paintStatus(status);
    const host=$('#conflictList');
    $('#conflictPill').textContent=conflicts.length?`${conflicts.length} 项待处理`:'无冲突';
    $('#conflictPill').className='pill '+(conflicts.length?'warn':'neutral');
    if(!conflicts.length){host.innerHTML='<div class="empty">目前没有待处理冲突。</div>';return;}
    host.innerHTML=conflicts.map(c=>`<article class="conflict"><h3>${esc(c.localTitle)} ↔ ${esc(c.remoteTitle)}</h3><p>${esc(c.kind)} · ${fmtTime(c.createdAt)}</p><div class="actions"><button class="secondary" data-id="${esc(c.id)}" data-resolution="keep-local">保留本地版本</button><button class="primary" data-id="${esc(c.id)}" data-resolution="keep-cloud">采用云端版本</button></div></article>`).join('');
  } catch(e) { setMessage('无法读取本地同步服务：'+e.message,'error'); }
}
$('#configForm').addEventListener('submit', async e=>{
  e.preventDefault();
  const remoteUrl=$('#remoteUrl').value.trim(), branch=$('#branch').value.trim();
  $('#connectBtn').disabled=true; setMessage('正在检查 SSH 连接、克隆仓库并执行首次同步，请稍候……');
  try { const s=await api('/api/sync/config',{method:'POST',body:JSON.stringify({remoteUrl,branch})}); paintStatus(s); setMessage('连接成功，首次同步已完成。','success'); await refresh(); }
  catch(err){ setMessage('连接或首次同步失败：'+err.message,'error'); await refresh(); }
  finally { $('#connectBtn').disabled=false; }
});
$('#runBtn').addEventListener('click', async()=>{
  $('#runBtn').disabled=true; setMessage('正在同步……');
  try { const s=await api('/api/sync/run',{method:'POST',body:'{}'}); paintStatus(s); setMessage('同步完成。','success'); }
  catch(e){setMessage('同步失败：'+e.message,'error');}
  finally {await refresh();}
});
$('#disableBtn').addEventListener('click', async()=>{
  if(!confirm('断开自动同步？本机导图和 GitHub 仓库中的文件都不会被删除。')) return;
  try { await api('/api/sync/config',{method:'DELETE'}); setMessage('已断开同步，数据均已保留。','success'); await refresh(); }
  catch(e){setMessage(e.message,'error');}
});
$('#conflictList').addEventListener('click', async e=>{
  const btn=e.target.closest('button[data-id]'); if(!btn) return;
  const id=btn.dataset.id, resolution=btn.dataset.resolution;
  if(!confirm(resolution==='keep-local'?'确定保留本地版本，并在下一轮同步时覆盖云端版本？':'确定采用云端版本，并替换本地版本？')) return;
  btn.disabled=true;
  try { await api('/api/sync/conflicts/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({resolution})}); setMessage('冲突已处理，正在安排同步。','success'); await refresh(); }
  catch(err){setMessage('处理冲突失败：'+err.message,'error');btn.disabled=false;}
});
refresh();
setInterval(refresh,5000);
