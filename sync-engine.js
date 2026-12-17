'use strict';

// Local-first Git synchronization for MindSpark's existing cloud repository format.
// The working clone is kept under data/ and is never part of the source repository.
// Authentication uses the user's existing Git SSH key (no PAT is stored here).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SAFE_ID = /^[\w-]{1,64}$/;
const SAFE_BRANCH = /^[A-Za-z0-9._-]{1,100}$/;
const MAP_DIR = 'maps';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
function hashText(text) {
  try { text = JSON.stringify(canonical(JSON.parse(String(text)))); }
  catch { text = String(text); }
  return crypto.createHash('sha256').update(text).digest('hex');
}
function validRemote(remote, allowLocal = false) {
  const value = String(remote || '').trim();
  if (/^git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(value)) return value;
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(value)) return value;
  if (allowLocal && (path.isAbsolute(value) || /^file:\/\//.test(value))) return value;
  throw new Error('仓库地址仅支持 GitHub SSH（git@github.com:用户/仓库.git）或 HTTPS 地址。');
}

function createSyncEngine(options) {
  const {
    db, dataDir, getLocalMaps, getLocalFolders, upsertLocalMap,
    removeLocalMap, upsertLocalFolder, removeLocalFolder, allowLocalRemotes = false,
  } = options;
  const resolvedDataDir = path.resolve(dataDir);
  const repoPath = path.join(resolvedDataDir, 'mindspark-cloud-repo');
  fs.mkdirSync(resolvedDataDir, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS mindspark_sync_config (
      id INTEGER PRIMARY KEY CHECK (id=1), remote_url TEXT NOT NULL,
      branch TEXT NOT NULL DEFAULT 'main', enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS mindspark_sync_meta (
      key TEXT PRIMARY KEY, value TEXT
    );
    CREATE TABLE IF NOT EXISTS mindspark_sync_maps (
      map_id TEXT PRIMARY KEY, local_hash TEXT, remote_hash TEXT, synced_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mindspark_sync_map_tombstones (
      map_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mindspark_sync_folder_tombstones (
      folder_id TEXT PRIMARY KEY, parent_id TEXT, deleted_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mindspark_sync_conflicts (
      map_id TEXT PRIMARY KEY, kind TEXT NOT NULL, local_data TEXT, remote_data TEXT,
      local_hash TEXT, remote_hash TEXT, base_local_hash TEXT, base_remote_hash TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  const S = {
    configGet: db.prepare('SELECT remote_url AS remoteUrl, branch, enabled FROM mindspark_sync_config WHERE id=1'),
    configSet: db.prepare(`INSERT INTO mindspark_sync_config (id,remote_url,branch,enabled) VALUES (1,?,?,1)
      ON CONFLICT(id) DO UPDATE SET remote_url=excluded.remote_url, branch=excluded.branch, enabled=1`),
    configDel: db.prepare('DELETE FROM mindspark_sync_config WHERE id=1'),
    metaGet: db.prepare('SELECT value FROM mindspark_sync_meta WHERE key=?'),
    metaSet: db.prepare(`INSERT INTO mindspark_sync_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`),
    states: db.prepare('SELECT map_id AS id, local_hash AS localHash, remote_hash AS remoteHash FROM mindspark_sync_maps'),
    stateSet: db.prepare(`INSERT INTO mindspark_sync_maps(map_id,local_hash,remote_hash,synced_at) VALUES(?,?,?,?)
      ON CONFLICT(map_id) DO UPDATE SET local_hash=excluded.local_hash, remote_hash=excluded.remote_hash, synced_at=excluded.synced_at`),
    stateDel: db.prepare('DELETE FROM mindspark_sync_maps WHERE map_id=?'),
    mapTombs: db.prepare('SELECT map_id AS id, deleted_at AS deletedAt FROM mindspark_sync_map_tombstones'),
    mapTombSet: db.prepare(`INSERT INTO mindspark_sync_map_tombstones(map_id,deleted_at) VALUES(?,?)
      ON CONFLICT(map_id) DO UPDATE SET deleted_at=MAX(deleted_at,excluded.deleted_at)`),
    mapTombDel: db.prepare('DELETE FROM mindspark_sync_map_tombstones WHERE map_id=?'),
    folderTombs: db.prepare('SELECT folder_id AS id, parent_id AS parentId, deleted_at AS deletedAt FROM mindspark_sync_folder_tombstones'),
    folderTombSet: db.prepare(`INSERT INTO mindspark_sync_folder_tombstones(folder_id,parent_id,deleted_at) VALUES(?,?,?)
      ON CONFLICT(folder_id) DO UPDATE SET parent_id=excluded.parent_id, deleted_at=MAX(deleted_at,excluded.deleted_at)`),
    conflicts: db.prepare(`SELECT map_id AS id, kind, local_data AS localData, remote_data AS remoteData,
      local_hash AS localHash, remote_hash AS remoteHash, base_local_hash AS baseLocalHash,
      base_remote_hash AS baseRemoteHash, created_at AS createdAt FROM mindspark_sync_conflicts ORDER BY created_at`),
    conflictGet: db.prepare('SELECT map_id AS id, kind, local_data AS localData, remote_data AS remoteData, local_hash AS localHash, remote_hash AS remoteHash FROM mindspark_sync_conflicts WHERE map_id=?'),
    conflictSet: db.prepare(`INSERT INTO mindspark_sync_conflicts(map_id,kind,local_data,remote_data,local_hash,remote_hash,base_local_hash,base_remote_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(map_id) DO NOTHING`),
    conflictRefresh: db.prepare(`UPDATE mindspark_sync_conflicts SET kind=?,local_data=?,remote_data=?,local_hash=?,remote_hash=?,created_at=? WHERE map_id=?`),
    conflictDel: db.prepare('DELETE FROM mindspark_sync_conflicts WHERE map_id=?'),
  };

  let running = null;
  let configuring = null;
  let scheduled = null;
  let interval = null;
  let operationQueue = Promise.resolve();
  let activeOperation = '';
  let stopping = false;
  const activeGitChildren = new Set();
  const GIT_TIMEOUT_MS = Math.max(15000, Number(process.env.MINDSpark_GIT_TIMEOUT_MS) || 120000);
  const GIT_MAX_OUTPUT = 128 * 1024 * 1024;
  let live = { state: '未配置', phase: '', lastSyncAt: Number(S.metaGet.get('lastSyncAt')?.value || 0), lastError: '', pushed: 0, pulled: 0, conflicts: 0 };

  function config() { return S.configGet.get() || null; }
  function killProcessTree(child) {
    if (!child || !child.pid) return Promise.resolve();
    if (process.platform === 'win32') {
      return new Promise(resolve => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        let killer;
        try {
          killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => { try { child.kill('SIGKILL'); } catch {} done(); });
          killer.once('close', done);
          const fallback = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(); }, 5000);
          if (fallback.unref) fallback.unref();
        } catch { try { child.kill('SIGKILL'); } catch {} done(); }
      });
    }
    return new Promise(resolve => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
      const timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
        resolve();
      }, 1200);
      if (timer.unref) timer.unref();
      child.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }

  function git(args, cwd = repoPath) {
    if (stopping) return Promise.reject(new Error('MindSpark 正在关闭，已阻止新的 Git 操作。'));
    return new Promise((resolve, reject) => {
      const command = ['git', ...args].join(' ');
      const env = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'Never',
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2',
      };
      let child;
      try {
        child = spawn('git', args, {
          cwd, env, windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new Error('无法启动 Git：' + (error.message || String(error))));
        return;
      }
      activeGitChildren.add(child);
      const stdout = [], stderr = [];
      let stdoutBytes = 0, stderrBytes = 0, timedOut = false, overflow = false, settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeGitChildren.delete(child);
        if (error) reject(error); else resolve(value);
      };
      const collect = (target, chunk, stream) => {
        if (settled) return;
        if (stream === 'stdout') stdoutBytes += chunk.length; else stderrBytes += chunk.length;
        if (stdoutBytes + stderrBytes > GIT_MAX_OUTPUT) {
          overflow = true;
          killProcessTree(child).catch(() => {});
          return;
        }
        target.push(chunk);
      };
      child.stdout.on('data', chunk => collect(stdout, chunk, 'stdout'));
      child.stderr.on('data', chunk => collect(stderr, chunk, 'stderr'));
      child.once('error', error => finish(new Error('无法执行 Git 命令：' + (error.message || String(error)))));
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child).catch(() => {});
      }, GIT_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      child.once('close', (code, signal) => {
        const out = Buffer.concat(stdout).toString('utf8').trimEnd();
        const err = Buffer.concat(stderr).toString('utf8').trim().split(/\r?\n/).slice(-6).join(' ');
        if (timedOut) return finish(new Error(`Git 操作超时（${Math.round(GIT_TIMEOUT_MS / 1000)} 秒）：${command}。已终止该 Git 进程树，请检查网络后重试。`));
        if (overflow) return finish(new Error(`Git 输出超过安全上限，操作已终止：${command}`));
        if (code !== 0) return finish(new Error('Git 操作失败：' + (err || `退出码 ${code}${signal ? `，信号 ${signal}` : ''}`)));
        finish(null, out);
      });
    });
  }

  function exclusiveOperation(label, fn) {
    const task = operationQueue.then(async () => {
      if (stopping) throw new Error('MindSpark 正在关闭，请重新启动后再操作。');
      activeOperation = label;
      live.phase = label;
      try { return await fn(); }
      finally { activeOperation = ''; if (!live.phase || live.phase === label) live.phase = ''; }
    });
    operationQueue = task.catch(() => {});
    return task;
  }
  async function ensureClone(remoteUrl, branch) {
    const shallowLock = path.join(repoPath, '.git', 'shallow.lock');
    if (fs.existsSync(shallowLock)) {
      throw new Error('检测到 Git 克隆锁文件 .git/shallow.lock。为避免破坏仓库，程序没有自动删除它。请先停止所有 MindSpark 实例，确认没有 Git/SSH 进程后再清理未完成的克隆目录。');
    }
    if (!fs.existsSync(path.join(repoPath, '.git'))) {
      if (fs.existsSync(repoPath) && fs.readdirSync(repoPath).length)
        throw new Error('本地同步目录已存在但不是 Git 仓库，请先备份并移走 data/mindspark-cloud-repo。');
      live.phase = '正在克隆 GitHub 私有仓库';
      fs.mkdirSync(path.dirname(repoPath), { recursive: true });
      await git(['clone', '--depth=1', '--origin', 'origin', remoteUrl, repoPath], resolvedDataDir);
    } else {
      live.phase = '正在检查本地仓库地址';
      const current = await git(['remote', 'get-url', 'origin']);
      if (current !== remoteUrl) throw new Error('本地同步目录已连接到另一个仓库。为防止误覆盖，请先备份 data/mindspark-cloud-repo。');
    }
    live.phase = '正在获取 GitHub 云端分支';
    await git(['fetch', '--depth=1', '--prune', 'origin']);
    let chosen = branch;
    if (!chosen) {
      try { chosen = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, ''); }
      catch { chosen = 'main'; }
    }
    if (!SAFE_BRANCH.test(chosen)) throw new Error('Git 分支名称不合法。');
    await git(['rev-parse', '--verify', 'origin/' + chosen]);
    await git(['checkout', '-B', chosen, 'origin/' + chosen]);
    return chosen;
  }
  function writeMeta(key, value) { S.metaSet.run(key, String(value)); }
  function readJsonFile(rel, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(repoPath, rel), 'utf8')); }
    catch (e) {
      if (e && e.code === 'ENOENT') return fallback;
      throw new Error('云端文件 ' + rel + ' 无法解析；为防止覆盖已有数据，本轮同步已停止。');
    }
  }
  function writeRepoFile(rel, content) {
    const full = path.resolve(repoPath, rel);
    if (!full.startsWith(repoPath + path.sep)) throw new Error('拒绝写入仓库目录之外的路径。');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    try { if (fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.writeFileSync(full, content, 'utf8');
  }
  function removeRepoFile(rel) {
    const full = path.resolve(repoPath, rel);
    if (!full.startsWith(repoPath + path.sep)) throw new Error('拒绝删除仓库目录之外的路径。');
    try { fs.unlinkSync(full); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  function listRemoteMaps() {
    const dir = path.join(repoPath, MAP_DIR);
    if (!fs.existsSync(dir)) return new Map();
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('云端 maps 目录不是普通目录，已停止同步。');
    const out = new Map();
    for (const name of fs.readdirSync(dir)) {
      if (!/^[\w-]{1,64}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      try {
        const full = path.join(dir, name), st = fs.lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) throw new Error('not a regular file');
        const raw = fs.readFileSync(full, 'utf8');
        const data = JSON.parse(raw);
        if (data && typeof data === 'object' && !Array.isArray(data)) out.set(id, { raw, data, hash: hashText(raw) });
        else throw new Error('not an object');
      } catch (e) { throw new Error('云端导图文件 maps/' + name + ' 无法安全解析；为防止覆盖损坏数据，本轮同步已停止。'); }
    }
    return out;
  }
  function mapSummary(id, data) {
    const row = { id, title: data.title || 'Untitled map', updated: Number(data.updated) || 0 };
    if (data.color) row.color = data.color;
    if (data.pinned) row.pinned = true;
    if (data.folderId) row.folderId = data.folderId;
    return row;
  }
  function localMapMap() {
    const out = new Map();
    for (const row of getLocalMaps()) {
      if (!row || !SAFE_ID.test(String(row.id))) continue;
      let raw = typeof row.data === 'string' ? row.data : JSON.stringify(row.data);
      try {
        const data = JSON.parse(raw);
        if (data && typeof data === 'object' && !Array.isArray(data)) out.set(row.id, { raw, data, hash: hashText(raw) });
      } catch { /* don't sync a corrupt local row */ }
    }
    return out;
  }
  function addConflict(id, kind, local, remote, base) {
    S.conflictSet.run(id, kind, local ? local.raw : null, remote ? remote.raw : null,
      local ? local.hash : null, remote ? remote.hash : null,
      base ? base.localHash : null, base ? base.remoteHash : null, Date.now());
  }
  function mergeFolderRows(localRows, remoteRows, tombRows) {
    const byId = new Map();
    for (const f of remoteRows || []) if (f && SAFE_ID.test(String(f.id))) byId.set(f.id, f);
    for (const f of localRows || []) if (f && SAFE_ID.test(String(f.id))) {
      const other = byId.get(f.id);
      if (!other) byId.set(f.id, f);
      else if (!!f.deletedAt !== !!other.deletedAt) { if (f.deletedAt) byId.set(f.id, f); }
      else if (!f.deletedAt && (f.updated || 0) > (other.updated || 0)) byId.set(f.id, f);
    }
    for (const f of tombRows || []) if (f && f.id) {
      const other = byId.get(f.id);
      byId.set(f.id, { id:f.id, name:(other && other.name) || 'Folder', parentId:f.parentId ?? (other && other.parentId) ?? null,
        updated:Math.max(f.deletedAt || 0, other && other.updated || 0), deletedAt:f.deletedAt || Date.now() });
    }
    return [...byId.values()].sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  }
  async function applyFolders(remoteRows) {
    const localRows = getLocalFolders().filter(f => !f.deletedAt);
    const tombRows = S.folderTombs.all();
    const merged = mergeFolderRows(localRows, remoteRows, tombRows);
    const activeLocal = new Map(localRows.map(f => [f.id, f]));
    for (const f of merged) {
      if (f.deletedAt) {
        if (activeLocal.has(f.id)) removeLocalFolder(f.id, false);
        S.folderTombSet.run(f.id, f.parentId || null, f.deletedAt || f.updated || Date.now());
      } else {
        const cur = activeLocal.get(f.id);
        if (!cur || cur.name !== f.name || (cur.parentId || null) !== (f.parentId || null) || cur.updated !== f.updated)
          upsertLocalFolder(f);
      }
    }
    return merged;
  }
  function setMapState(id, localHash, remoteHash) {
    if (!localHash && !remoteHash) { S.stateDel.run(id); return; }
    S.stateSet.run(id, localHash || null, remoteHash || null, Date.now());
  }
  function recordMapDelete(id, at = Date.now()) {
    if (!SAFE_ID.test(String(id))) return;
    S.mapTombSet.run(id, at);
  }
  function recordFolderDelete(id, parentId, at = Date.now()) {
    if (!SAFE_ID.test(String(id))) return;
    S.folderTombSet.run(id, parentId || null, at);
  }
  function status() {
    const c = config();
    return {
      ...live,
      busy: !!activeOperation,
      activeOperation,
      state: c && c.enabled && live.state === '未配置' ? '待同步' : live.state,
      configured: !!(c && c.enabled),
      remoteUrl: c && c.remoteUrl || '',
      branch: c && c.branch || 'main',
      conflictCount: S.conflicts.all().length,
      repoPath,
    };
  }
  function conflicts() {
    return S.conflicts.all().map(c => {
      const l = c.localData ? (()=>{ try { const m=JSON.parse(c.localData); return m.title || '本地版本'; } catch { return '本地版本'; } })() : '本地已删除';
      const r = c.remoteData ? (()=>{ try { const m=JSON.parse(c.remoteData); return m.title || '云端版本'; } catch { return '云端版本'; } })() : '云端已删除';
      return { id:c.id, kind:c.kind, localTitle:l, remoteTitle:r, createdAt:c.createdAt };
    });
  }

  async function configure(input = {}) {
    if (configuring) return configuring;
    const remoteUrl = validRemote(input.remoteUrl, allowLocalRemotes);
    let branch = String(input.branch || '').trim();
    if (branch && !SAFE_BRANCH.test(branch)) throw new Error('分支名称不合法。');
    configuring = exclusiveOperation('正在连接 GitHub 私有仓库', async () => {
      live.state = '连接中';
      live.lastError = '';
      try {
        branch = await ensureClone(remoteUrl, branch || null);
        S.configSet.run(remoteUrl, branch);
        live.phase = '正在执行首次双向同步';
        return await syncCycle();
      } catch (error) {
        live.state = '同步失败';
        live.lastError = error.message || String(error);
        throw error;
      }
    }).finally(() => { configuring = null; });
    return configuring;
  }

  async function syncCycle() {
    const c = config();
    if (!c || !c.enabled) throw new Error('尚未配置云端仓库。');
    live.phase = '正在获取云端最新版本';
    await git(['fetch', '--depth=1', '--prune', 'origin']);
    live.phase = '正在切换到云端主分支';
    await git(['checkout', '-B', c.branch, 'origin/' + c.branch]);

    live.phase = '正在比较本地与云端导图';
    const remoteMaps = listRemoteMaps();
    const localMaps = localMapMap();
    const states = new Map(S.states.all().map(s => [s.id, s]));
    const localTombs = new Set(S.mapTombs.all().map(t => t.id));
    const remoteDeletedRaw = readJsonFile('_deleted.json', []);
    if (!Array.isArray(remoteDeletedRaw)) throw new Error('云端 _deleted.json 格式异常；已停止同步以避免误恢复已删除导图。');
    const remoteTombs = new Set(remoteDeletedRaw.filter(x => SAFE_ID.test(String(x))));
    const tombstones = new Set([...localTombs, ...remoteTombs]);
    const openConflicts = new Set(S.conflicts.all().map(x => x.id));
    const remoteWrites = new Map();
    const remoteDeletes = new Set();
    const pulled = new Set();
    const pushed = new Set();
    const ids = new Set([...localMaps.keys(), ...remoteMaps.keys(), ...states.keys(), ...tombstones]);

    for (const id of ids) {
      if (!SAFE_ID.test(id) || openConflicts.has(id)) continue;
      const local = localMaps.get(id) || null;
      const remote = remoteMaps.get(id) || null;
      const base = states.get(id) || null;
      const localDeleted = localTombs.has(id);
      const remoteDeleted = remoteTombs.has(id);
      const baseLocal = base && base.localHash;
      const baseRemote = base && base.remoteHash;
      const localChanged = !!(local && base && local.hash !== baseLocal);
      const remoteChanged = !!(remote && base && remote.hash !== baseRemote);

      if (localDeleted || remoteDeleted) {
        if (localDeleted && remote && base && remoteChanged) {
          addConflict(id, '本地删除与云端修改冲突', local, remote, base);
          continue;
        }
        if (remoteDeleted && local && base && localChanged) {
          addConflict(id, '云端删除与本地修改冲突', local, remote, base);
          continue;
        }
        if (local && remote && !base && localDeleted !== remoteDeleted) {
          // A tombstone is final on first sync too; it wins over an unbased copy.
        }
        if (local && !remoteDeleted && localDeleted && base && localChanged) {
          addConflict(id, '本地删除与本地未同步修改冲突', local, remote, base); continue;
        }
        if (remote && !localDeleted && remoteDeleted && base && remoteChanged) {
          addConflict(id, '云端删除与云端未同步修改冲突', local, remote, base); continue;
        }
        if (local) removeLocalMap(id);
        if (remote) { remoteMaps.delete(id); remoteDeletes.add(id); }
        tombstones.add(id);
        recordMapDelete(id);
        continue;
      }

      if (local && remote) {
        if (!base) {
          if (local.hash === remote.hash) { /* common initial version */ }
          else addConflict(id, '首次同步发现同 ID 导图内容不同', local, remote, null);
          continue;
        }
        if (localChanged && remoteChanged && local.hash !== remote.hash) {
          addConflict(id, '本地与云端同时修改', local, remote, base);
          continue;
        }
        if (remoteChanged && !localChanged) {
          upsertLocalMap(remote.data); pulled.add(id);
          localMaps.set(id, remote);
        } else if (localChanged && !remoteChanged) {
          remoteWrites.set(id, local.raw); remoteMaps.set(id, local); pushed.add(id);
        }
        continue;
      }

      if (local && !remote) {
        if (base && base.remoteHash) {
          if (local.hash !== baseLocal) {
            addConflict(id, '云端文件已删除，但本地仍有新修改', local, null, base);
          } else {
            removeLocalMap(id); tombstones.add(id); recordMapDelete(id);
          }
        } else {
          remoteWrites.set(id, local.raw); remoteMaps.set(id, local); pushed.add(id);
        }
        continue;
      }

      if (!local && remote) {
        if (base) {
          if (remote.hash !== baseRemote) addConflict(id, '本地文件已删除，但云端有新修改', null, remote, base);
          else { tombstones.add(id); recordMapDelete(id); remoteMaps.delete(id); remoteDeletes.add(id); }
        } else {
          upsertLocalMap(remote.data); pulled.add(id); localMaps.set(id, remote);
        }
        continue;
      }

      if (!local && !remote && base) {
        tombstones.add(id); recordMapDelete(id);
      }
    }

    live.phase = '正在合并文件夹与删除记录';
    // Folder tombstones are retained, and always win over a live row on either side.
    const remoteFolders = readJsonFile('_folders.json', []);
    if (!Array.isArray(remoteFolders)) throw new Error('云端 _folders.json 格式异常；已停止同步以避免覆盖文件夹结构。');
    const mergedFolders = await applyFolders(remoteFolders);
    for (const id of remoteDeletes) removeRepoFile(`${MAP_DIR}/${id}.json`);
    for (const [id, raw] of remoteWrites) writeRepoFile(`${MAP_DIR}/${id}.json`, raw);

    // Rebuild the cloud index from the actual map files so the editor's list and
    // the map contents cannot drift apart. Conflicted maps keep the cloud version.
    const finalMaps = listRemoteMaps();
    const index = [...finalMaps.entries()].map(([id, m]) => mapSummary(id, m.data))
      .sort((a,b)=>(b.updated||0)-(a.updated||0));
    const deleted = [...tombstones].sort();
    writeRepoFile('_index.json', JSON.stringify(index));
    writeRepoFile('_deleted.json', JSON.stringify(deleted));
    writeRepoFile('_folders.json', JSON.stringify(mergedFolders));
    fs.mkdirSync(path.join(repoPath, MAP_DIR), { recursive: true });

    live.phase = '正在准备云端文件';
    // The cloud data paths are authoritative even if a repository-level .gitignore
    // happens to contain a broad `maps/` or `*.json` pattern.
    live.phase = '正在检查待上传变更';
    await git(['add', '-f', '-A', '--', MAP_DIR, '_index.json', '_deleted.json', '_folders.json']);
    const dirty = await git(['status', '--porcelain']);
    if (dirty) {
      live.phase = '正在提交本地变更';
      await git(['-c','user.name=MindSpark Local Sync','-c','user.email=mindspark-sync@users.noreply.github.com',
        'commit','-m',`MindSpark sync: ${new Date().toISOString()}`]);
      live.phase = '正在上传到 GitHub';
      await git(['push','origin',c.branch]);
    }

    live.phase = '正在更新双端同步基线';
    // Record the exact common state only after a successful push. If the push
    // failed, the next cycle starts from the remote branch and recomputes safely.
    const currentLocal = localMapMap();
    const currentRemote = listRemoteMaps();
    const conflicted = new Set(S.conflicts.all().map(x => x.id));
    for (const id of new Set([...currentLocal.keys(), ...currentRemote.keys(), ...states.keys()])) {
      if (conflicted.has(id)) continue;
      if (tombstones.has(id)) { setMapState(id, null, null); continue; }
      const l = currentLocal.get(id), r = currentRemote.get(id);
      if (l && r) setMapState(id, l.hash, r.hash);
    }
    writeMeta('lastSyncAt', Date.now());
    live.lastSyncAt = Date.now(); live.lastError = '';
    live.pushed = pushed.size; live.pulled = pulled.size;
    live.conflicts = S.conflicts.all().length;
    live.state = live.conflicts ? '存在待处理冲突' : '已同步';
    live.phase = live.conflicts ? '同步完成，等待处理冲突' : '同步完成';
    return status();
  }

  async function runNow() {
    if (running) return running;
    running = exclusiveOperation('正在执行双向同步', async () => {
      live.state = '同步中'; live.lastError = '';
      try { return await syncCycle(); }
      catch (e) {
        live.state = '同步失败'; live.lastError = e.message || String(e);
        throw e;
      } finally { live.conflicts = S.conflicts.all().length; }
    }).finally(()=>{ running = null; });
    return running;
  }
  function schedule(delay = 2500) {
    if (!config()) return;
    if (scheduled) clearTimeout(scheduled);
    scheduled = setTimeout(()=>{ scheduled = null; runNow().catch(e=>console.warn('[MindSpark sync]',e.message)); }, delay);
    if (scheduled.unref) scheduled.unref();
  }
  function start() {
    if (interval) return;
    interval = setInterval(()=>{ if (config()) runNow().catch(e=>console.warn('[MindSpark sync]',e.message)); }, 60000);
    if (interval.unref) interval.unref();
    if (config()) schedule(5000);
  }
  function listFoldersForClient(activeRows) {
    const tombs = S.folderTombs.all().map(f=>({ id:f.id, name:'Folder', parentId:f.parentId, updated:f.deletedAt, deletedAt:f.deletedAt }));
    const byId = new Map((activeRows || []).map(f=>[f.id,f]));
    for (const f of tombs) byId.set(f.id, f);
    return [...byId.values()];
  }
  async function resolveConflict(id, resolution) {
    return exclusiveOperation('正在处理同步冲突', async () => {
    const c = S.conflictGet.get(id);
    if (!c) throw new Error('冲突记录不存在或已处理。');
    if (resolution !== 'keep-local' && resolution !== 'keep-cloud') throw new Error('不支持的冲突处理方式。');
    const cfg = config();
    if (cfg && cfg.enabled) {
      // A conflict can sit in the queue while either side changes again. Refresh
      // both snapshots before allowing a destructive choice; never resolve an
      // outdated conflict against a newer cloud revision silently.
      await git(['fetch', '--depth=1', '--prune', 'origin']);
      await git(['checkout', '-B', cfg.branch, 'origin/' + cfg.branch]);
      const currentLocal = localMapMap().get(id) || null;
      const currentRemote = listRemoteMaps().get(id) || null;
      const localHash = currentLocal ? currentLocal.hash : null;
      const remoteHash = currentRemote ? currentRemote.hash : null;
      if (localHash !== c.localHash || remoteHash !== c.remoteHash) {
        S.conflictRefresh.run('冲突期间版本再次变化，请重新确认', currentLocal ? currentLocal.raw : null,
          currentRemote ? currentRemote.raw : null, localHash, remoteHash, Date.now(), id);
        throw new Error('冲突期间本地或云端版本又发生变化。冲突快照已刷新，请重新检查后再选择。');
      }
    }
    const chosen = resolution === 'keep-local' ? c.localData : c.remoteData;
    const other = resolution === 'keep-local' ? c.remoteData : c.localData;
    if (chosen) {
      const data = JSON.parse(chosen);
      // Cloud tombstones are final in MindSpark's repository format. Choosing a
      // local edit over a cloud deletion therefore creates a new map ID rather
      // than resurrecting an ID the cloud has explicitly deleted.
      if (resolution === 'keep-local' && !c.remoteData && c.kind === '云端删除与本地修改冲突') {
        const originalId = data.id || id;
        data.id = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
        data.title = (data.title || '未命名导图') + '（本地恢复副本）';
        upsertLocalMap(data);
        removeLocalMap(originalId);
        recordMapDelete(originalId);
        S.stateDel.run(originalId);
        S.mapTombDel.run(data.id);
      } else {
        data.id = id;
        upsertLocalMap(data);
        S.mapTombDel.run(id);
        // Keeping local means the current cloud version is the common baseline,
        // so the next cycle sees the local copy as dirty and pushes it. Keeping
        // cloud adopts the same hash on both sides.
        if (resolution === 'keep-local' && other) {
          const h = hashText(other);
          S.stateSet.run(id, h, h, Date.now());
        } else {
          const h = hashText(chosen);
          S.stateSet.run(id, h, c.remoteData ? hashText(c.remoteData) : null, Date.now());
        }
      }
    } else {
      removeLocalMap(id); recordMapDelete(id);
      S.stateDel.run(id);
    }
    S.conflictDel.run(id);
    schedule(500);
    return status();
    });
  }

  function disable() {
    S.configDel.run();
    live.state = '未配置'; live.lastError = '';
    if (scheduled) clearTimeout(scheduled); scheduled = null;
    return status();
  }

  async function stop() {
    stopping = true;
    if (scheduled) clearTimeout(scheduled);
    scheduled = null;
    if (interval) clearInterval(interval);
    interval = null;
    await Promise.all([...activeGitChildren].map(child => killProcessTree(child).catch(() => {})));
  }

  return {
    configure, runNow, schedule, start, status, conflicts, resolveConflict, disable, stop,
    recordMapDelete, recordFolderDelete, listFoldersForClient,
    repoPath,
  };
}

module.exports = { createSyncEngine, hashText, validRemote };
