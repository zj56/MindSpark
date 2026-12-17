import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSyncEngine } from '../sync-engine.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding:'utf8', stdio:['ignore','pipe','pipe'], env:{...process.env,GIT_TERMINAL_PROMPT:'0'} }).trim();
}
function writeMap(dir, map) {
  fs.mkdirSync(path.join(dir,'maps'),{recursive:true});
  fs.writeFileSync(path.join(dir,'maps',map.id+'.json'),JSON.stringify(map));
}
function seedRepo(root) {
  const bare=path.join(root,'remote.git');
  const seed=path.join(root,'seed');
  fs.mkdirSync(root,{recursive:true});
  git(['init','--bare','--initial-branch=main',bare],root);
  git(['clone',bare,seed],root);
  git(['config','user.name','Test'],seed); git(['config','user.email','test@example.invalid'],seed);
  fs.mkdirSync(path.join(seed,'maps'),{recursive:true});
  const cloud={id:'cloud-map',title:'Cloud original',updated:100,root:{id:'r',text:'Cloud'}};
  writeMap(seed,cloud);
  fs.writeFileSync(path.join(seed,'_index.json'),JSON.stringify([{id:cloud.id,title:cloud.title,updated:cloud.updated}]));
  fs.writeFileSync(path.join(seed,'_deleted.json'),'[]');
  fs.writeFileSync(path.join(seed,'_folders.json'),JSON.stringify([{id:'cloud-folder',name:'Cloud folder',parentId:null,updated:100}]));
  git(['add','-A'],seed); git(['commit','-m','seed'],seed); git(['push','origin','main'],seed);
  return {bare,seed};
}

test('local-first Git sync pulls, pushes, and surfaces same-map conflicts', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mindspark-sync-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {bare,seed}=seedRepo(root);
  const db=new DatabaseSync(':memory:');
  const maps=[{id:'local-map',data:JSON.stringify({id:'local-map',title:'Local only',updated:200,root:{id:'l',text:'Local'}})}];
  const folders=[{id:'local-folder',name:'Local folder',parentId:null,updated:200}];
  const tombFolders=[];
  const engine=createSyncEngine({
    db,dataDir:path.join(root,'data'),allowLocalRemotes:true,
    getLocalMaps:()=>maps.map(x=>({...x})),
    getLocalFolders:()=>folders.map(x=>({...x})),
    upsertLocalMap:m=>{const raw=JSON.stringify(m);const i=maps.findIndex(x=>x.id===m.id);if(i<0)maps.push({id:m.id,data:raw});else maps[i]={id:m.id,data:raw};},
    removeLocalMap:id=>{const i=maps.findIndex(x=>x.id===id);if(i>=0)maps.splice(i,1);},
    upsertLocalFolder:f=>{const i=folders.findIndex(x=>x.id===f.id);if(i<0)folders.push({...f});else folders[i]={...f};},
    removeLocalFolder:id=>{const i=folders.findIndex(x=>x.id===id);if(i>=0)folders.splice(i,1);tombFolders.push(id);},
  });

  const first=await engine.configure({remoteUrl:bare,branch:'main'});
  assert.equal(first.state,'已同步');
  assert.ok(maps.some(x=>x.id==='cloud-map'),'cloud-only map should be pulled');
  assert.ok(git(['show','main:maps/local-map.json'],bare).includes('Local only'),'local-only map should be pushed');
  assert.ok(folders.some(f=>f.id==='cloud-folder'),'cloud-only folder should be pulled');
  assert.ok(JSON.parse(git(['show','main:_folders.json'],bare)).some(f=>f.id==='local-folder'),'local-only folder should be pushed');

  // Local folder deletions are synced as tombstones rather than disappearing.
  engine.recordFolderDelete('local-folder',null);
  folders.splice(folders.findIndex(f=>f.id==='local-folder'),1);
  await engine.runNow();
  assert.ok(JSON.parse(git(['show','main:_folders.json'],bare)).some(f=>f.id==='local-folder'&&f.deletedAt),'folder tombstone should reach cloud');
  git(['pull','--rebase','origin','main'],seed);
  const remoteFolderRows=JSON.parse(fs.readFileSync(path.join(seed,'_folders.json'),'utf8'));
  const remoteFolder=remoteFolderRows.find(f=>f.id==='cloud-folder');
  remoteFolder.deletedAt=Date.now();
  fs.writeFileSync(path.join(seed,'_folders.json'),JSON.stringify(remoteFolderRows));
  git(['add','-A'],seed); git(['commit','-m','delete cloud folder'],seed); git(['push','origin','main'],seed);
  await engine.runNow();
  assert.ok(!folders.some(f=>f.id==='cloud-folder'),'cloud folder tombstone should remove local active folder');
  assert.ok(tombFolders.includes('cloud-folder'),'cloud folder tombstone should be recorded locally');

  const local=JSON.parse(maps.find(x=>x.id==='local-map').data); local.title='Local updated';
  maps[maps.findIndex(x=>x.id==='local-map')].data=JSON.stringify(local);
  await engine.runNow();
  assert.ok(git(['show','main:maps/local-map.json'],bare).includes('Local updated'));

  // Make an independent cloud edit and verify it is pulled into SQLite.
  git(['pull','--rebase','origin','main'],seed);
  const cloud=JSON.parse(fs.readFileSync(path.join(seed,'maps','cloud-map.json'),'utf8'));
  cloud.title='Cloud updated'; writeMap(seed,cloud);
  git(['add','-A'],seed); git(['commit','-m','cloud edit'],seed); git(['push','origin','main'],seed);
  await engine.runNow();
  assert.equal(JSON.parse(maps.find(x=>x.id==='cloud-map').data).title,'Cloud updated');

  // Change the same map on both sides from the shared baseline.
  const localCloud=JSON.parse(maps.find(x=>x.id==='cloud-map').data);
  localCloud.title='Local conflict version';
  maps[maps.findIndex(x=>x.id==='cloud-map')].data=JSON.stringify(localCloud);
  git(['pull','--rebase','origin','main'],seed);
  const remoteCloud=JSON.parse(fs.readFileSync(path.join(seed,'maps','cloud-map.json'),'utf8'));
  remoteCloud.title='Remote conflict version'; writeMap(seed,remoteCloud);
  git(['add','-A'],seed); git(['commit','-m','remote conflict edit'],seed); git(['push','origin','main'],seed);
  await engine.runNow();
  assert.equal(engine.conflicts().length,1);
  assert.equal(engine.conflicts()[0].id,'cloud-map');
  await engine.resolveConflict('cloud-map','keep-local');
  await engine.runNow();
  assert.ok(git(['show','main:maps/cloud-map.json'],bare).includes('Local conflict version'));
  assert.equal(engine.conflicts().length,0);

  // A cloud tombstone must not silently discard a locally edited map. Keeping
  // the local version creates a new ID because cloud tombstones are final.
  const localAfterConflict=JSON.parse(maps.find(x=>x.id==='cloud-map').data);
  localAfterConflict.title='Local edit after cloud deletion';
  maps[maps.findIndex(x=>x.id==='cloud-map')].data=JSON.stringify(localAfterConflict);
  git(['pull','--rebase','origin','main'],seed);
  fs.unlinkSync(path.join(seed,'maps','cloud-map.json'));
  fs.writeFileSync(path.join(seed,'_deleted.json'),JSON.stringify(['cloud-map']));
  fs.writeFileSync(path.join(seed,'_index.json'),JSON.stringify([]));
  git(['add','-A'],seed); git(['commit','-m','cloud delete'],seed); git(['push','origin','main'],seed);
  await engine.runNow();
  assert.equal(engine.conflicts().length,1);
  assert.match(engine.conflicts()[0].kind,/云端删除/);
  await engine.resolveConflict('cloud-map','keep-local');
  await engine.runNow();
  assert.equal(engine.conflicts().length,0);
  assert.ok(git(['show','main:_deleted.json'],bare).includes('cloud-map'));
  const remoteFiles=git(['ls-tree','-r','--name-only','main'],bare).split(/\r?\n/);
  const duplicatePath=remoteFiles.find(x=>/^maps\/.+\.json$/.test(x)&&x!=='maps/cloud-map.json');
  assert.ok(duplicatePath,'local recovery copy should be uploaded under a new ID');
  assert.ok(git(['show','main:'+duplicatePath],bare).includes('本地恢复副本'));
  db.close();
});

test('concurrent first-connect requests share one clone and serialize Git operations', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mindspark-sync-concurrent-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {bare}=seedRepo(root);
  const db=new DatabaseSync(':memory:');
  const maps=[];
  const folders=[];
  const engine=createSyncEngine({
    db,dataDir:path.join(root,'data'),allowLocalRemotes:true,
    getLocalMaps:()=>maps.map(x=>({...x})),
    getLocalFolders:()=>folders.map(x=>({...x})),
    upsertLocalMap:m=>{const raw=JSON.stringify(m);const i=maps.findIndex(x=>x.id===m.id);if(i<0)maps.push({id:m.id,data:raw});else maps[i]={id:m.id,data:raw};},
    removeLocalMap:id=>{const i=maps.findIndex(x=>x.id===id);if(i>=0)maps.splice(i,1);},
    upsertLocalFolder:f=>{const i=folders.findIndex(x=>x.id===f.id);if(i<0)folders.push({...f});else folders[i]={...f};},
    removeLocalFolder:id=>{const i=folders.findIndex(x=>x.id===id);if(i>=0)folders.splice(i,1);},
  });
  const results=await Promise.all([
    engine.configure({remoteUrl:bare,branch:'main'}),
    engine.configure({remoteUrl:bare,branch:'main'}),
    engine.configure({remoteUrl:bare,branch:'main'}),
    engine.runNow(),
  ]);
  assert.ok(results.every(result=>result.state==='已同步'));
  assert.equal(engine.status().configured,true);
  assert.equal(engine.status().busy,false);
  assert.ok(maps.some(map=>map.id==='cloud-map'));
  await engine.stop();
  db.close();
});
