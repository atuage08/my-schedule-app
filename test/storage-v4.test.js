import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import * as model from '../src/model.js';
import {createBackup,readBackupFile,MAX_FILE_BYTES} from '../src/backup.js';
import {createBatchImporter,parseBatchImport} from '../src/batch-import.js';
import {NOTIFICATIONS_ENABLED} from '../src/features.js';
import {LIMITS,STORAGE_KEY,V4_STORAGE_KEY,parseState,serializeState,upgradeStateToV4} from '../src/model.js';
import {bootNotificationStore} from '../src/notification-connection.js';
import {REMOVAL_KEY,readRemovals,removalEligible,removalURL} from '../src/notification-removals.js';
import {LOCK_NAME,META_KEY,MIGRATION_V4_KEY,V4_ENDED_KEY,V4_STATE_KEY,V4_META_KEY,ScheduleStore} from '../src/storage.js';

const day='2026-11-09';
const now=()=>new Date(2026,10,12,12);
const task={id:'fictional-series',type:'task',title:'架空の反復タスク',due:day,pinned:false,repeat:'daily',excluded:['2026-11-10']};
const event={id:'fictional-event',type:'event',title:'架空の予定',start:day+'T12:00',end:day+'T13:00',allDay:false,repeat:'none',excluded:[]};
const history={id:'fictional-history',title:task.title,due:'2026-11-08',completedAt:now().toISOString(),
  sourceId:task.id,seriesId:task.id,task:{...task,due:'2026-11-08'}};
const removal={itemId:'fictional-removed',operationId:'fictional-removal',title:'架空の解除待ち予定',
  phase:'pending',reason:'deleted',createdAt:now().toISOString()};
const removalRaw=JSON.stringify({version:1,entries:[removal]});

function legacy(version=1){
  const series={id:'fictional-recurring-event',type:'event',title:'架空の反復予定',start:'2026-11-02T12:00',end:'2026-11-02T13:00',
    allDay:false,repeat:'weekly',excluded:[day]};
  const exception={...series,id:'fictional-event-exception',start:'2026-11-11T12:00',end:'2026-11-11T13:00',
    repeat:'none',excluded:[],eventSeriesId:series.id,exceptionDate:day};
  const result=structuredClone({version,items:[event,task,series,exception],history:[history]});
  if(version>=2)result.items[0].notification={enabled:true,notifyAt:'2026-11-09T03:00:00.000Z'};
  if(version===3)result.notificationLink={version:1,mode:'ready',records:[{
    itemId:event.id,generationId:'gen-a',operationId:'op-a',status:'unknown',
    desired:{enabled:true,notifyAt:result.items[0].notification.notifyAt,title:event.title},
    pending:{operationId:'op-b',expectedGenerationId:'gen-a',generationId:'gen-b',operation:'upsert',title:event.title,
      notifyAt:result.items[0].notification.notifyAt,status:'unknown'}
  }],legacyRemovals:[{...removal}]};
  return result;
}

const active='{"version":1,"phase":"active"}';
function fixture(raw=serializeState(legacy()),{activated=false,clock=now}={}){
  const values=new Map([[STORAGE_KEY,activated?serializeState(legacy()):raw],[REMOVAL_KEY,removalRaw]]),writes=[],hooks={};
  if(activated){values.set(V4_STATE_KEY,active);if(raw!==null)values.set(V4_STORAGE_KEY,raw);}
  let lock=Promise.resolve();
  const storage={
    getItem(key){hooks.read?.(key);return values.get(key)??null;},
    setItem(key,value){hooks.beforeWrite?.(key);values.set(key,value);writes.push(key);hooks.afterWrite?.(key);}
  };
  const locks={request(name,options,action){
    assert.equal(name,LOCK_NAME);
    assert.equal(options.mode,'exclusive');
    const result=lock.then(action);
    lock=result.catch(()=>{});
    return result;
  }};
  const makeStore=()=>new ScheduleStore({storage,locks,now:clock,upgradeV4:true});
  return {values,writes,hooks,storage,locks,store:makeStore(),makeStore};
}

const source=async data=>readBackupFile((await createBackup(data,now())).file);
async function approveMigration(store){
  await store.refresh();
  const result=await store.confirmBackup(await store.backup());
  assert.equal(result.current,true);
  return store.token();
}
async function migrate(store){
  return store.migrate({legacyClosed:true},await approveMigration(store));
}

test('a missing old key with legacy backup metadata can be explicitly recovered before first v4 use',async()=>{
  const f=fixture();
  f.values.delete(STORAGE_KEY);
  const oldMeta='{"version":1,"engaged":true,"confirmed":null}';
  f.values.set(META_KEY,oldMeta);
  await f.store.initialize();
  assert.deepEqual(f.writes,[]);
  const incoming=await source(legacy(3)),preview=f.store.preview(incoming);
  assert.equal(preview.initialRecovery,true);
  assert.equal(preview.base.raw,null);
  assert.equal((await f.store.restore(preview,{replace:true})).ok,false);
  assert.equal((await f.store.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).ok,true);
  assert.equal(f.storage.getItem(STORAGE_KEY),null);
  assert.equal(f.storage.getItem(META_KEY),oldMeta);
  assert.equal(parseState(f.storage.getItem(V4_STORAGE_KEY)).version,4);
  assert.equal(f.storage.getItem(V4_STATE_KEY),active);
});

test('initial recovery permanently retires an approval rejected before journaling on a changed day',async()=>{
  let crossing=false,reads=0;
  const f=fixture(null,{clock:()=>crossing&&++reads>=2?new Date(2026,10,13,12):now()});
  await f.store.refresh();
  const incoming=await source(legacy(3)),preview=f.store.preview(incoming);
  const approval={replace:true,emergency:true,quarantine:'skip'};
  crossing=true;
  assert.equal((await f.store.restore(preview,approval)).reason,'date');
  assert.deepEqual(f.writes,[]);
  crossing=false;
  assert.equal((await f.store.restore(preview,approval)).reason,'conflict');
  assert.deepEqual(f.writes,[]);
  const latest=f.store.preview(incoming);
  assert.equal((await f.store.restore(latest,{replace:false})).reason,'approval');
  assert.equal((await f.store.restore(latest,approval)).ok,true);
});

test('initial recovery invalidates a replaced candidate and a detected external storage change',async()=>{
  const f=fixture(null);
  await f.store.refresh();
  const older=f.store.preview(await source(legacy())),nextSource=await source(legacy(2));
  const latest=f.store.preview(nextSource);
  const approval={replace:true,emergency:true,quarantine:'skip'};
  assert.equal((await f.store.restore(older,approval)).reason,'conflict');
  assert.deepEqual(f.writes,[]);
  f.values.set(STORAGE_KEY,serializeState(legacy(3)));
  assert.equal((await f.store.restore(latest,approval)).reason,'conflict');
  f.values.delete(STORAGE_KEY);
  assert.equal((await f.store.restore(latest,approval)).reason,'conflict');
  assert.deepEqual(f.writes,[]);
  await f.store.refresh();
  assert.equal((await f.store.restore(f.store.preview(nextSource),approval)).ok,true);
});

test('initial recovery cannot reuse approval after a timezone change during journaling',async()=>{
  const original=process.env.TZ;
  try{
    process.env.TZ='UTC';
    const f=fixture(null,{clock:()=>new Date('2026-11-12T09:00:00Z')});
    await f.store.refresh();
    const incoming=await source(legacy()),preview=f.store.preview(incoming);
    const approval={replace:true,emergency:true,quarantine:'skip'};
    f.hooks.afterWrite=key=>{if(key===V4_STATE_KEY)process.env.TZ='Asia/Tokyo';};
    assert.equal((await f.store.restore(preview,approval)).reason,'date');
    assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
    const journal=f.storage.getItem(V4_STATE_KEY);
    assert.equal(JSON.parse(journal).phase,'pending');
    f.hooks.afterWrite=null;
    process.env.TZ='UTC';
    assert.equal((await f.store.restore(preview,approval)).reason,'conflict');
    assert.equal(f.storage.getItem(V4_STATE_KEY),journal);
    assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
    assert.equal((await f.store.endMigration({confirmed:true})).ok,true);
    assert.equal((await f.store.restore(f.store.preview(incoming),approval)).ok,true);
  }finally{
    if(original===undefined)delete process.env.TZ;else process.env.TZ=original;
  }
});

test('an interrupted sample attempt can be ended before a newly arrived legacy source is approved',async()=>{
  const f=fixture(),old=serializeState(legacy(3));
  f.values.delete(STORAGE_KEY);
  f.hooks.beforeWrite=key=>{if(key===V4_STORAGE_KEY)throw Error('fictional write failure');};
  assert.equal((await f.store.initialize()).reason,'save');
  const journal=f.storage.getItem(V4_STATE_KEY);
  assert.equal(JSON.parse(journal).sourceDigest,null);
  assert.equal(f.store.canEndMigration,true);
  assert.equal(f.store.canInitialRecover,false);
  assert.equal(f.store.canRestore,false);
  const staleEndApproval=f.store.token();
  f.hooks.beforeWrite=null;
  f.values.set(STORAGE_KEY,old);
  assert.equal((await f.store.endMigration({confirmed:true},staleEndApproval)).reason,'conflict');
  const reopened=f.makeStore();
  assert.equal((await reopened.initialize()).reason,'conflict');
  assert.equal((await reopened.endMigration({confirmed:false})).ok,false);
  assert.equal((await reopened.endMigration({confirmed:true})).ok,true);
  assert.equal(f.storage.getItem(STORAGE_KEY),old);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
  assert.ok([...f.values.values()].some(raw=>typeof raw==='string'&&raw.includes(JSON.stringify(journal))));
  assert.equal((await reopened.migrate({legacyClosed:true})).reason,'migration-approval');
  assert.equal((await migrate(reopened)).ok,true);
  assert.deepEqual(reopened.state.items,legacy(3).items);
});

test('initial recovery stops when activation evidence or legacy data appears before its first body write',async()=>{
  const old=serializeState(legacy(2));
  const incoming=await source(legacy(3));
  for(const [key,value] of [[STORAGE_KEY,old],[V4_META_KEY,'{"version":1,"engaged":true,"confirmed":null}'],[V4_ENDED_KEY,'[]']]){
    const f=fixture();
    f.values.delete(STORAGE_KEY);
    f.values.set(META_KEY,'{"version":1,"engaged":true,"confirmed":null}');
    await f.store.initialize();
    const preview=f.store.preview(incoming);
    f.hooks.afterWrite=written=>{if(written===V4_STATE_KEY)f.values.set(key,value);};
    assert.equal((await f.store.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).ok,false);
    assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
    assert.equal(f.storage.getItem(key),value);
    assert.equal(JSON.parse(f.storage.getItem(V4_STATE_KEY)).phase,'pending');
    if(key===V4_META_KEY)assert.equal(f.store.canEndMigration,false);
  }
});

test('an unverified sample body can be preserved before retrying against an explicit legacy source',async()=>{
  const f=fixture();
  f.values.delete(STORAGE_KEY);
  f.hooks.beforeWrite=key=>{
    if(key===V4_STATE_KEY&&f.values.has(V4_STORAGE_KEY))throw Error('fictional activation failure');
  };
  assert.equal((await f.store.initialize()).reason,'unverified');
  f.hooks.beforeWrite=null;
  const sample=f.storage.getItem(V4_STORAGE_KEY);
  f.values.set(STORAGE_KEY,serializeState(legacy()));
  const reopened=f.makeStore();
  assert.equal((await reopened.initialize()).reason,'conflict');
  assert.equal((await reopened.endMigration({confirmed:true})).ok,true);
  assert.equal((await migrate(reopened)).ok,true);
  assert.equal(JSON.parse(f.storage.getItem(V4_ENDED_KEY))[0].candidate,sample);
  assert.deepEqual(reopened.state.items,legacy().items);
});

test('a replaced rule at the same slot preserves deleted and detached exceptions through v4 round trips',async()=>{
  const data=upgradeStateToV4(legacy(),'fictional-archived-rule');
  const old={fromSlot:0,base:'2026-11-09',repeat:'weekly',anchorDay:9,anchorMonth:11,generation:'old-monday'};
  const current={...old,base:'2026-11-11',anchorDay:11,generation:'new-wednesday'};
  Object.assign(data.items[1],{repeat:'weekly',due:current.base,excluded:[]});
  const detached={...task,id:'fictional-detached-task',repeat:'none',due:'2026-12-01',excluded:[]};
  data.items.push(detached);
  const series={seriesId:task.id,itemId:task.id,currentSlot:0,rules:[current],retiredRules:[old],exceptions:[
    {slotNo:1,kind:'deleted',originalDue:'2026-11-16',originalRuleGeneration:old.generation,taskId:null},
    {slotNo:2,kind:'detached',originalDue:'2026-11-23',originalRuleGeneration:old.generation,taskId:detached.id}
  ]};
  data.taskSeries.push(series);
  const raw=serializeState(data),f=fixture(raw,{activated:true});
  assert.doesNotThrow(()=>model.assertTaskRuleMappings(data));
  await f.store.refresh();
  assert.deepEqual(f.store.state.taskSeries,[series]);
  const snapshot=await f.store.backup();
  const preview=f.store.preview(await readBackupFile(snapshot.file));
  assert.equal((await f.store.confirmBackup(snapshot)).current,true);
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  const reopened=f.makeStore();
  await reopened.refresh();
  const rolledSeries={...series,currentSlot:3};
  assert.deepEqual(reopened.state.taskSeries,[rolledSeries]);
  assert.deepEqual(reopened.state.items.at(-1),detached);
  assert.equal(reopened.state.items[1].due,'2026-12-02');
  const wrongCurrent=structuredClone(data);
  wrongCurrent.items[1].due=old.base;
  assert.throws(()=>serializeState(wrongCurrent),/発生回・関連情報/);
  const duplicateGeneration=structuredClone(data);
  duplicateGeneration.taskSeries[0].retiredRules[0].generation=current.generation;
  assert.throws(()=>serializeState(duplicateGeneration),/発生回・関連情報/);
  const endedSeries=structuredClone(data);
  endedSeries.items=endedSeries.items.filter(item=>item.id!==task.id);
  Object.assign(endedSeries.taskSeries[0],{itemId:null,currentSlot:null});
  assert.deepEqual(parseState(serializeState(endedSeries)).items.at(-1),detached);
  const changedCadence=structuredClone(data);
  changedCadence.items[1].repeat=changedCadence.taskSeries[0].rules[0].repeat='biweekly';
  assert.throws(()=>model.assertTaskRuleMappings(changedCadence),{code:'task-rule-mapping',seriesId:task.id,slotNo:1});
  const incoming=new File([JSON.stringify({format:'my-schedule-backup',formatVersion:4,exportedAt:now().toISOString(),
    data:changedCadence})],'fictional-mapping.json');
  assert.deepEqual((await readBackupFile(incoming)).data,changedCadence);
  assert.deepEqual(reopened.state.taskSeries,[rolledSeries]);
});

for(const version of [1,2,3])test('v'+version+' boot migration preserves every legacy field and exact archived bytes',async()=>{
  const original=legacy(version),raw=' \n'+serializeState(original)+'\n',f=fixture(raw);
  f.values.set(META_KEY,'{"version":1,"engaged":true,"confirmed":null}');
  const legacyMeta=f.storage.getItem(META_KEY);
  assert.equal(NOTIFICATIONS_ENABLED,false);
  await bootNotificationStore(f.store,'');
  assert.equal(f.store.status,'migration-required');
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
  assert.equal((await f.store.migrate({legacyClosed:true})).reason,'migration-approval');
  const result=await migrate(f.store);
  assert.equal(result.migrated,true);
  const {saveGeneration,saveRevision,taskSeries,...data}=f.store.state;
  assert.equal(saveGeneration,saveRevision);
  assert.deepEqual(taskSeries,[]);
  assert.deepEqual({...data,version},original);
  assert.deepEqual(f.writes,[V4_STATE_KEY,MIGRATION_V4_KEY,V4_STORAGE_KEY,V4_STATE_KEY,V4_META_KEY]);
  assert.equal(f.storage.getItem(STORAGE_KEY),raw);
  assert.equal(f.storage.getItem(META_KEY),legacyMeta);
  assert.equal(JSON.parse(f.values.get(MIGRATION_V4_KEY)).entries[0].raw,raw);
  assert.equal(f.values.get(REMOVAL_KEY),removalRaw);
  assert.deepEqual((await f.store.migrationBackup(0,4)).data,original);
  const reopened=f.makeStore();
  await reopened.refresh();
  assert.deepEqual(reopened.state,f.store.state);
  assert.deepEqual(await source(reopened.state),{data:reopened.state,exportedAt:now().toISOString()});
});

test('v4 validates sparse rules, current slot, detached items and a consumed then cancelled slot',async()=>{
  const data=upgradeStateToV4(legacy(),'fictional-save');
  const standalone={...task,id:'fictional-detached',repeat:'none',excluded:[]};
  data.items.push(standalone,{...standalone,id:'fictional-restored'});
  data.taskSeries.push({seriesId:task.id,itemId:task.id,currentSlot:1,
    rules:[{fromSlot:0,base:'2026-11-08',repeat:'daily',anchorDay:8,anchorMonth:11,generation:'fictional-rule'}],
    exceptions:[{slotNo:2,kind:'detached',originalDue:'2026-11-10',taskId:standalone.id}]});
  Object.assign(data.history[0],{occurrence:{seriesId:task.id,slotNo:0},restoredAt:now().toISOString(),restoredItemId:'fictional-restored'});
  assert.deepEqual((await source(data)).data,data);
  for(const invalidate of [
    d=>d.taskSeries[0].currentSlot=0,
    d=>d.taskSeries[0].rules[0].fromSlot=3,
    d=>d.taskSeries[0].exceptions[0].taskId=event.id,
    d=>d.taskSeries[0].exceptions[0].slotNo=0,
    d=>d.history[0].occurrence.seriesId='missing-series',
    d=>d.history[0].restoredItemId=standalone.id,
    d=>d.taskSeries[0].exceptions.push({...d.taskSeries[0].exceptions[0]}),
    d=>delete d.history[0].restoredItemId,
  ]){
    const changed=structuredClone(data);
    invalidate(changed);
    assert.throws(()=>serializeState(changed));
  }
  const f=fixture(serializeState(data),{activated:true});
  await f.store.refresh();
  assert.equal((await f.store.rollover()).committed,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,4);
  assert.deepEqual(f.store.state.history,data.history);
  assert.equal((await f.store.mutate(d=>{d.items[1].title='架空の変更';})).ok,false);
  assert.equal((await f.store.mutate(d=>{d.taskSeries=[];})).ok,false);
  assert.equal((await f.store.mutate(d=>{d.items[0].title='架空の通常編集';})).ok,true);
});

for(const repeat of ['weekly','biweekly'])test('v4 reads a forward weekday or frequency change with a traceable original deadline: '+repeat,async()=>{
  const data=upgradeStateToV4(legacy(),'fictional-save');
  Object.assign(data.items[1],{due:'2026-11-18',repeat});
  const rules=[
    {fromSlot:0,base:'2026-11-02',repeat:'weekly',anchorDay:2,anchorMonth:11,generation:'monday'},
    {fromSlot:2,base:'2026-11-18',repeat,anchorDay:18,anchorMonth:11,generation:'wednesday'}
  ];
  const nextDate=repeat==='weekly'?'2026-11-25':'2026-12-02';
  const historical={slotNo:3,kind:'deleted',originalDue:'2026-11-23',taskId:null,originalRuleGeneration:'monday'};
  data.taskSeries.push({seriesId:task.id,itemId:task.id,currentSlot:2,rules,exceptions:[historical]});
  assert.deepEqual((await source(data)).data,data);
  if(repeat==='weekly')assert.doesNotThrow(()=>model.assertTaskRuleMappings(data));
  else assert.throws(()=>model.assertTaskRuleMappings(data),{code:'task-rule-mapping',seriesId:task.id,slotNo:3});
  data.taskSeries[0].exceptions[0]={slotNo:3,kind:'deleted',originalDue:nextDate,taskId:null};
  assert.doesNotThrow(()=>serializeState(data));
  for(const mutation of [
    entry=>{entry.exceptions[0].originalDue='2026-11-23';},
    entry=>{entry.exceptions[0].originalRuleGeneration='monday';},
    entry=>{entry.exceptions[0].originalRuleGeneration='unretained';},
    entry=>{entry.exceptions[0].slotNo=4;},
    (entry,item)=>{Object.assign(entry.rules[1],{base:'2026-11-09',anchorDay:9});item.due='2026-11-09';entry.exceptions=[];},
    (entry,item)=>{Object.assign(entry.rules[1],{base:'2026-11-08',anchorDay:8});item.due='2026-11-08';entry.exceptions=[];},
  ]){
    const invalid=structuredClone(data);
    mutation(invalid.taskSeries[0],invalid.items[1]);
    assert.throws(()=>serializeState(invalid),/発生回・関連情報/);
  }
});

test('new rule changes reject unproved exception mappings even when the old generation is in rules',async()=>{
  const before=upgradeStateToV4(legacy(),'fictional-save');
  const monday={fromSlot:0,base:'2026-11-02',repeat:'weekly',anchorDay:2,anchorMonth:11,generation:'monday'};
  const exception={slotNo:3,kind:'deleted',originalDue:'2026-11-23',originalRuleGeneration:'monday',taskId:null};
  Object.assign(before.items[1],{due:'2026-11-02',repeat:'weekly'});
  before.taskSeries.push({seriesId:task.id,itemId:task.id,currentSlot:0,rules:[monday],exceptions:[exception]});
  for(const archived of [false,true]){
    const candidate=structuredClone(before),entry=candidate.taskSeries[0];
    const wednesday={...monday,fromSlot:archived?0:2,base:'2026-11-18',anchorDay:18,generation:'wednesday',repeat:'biweekly'};
    Object.assign(candidate.items[1],{due:wednesday.base,repeat:wednesday.repeat});
    entry.rules=archived?[wednesday]:[monday,wednesday];
    entry.retiredRules=archived?[monday]:[];
    if(!archived)entry.currentSlot=2;
    assert.throws(()=>model.assertV4Mutation(before,candidate),{code:'task-rule-mapping',seriesId:task.id,slotNo:3});
    const weekday=structuredClone(candidate);
    weekday.items[1].repeat=weekday.taskSeries[0].rules.at(-1).repeat='weekly';
    assert.doesNotThrow(()=>model.assertTaskRuleMappings(weekday,before));
    const raw=serializeState(candidate),f=fixture(raw,{activated:true});
    await f.store.refresh();
    const current=model.taskRecurrences(f.store.state,day).get(task.id);
    assert.equal(current.blocked,true);
    assert.deepEqual(current.ruleMappingSlots,[3]);
    assert.equal((await f.store.rollover()).committed,false);
    assert.equal((await f.store.mutate(d=>model.complete(d,task.id))).ok,false);
    assert.equal((await f.store.mutate(d=>model.removeItem(d,task.id))).ok,false);
    assert.equal((await f.store.mutate(d=>model.restore(d,history.id))).ok,false);
    const anotherTab=f.makeStore();
    await anotherTab.refresh();
    assert.equal((await anotherTab.mutate(d=>{d.items[0].title='架空の別タブの編集';})).ok,true);
    const stale=await f.store.mutate(d=>{d.items[0].title='架空の古い編集';});
    assert.equal(stale.reason,'conflict');
    const snapshot=await f.store.backup(),incoming=await readBackupFile(snapshot.file);
    assert.deepEqual(incoming.data.taskSeries,[entry]);
    assert.deepEqual(incoming.data.history,before.history);
    const preview=f.store.preview(incoming);
    assert.equal((await f.store.confirmBackup(snapshot)).current,true);
    assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
    await anotherTab.refresh();
    assert.deepEqual(anotherTab.state.taskSeries,[entry]);
    assert.deepEqual(model.taskRuleMappingConflicts(anotherTab.state).get(task.id),[3]);
  }
  const aligned=structuredClone(before);
  delete aligned.taskSeries[0].exceptions[0].originalRuleGeneration;
  const shifted=structuredClone(aligned);
  Object.assign(shifted.items[1],{due:'2026-11-09',repeat:'biweekly'});
  shifted.taskSeries[0].rules=[{...monday,base:'2026-11-09',anchorDay:9,repeat:'biweekly',generation:'new-monday'}];
  shifted.taskSeries[0].exceptions[0].originalDue='2026-12-21';
  assert.throws(()=>model.assertTaskRuleMappings(shifted,aligned),{code:'task-rule-mapping',seriesId:task.id,slotNo:3});
});

for(const archived of [false,true])test('a series rule edit cannot discard or reassign an existing exception with its old rule in '+(archived?'retiredRules':'rules'),async()=>{
  const before=upgradeStateToV4(legacy(),'fictional-save');
  const monday={fromSlot:0,base:'2026-11-02',repeat:'weekly',anchorDay:2,anchorMonth:11,generation:'monday'};
  const exception={slotNo:3,kind:'deleted',originalDue:'2026-11-23',originalRuleGeneration:'monday',taskId:null};
  const independent={...task,id:'fictional-independent',repeat:'none',excluded:[]};
  Object.assign(before.items[1],{due:monday.base,repeat:'weekly'});
  before.items.push(independent);
  before.taskSeries.push({seriesId:task.id,itemId:task.id,currentSlot:0,rules:[monday],exceptions:[exception]});
  const weekday=structuredClone(before),entry=weekday.taskSeries[0];
  const wednesday={...monday,fromSlot:archived?0:2,base:'2026-11-18',anchorDay:18,generation:'wednesday'};
  entry.rules=archived?[wednesday]:[monday,wednesday];
  entry.retiredRules=archived?[monday]:[];
  if(!archived)entry.currentSlot=2;
  weekday.items[1].due=wednesday.base;
  assert.doesNotThrow(()=>model.assertTaskRuleMappings(weekday,before));

  const wrongMapping={code:'task-rule-mapping',seriesId:task.id,slotNo:3};
  for(const change of [
    series=>{series.exceptions=[];},
    series=>{Object.assign(series.exceptions[0],{slotNo:4,originalDue:'2026-11-30'});},
    series=>{Object.assign(series.exceptions[0],{slotNo:4,originalDue:archived?'2026-12-16':'2026-12-02',originalRuleGeneration:'wednesday'});},
    series=>{Object.assign(series.exceptions[0],{originalDue:archived?'2026-12-09':'2026-11-25',originalRuleGeneration:'wednesday'});},
    series=>{Object.assign(series.exceptions[0],{kind:'detached',taskId:independent.id});},
  ]){
    const candidate=structuredClone(weekday);
    change(candidate.taskSeries[0]);
    assert.doesNotThrow(()=>serializeState(candidate));
    assert.throws(()=>model.assertTaskRuleMappings(candidate,before),wrongMapping);
  }

  const ambiguous=structuredClone(weekday);
  ambiguous.items[1].repeat=ambiguous.taskSeries[0].rules.at(-1).repeat='biweekly';
  assert.throws(()=>model.assertTaskRuleMappings(ambiguous,before),wrongMapping);
  const original=serializeState(before),f=fixture(original,{activated:true});
  await f.store.refresh();
  const base=f.store.token();
  const applyCandidate=draft=>{
    draft.items[1].due=wednesday.base;
    draft.taskSeries=structuredClone(weekday.taskSeries);
    draft.taskSeries[0].exceptions=[];
  };
  assert.equal((await f.store.mutate(applyCandidate,base)).reason,'task-rule-mapping');
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),original);
  const other=f.makeStore();
  await other.refresh();
  assert.equal((await other.mutate(draft=>{draft.items[0].title='架空の別タブ更新';})).ok,true);
  const latest=f.storage.getItem(V4_STORAGE_KEY);
  assert.equal((await f.store.mutate(applyCandidate,base)).reason,'conflict');
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),latest);
  assert.deepEqual(f.store.state.taskSeries,before.taskSeries);
  assert.deepEqual(f.store.state.history,before.history);
  assert.deepEqual(f.store.state.items.at(-1),independent);

  const withoutException=structuredClone(before);
  withoutException.taskSeries[0].exceptions=[];
  assert.doesNotThrow(()=>model.assertTaskRuleMappings(withoutException,before));
  const snapshot=await f.store.backup();
  const preview=f.store.preview(await source(withoutException));
  assert.equal((await f.store.confirmBackup(snapshot)).current,true);
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  assert.deepEqual(f.store.state.taskSeries[0].exceptions,[]);
  assert.deepEqual(f.store.state.history,before.history);
  assert.deepEqual(f.store.state.items.at(-1),independent);
});

test('capacity expansion blocks migration before any write and preserves export of the original',async()=>{
  const data={version:1,items:[],history:[]};
  const h={id:'',title:'架'.repeat(160),due:null,completedAt:now().toISOString()};
  let remaining=LIMITS.storageChars-JSON.stringify(data).length;
  while(remaining>JSON.stringify(h).length+6){
    const entry={...h,id:'h'+data.history.length};
    remaining-=JSON.stringify(entry).length+(data.history.length?1:0);
    data.history.push(entry);
  }
  const raw=serializeState(data).replace(/\]}$/,' '.repeat(remaining)+']}');
  // Whitespace is part of the archive, but does not increase the converted state size.
  assert.equal(raw.length,LIMITS.storageChars);
  const shortfall=LIMITS.storageChars-serializeState(data).length;
  if(shortfall>=70){
    const additional={...h,id:'additional',title:'仮'};
    const bytes=JSON.stringify(additional).length+1;
    if(shortfall>=bytes){additional.title='仮'.repeat(1+shortfall-bytes);data.history.push(additional);}
  }
  const full=serializeState(data),f=fixture(full);
  const result=await migrate(f.store);
  assert.equal(result.reason,'migration-format');
  assert.equal(f.store.status,'migration-required');
  assert.equal(f.values.get(STORAGE_KEY),full);
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.store.mutate(()=>{})).ok,false);
  assert.equal((await f.store.backup()).data.version,1);
});

for(const mode of ['archive quota','archive readback','body quota','unverified body','intervening writer'])test('migration protects data on '+mode,async()=>{
  const f=fixture(),original=f.values.get(STORAGE_KEY);
  const foreign=serializeState({...legacy(),items:[event]});
  f.hooks.beforeWrite=key=>{
    if(mode==='archive quota'&&key===MIGRATION_V4_KEY||mode==='body quota'&&key===V4_STORAGE_KEY)throw Error('fixture quota');
  };
  f.hooks.afterWrite=key=>{
    if(mode==='archive readback'&&key===MIGRATION_V4_KEY)f.hooks.read=k=>{if(k===key)throw Error('fixture archive readback');};
    if(mode==='unverified body'&&key===V4_STORAGE_KEY)f.hooks.read=k=>{if(k===key)throw Error('fixture body readback');};
    if(mode==='intervening writer'&&key===MIGRATION_V4_KEY)f.values.set(STORAGE_KEY,foreign);
  };
  const result=await migrate(f.store);
  if(mode==='unverified body'){
    assert.equal(result.committed,null);
    assert.equal(result.reason,'unverified');
    f.hooks.read=null;
    await f.store.refresh();
    assert.equal(f.store.status,'unverified');
    assert.equal(JSON.parse(f.values.get(MIGRATION_V4_KEY)).entries[0].raw,original);
    assert.equal(parseState(f.values.get(V4_STORAGE_KEY)).version,4);
    assert.equal(f.values.get(STORAGE_KEY),original);
  }else{
    assert.equal(result.committed,false);
    assert.equal(f.values.get(STORAGE_KEY),mode==='intervening writer'?foreign:original);
    assert.ok(!f.writes.includes(V4_STORAGE_KEY));
  }
  assert.equal((await f.store.mutate(()=>{})).ok,false);
});

test('two starters archive only once, and stale approval fails even after a title is changed back',async()=>{
  const f=fixture(),other=f.makeStore();
  const bases=await Promise.all([approveMigration(f.store),approveMigration(other)]);
  const starts=await Promise.all([f.store,other].map((store,index)=>store.migrate({legacyClosed:true},bases[index])));
  assert.equal(starts.filter(result=>result?.migrated).length,1);
  assert.deepEqual(f.writes,[V4_STATE_KEY,MIGRATION_V4_KEY,V4_STORAGE_KEY,V4_STATE_KEY,V4_META_KEY]);
  await other.refresh();
  const input=await source(legacy());
  const preview=f.store.preview(input);
  const snapshot=await f.store.backup();
  assert.equal((await f.store.confirmBackup(snapshot)).current,true);
  await other.mutate(d=>{d.items[0].title='架空の別画面変更';});
  await other.mutate(d=>{d.items[0].title=event.title;});
  assert.equal((await f.store.restore(preview,{replace:true})).reason,'conflict');
  assert.notEqual(f.store.state.saveRevision,snapshot.data.saveRevision);
  assert.equal((await f.store.confirmBackup(snapshot)).current,false);
  assert.equal((await f.store.restore(f.store.preview(input),{replace:true})).reason,'restore-backup');
});

for(const version of [1,2,3,4])test('v'+version+' JSON restores only to the dedicated key after verified approval',async()=>{
  const f=fixture(),oldRaw=f.storage.getItem(STORAGE_KEY);
  const original=version===4?upgradeStateToV4(legacy(3),'fictional-backup'):legacy(version);
  const incoming=await source(original);
  await migrate(f.store);
  const before=f.store.state,preview=f.store.preview(incoming);
  assert.equal(preview.plan.candidate.version,4);
  assert.equal(preview.plan.changes[0].after,'2026-11-12');
  assert.deepEqual(preview.plan.notificationReview,version>=3?{previousMode:'ready',suspended:1}:null);
  assert.equal((await f.store.restore(preview,{replace:true})).reason,'restore-backup');
  assert.equal((await f.store.confirmBackup(await f.store.backup())).current,true);
  assert.equal((await f.store.restore(preview,{replace:false})).reason,'approval');
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  assert.notEqual(f.store.state.saveGeneration,before.saveGeneration);
  assert.deepEqual(f.store.state.history,incoming.data.history);
  assert.deepEqual(f.store.state.items[0],incoming.data.items[0]);
  if(version>=3){
    assert.equal(f.store.state.notificationLink.records[0].pending.status,'suspended');
    assert.equal(f.store.state.notificationLink.records[0].pending.operationId,'op-b');
    assert.deepEqual(f.store.state.notificationLink.legacyRemovals,[removal]);
  }
  assert.equal(f.values.get(REMOVAL_KEY),removalRaw);
  assert.equal(f.storage.getItem(STORAGE_KEY),oldRaw);
  assert.deepEqual(parseState(f.storage.getItem(V4_STORAGE_KEY)),f.store.state);
  if(version>=2)assert.equal((await f.store.mutate(d=>{d.items[0].title='架空の通知付き項目を変更';})).reason,'notification-protected');
  assert.equal((await f.store.mutate(d=>{d.saveGeneration='other';})).ok,false);
});

test('a valid legacy removal stays pending and becomes ineligible across migration, restore and reload',async()=>{
  const original=legacy(3),f=fixture(serializeState(original));
  const [entry]=readRemovals(f.storage).value.entries;
  assert.deepEqual(entry,removal);
  assert.equal(removalEligible(entry,original),true);
  await migrate(f.store);
  assert.equal(removalEligible(entry,f.store.state),false);
  assert.deepEqual(f.store.state.notificationLink.legacyRemovals,[removal]);
  const preview=f.store.preview(await source(legacy()));
  await f.store.confirmBackup(await f.store.backup());
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  const reopened=f.makeStore();
  await reopened.refresh();
  assert.deepEqual(reopened.removalStatus(),{entries:[entry],unavailable:false});
  assert.equal(removalEligible(entry,reopened.state),false);
  assert.throws(()=>removalURL({origin:'http://127.0.0.1',store:reopened,operationId:entry.operationId}));
  assert.equal(f.values.get(REMOVAL_KEY),removalRaw);
});

test('corruption and unsupported state or backup versions never trigger migration',async()=>{
  for(const [raw,status] of [['{broken','corrupt'],['{"version":5,"items":[],"history":[]}', 'unsupported']]){
    const f=fixture(raw,{activated:true});
    await f.store.initialize();
    assert.equal(f.store.status,status);
    assert.equal(f.store.quarantineInfo().available,true);
    assert.equal(f.values.get(V4_STORAGE_KEY),raw);
    assert.deepEqual(f.writes,[]);
    if(status==='unsupported')assert.throws(()=>f.store.preview({data:legacy()}),{reason:'conflict'});
  }
  const versionFive=new File([JSON.stringify({format:'my-schedule-backup',formatVersion:5,
    exportedAt:now().toISOString(),data:{...legacy(),version:5}})],'fictional.json');
  await assert.rejects(readBackupFile(versionFive),{code:'format'});
});

test('future JSON at or above the state limit only permits raw export and cannot replace or be overwritten',async()=>{
  const incoming={data:legacy()};
  const prefix='{"version":5,"future":"',suffix='"}';
  for(const [size,status] of [[LIMITS.storageChars,'unsupported'],[LIMITS.storageChars+1,'unclassified']]){
    const raw=prefix+'架'.repeat(size-prefix.length-suffix.length)+suffix;
    const f=fixture(raw,{activated:true});
    await f.store.initialize();
    assert.equal(f.store.status,status);
    assert.throws(()=>f.store.preview(incoming),{reason:'conflict'});
    assert.equal((await f.store.mutate(()=>{})).ok,false);
    const artifact=f.store.quarantine();
    assert.equal(artifact.kind,status);
    assert.equal(artifact.file.size,size*2);
    assert.equal(new TextDecoder('utf-16le').decode(await artifact.file.arrayBuffer()),raw);
    assert.equal(f.store.verifyQuarantine(artifact).currentMatch,true);
    assert.deepEqual(f.writes,[]);
  }
  const f=fixture('x'.repeat(MAX_FILE_BYTES/2+1),{activated:true});
  await f.store.initialize();
  assert.equal(f.store.status,'unclassified');
  assert.throws(()=>f.store.quarantine(),{code:'size'});
  assert.deepEqual(f.writes,[]);
});

test('a large unclassified value invalidates both previously prepared normal restore and emergency recovery',async()=>{
  const incoming={data:legacy()};
  const raw='{"version":5,"future":"'+('x'.repeat(LIMITS.storageChars))+'"}';
  for(const initial of [serializeState(upgradeStateToV4(legacy(),'fictional-before')), '{broken']){
    const f=fixture(initial,{activated:true});
    await f.store.refresh();
    const preview=f.store.preview(incoming);
    if(!preview.emergency)await f.store.confirmBackup(await f.store.backup());
    f.storage.setItem(V4_STORAGE_KEY,raw);
    const writes=f.writes.length;
    assert.equal((await f.store.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).reason,'conflict');
    assert.equal(f.store.status,'unclassified');
    assert.equal(f.storage.getItem(V4_STORAGE_KEY),raw);
    assert.equal(f.writes.length,writes);
  }
});

test('same-origin legacy normal save and emergency replacement cannot alter the v4 state',async()=>{
  const f=fixture(),before=f.values.get(STORAGE_KEY);
  await migrate(f.store);
  const raw=f.storage.getItem(V4_STORAGE_KEY),base=f.store.token();
  const older=new ScheduleStore({storage:f.storage,locks:f.locks,now});
  await older.refresh();
  assert.equal((await older.mutate(d=>{d.items[0].title='架空の旧版変更';})).ok,true);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),raw);
  f.storage.setItem(STORAGE_KEY,'{fictional-legacy-corruption');
  await older.refresh();
  const preview=older.preview({data:legacy(2)});
  assert.equal((await older.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).ok,true);
  await f.store.refresh();
  assert.equal(f.store.matches(base),true);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),raw);
  assert.equal(JSON.parse(f.values.get(MIGRATION_V4_KEY)).entries[0].raw,before);
});

for(const interrupted of ['before archive','before body','body readback','activation','activation readback']){
  test('restart verifies the journal and resumes an interrupted migration: '+interrupted,async()=>{
    const f=fixture(),original=f.storage.getItem(STORAGE_KEY);
    let markerWrites=0,bodyWritten=false;
    f.hooks.beforeWrite=key=>{
      if(key===V4_STATE_KEY)markerWrites++;
      if(interrupted==='before archive'&&key===MIGRATION_V4_KEY||
        interrupted==='before body'&&key===V4_STORAGE_KEY||
        interrupted==='activation'&&key===V4_STATE_KEY&&markerWrites===2)throw Error('fictional interruption');
    };
    f.hooks.afterWrite=key=>{if(key===V4_STORAGE_KEY)bodyWritten=true;};
    f.hooks.read=key=>{
      if(interrupted==='body readback'&&key===V4_STORAGE_KEY&&bodyWritten||
        interrupted==='activation readback'&&key===V4_STATE_KEY&&markerWrites===2)throw Error('fictional readback');
    };
    assert.equal((await migrate(f.store)).ok,false);
    f.hooks.beforeWrite=f.hooks.afterWrite=f.hooks.read=null;
    const reopened=f.makeStore();
    await reopened.initialize();
    assert.equal(reopened.status,'ready');
    assert.deepEqual(reopened.state.items,legacy().items);
    assert.equal(f.storage.getItem(STORAGE_KEY),original);
    assert.equal(f.storage.getItem(V4_STATE_KEY),active);
    assert.equal(JSON.parse(f.storage.getItem(MIGRATION_V4_KEY)).entries[0].raw,original);
    assert.equal(f.writes.filter(key=>key===V4_STORAGE_KEY).length,1);
  });
}

test('an interrupted activation with a changed legacy source keeps both values and stays blocked',async()=>{
  const f=fixture();
  f.hooks.afterWrite=key=>{if(key===V4_STORAGE_KEY)f.values.set(STORAGE_KEY,serializeState(legacy(2)));};
  assert.equal((await migrate(f.store)).reason,'conflict');
  const newer=f.storage.getItem(V4_STORAGE_KEY),older=f.storage.getItem(STORAGE_KEY),journal=f.storage.getItem(V4_STATE_KEY);
  const reopen=f.makeStore();
  assert.equal((await reopen.initialize()).reason,'conflict');
  assert.equal(reopen.status,'migration-state');
  assert.equal((await reopen.mutate(()=>{})).ok,false);
  assert.equal((await reopen.backup()).data.version,4);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),newer);
  assert.equal(f.storage.getItem(STORAGE_KEY),older);
  assert.equal(f.storage.getItem(V4_STATE_KEY),journal);
});

test('an active missing v4 key never reimports old data and restores only after explicit approval',async()=>{
  const f=fixture();
  await migrate(f.store);
  const old=serializeState(legacy(2));
  f.storage.setItem(STORAGE_KEY,old);
  f.values.delete(V4_STORAGE_KEY);
  const reopen=f.makeStore(),writes=f.writes.length;
  await reopen.initialize();
  assert.equal(reopen.status,'missing');
  assert.equal(reopen.state,null);
  assert.equal(f.writes.length,writes);
  const preview=reopen.preview(await source(legacy(3)));
  assert.equal(preview.initialRecovery,false);
  assert.equal((await reopen.restore(preview,{replace:true})).reason,'approval');
  assert.equal((await reopen.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).ok,true);
  assert.equal(f.storage.getItem(STORAGE_KEY),old);
  assert.equal(parseState(f.storage.getItem(V4_STORAGE_KEY)).version,4);
});

test('active corruption requires verified raw protection and an unreadable v4 key forbids restoration',async()=>{
  const f=fixture('{fictional-v4-corruption',{activated:true}),old=f.storage.getItem(STORAGE_KEY);
  await f.store.initialize();
  const incoming=await source(legacy());
  const preview=f.store.preview(incoming),approval={replace:true,emergency:true};
  assert.equal((await f.store.restore(preview,{...approval,quarantine:'skip'})).reason,'restore-backup');
  assert.equal((await f.store.restore(preview,{...approval,quarantine:'saved'})).reason,'restore-backup');
  const artifact=f.store.quarantine();
  f.hooks.read=key=>{if(key===V4_STORAGE_KEY)throw Error('fictional permission failure');};
  assert.equal((await f.store.restore(preview,{...approval,quarantine:'saved',artifact})).reason,'blocked');
  const reopen=f.makeStore();
  await reopen.initialize();
  assert.equal(reopen.status,'unavailable');
  assert.equal(reopen.state,null);
  assert.throws(()=>reopen.preview(incoming),{reason:'conflict'});
  assert.deepEqual(f.writes,[]);
  f.hooks.read=null;
  await f.store.refresh();
  const rechecked=f.store.preview(incoming);
  assert.equal((await f.store.restore(rechecked,{...approval,quarantine:'saved',artifact:f.store.quarantine()})).ok,true);
  assert.equal(f.storage.getItem(STORAGE_KEY),old);
});

test('v4 data without the activation record is exportable but cannot be replaced or adopted',async()=>{
  const f=fixture();
  await migrate(f.store);
  const raw=f.storage.getItem(V4_STORAGE_KEY),original=f.storage.getItem(STORAGE_KEY);
  f.values.delete(V4_STATE_KEY);
  const reopened=f.makeStore(),writes=f.writes.length;
  await reopened.initialize();
  assert.equal(reopened.status,'migration-state');
  assert.throws(()=>reopened.preview({data:legacy()}),{reason:'conflict'});
  assert.equal((await reopened.backup()).data.version,4);
  assert.equal(f.writes.length,writes);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),raw);
  assert.equal(f.storage.getItem(STORAGE_KEY),original);
});

test('ordinary edits and the existing JSON v1 bulk import work on a migrated state',async()=>{
  const f=fixture();
  await migrate(f.store);
  const previous=f.store.state;
  assert.equal((await f.store.mutate(d=>{d.items[0].title='架空の予定を変更';d.items[1].title='架空のタスクを変更';})).ok,true);
  const importer=createBatchImporter(f.store,{today:()=>day});
  const rows=parseBatchImport(JSON.stringify({format:'my-schedule-import',formatVersion:1,
    items:[{title:'架空の取り込み',type:'task',repeat:'none',due:null}]}));
  const result=await importer.save(importer.prepare(rows));
  assert.equal(result.ok,true);
  assert.deepEqual(f.store.state.history,previous.history);
  assert.equal(f.store.state.items.length,previous.items.length+1);
  assert.equal(f.store.state.saveGeneration,previous.saveGeneration);
  assert.notEqual(f.store.state.saveRevision,previous.saveRevision);
});

test('confirming a legacy file after another tab migrates cannot postpone the v4 reminder',async()=>{
  const f=fixture(),other=f.makeStore();
  await other.refresh();
  const snapshot=await other.backup();
  assert.equal((await migrate(f.store)).ok,true);
  const meta=f.storage.getItem(V4_META_KEY);
  assert.equal((await other.confirmBackup(snapshot)).current,false);
  assert.equal(f.storage.getItem(V4_META_KEY),meta);
  assert.equal((await other.reminder()).kind,'first');
  assert.equal(snapshot.sourceKey,STORAGE_KEY);
  assert.equal(snapshot.saveGeneration,null);
  assert.equal(snapshot.purpose,'migration-source');
});

test('confirming a v4 snapshot from before another tab restores does not replace the current receipt',async()=>{
  const f=fixture(),other=f.makeStore();
  await migrate(f.store);
  await other.refresh();
  const old=await other.backup();
  const preview=f.store.preview(await source(legacy(2)));
  await f.store.confirmBackup(await f.store.backup());
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  const latest=await f.store.backup();
  assert.equal((await f.store.confirmBackup(latest)).current,true);
  const receipt=f.storage.getItem(V4_META_KEY);
  assert.notEqual(old.saveGeneration,latest.saveGeneration);
  assert.equal((await other.confirmBackup(old)).current,false);
  assert.equal(f.storage.getItem(V4_META_KEY),receipt);
});

test('an unactivated interrupted attempt can be explicitly ended and restarted with a newly saved source',async()=>{
  const f=fixture(),older=f.storage.getItem(STORAGE_KEY);
  f.hooks.afterWrite=key=>{if(key===V4_STORAGE_KEY)f.values.set(STORAGE_KEY,serializeState(legacy(2)));};
  assert.equal((await migrate(f.store)).reason,'conflict');
  f.hooks.afterWrite=null;
  const candidate=f.storage.getItem(V4_STORAGE_KEY),journal=f.storage.getItem(V4_STATE_KEY);
  const reopen=f.makeStore();
  await reopen.initialize();
  assert.equal((await reopen.endMigration({confirmed:false})).ok,false);
  assert.equal((await reopen.endMigration({confirmed:true})).ok,true);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),candidate);
  assert.ok([...f.values.values()].some(raw=>typeof raw==='string'&&raw.includes(JSON.stringify(journal))));
  assert.equal((await reopen.migrate({legacyClosed:true})).reason,'migration-approval');
  assert.equal((await migrate(reopen)).ok,true);
  assert.equal(reopen.state.items[0].notification.enabled,true);
  assert.ok(JSON.parse(f.storage.getItem(MIGRATION_V4_KEY)).entries.some(entry=>entry.raw===older));
  f.values.delete(V4_STORAGE_KEY);
  await reopen.refresh();
  assert.equal((await reopen.endMigration({confirmed:true})).ok,false);
  assert.equal((await reopen.migrate({legacyClosed:true})).ok,false);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
});

test('first recovery from a corrupt legacy source requires protecting that exact raw value',async()=>{
  const raw='{fictional-legacy-corruption',f=fixture(raw);
  await f.store.initialize();
  const preview=f.store.preview(await source(legacy(3)));
  assert.equal(preview.initialRecovery,true);
  assert.equal((await f.store.restore(preview,{replace:true,emergency:true,quarantine:'skip'})).ok,false);
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
  const artifact=f.store.quarantine();
  assert.equal((await f.store.restore(preview,{replace:true,emergency:true,quarantine:'saved',artifact})).ok,true);
  assert.equal(f.storage.getItem(STORAGE_KEY),raw);
  assert.equal(parseState(f.storage.getItem(V4_STORAGE_KEY)).version,4);
  assert.equal(f.storage.getItem(V4_STATE_KEY),active);
});

test('initial recovery refuses stale raw approval and evidence of earlier v4 use',async()=>{
  const raw='{fictional-legacy-corruption',f=fixture(raw);
  await f.store.initialize();
  const incoming=await source(legacy());
  const preview=f.store.preview(incoming),artifact=f.store.quarantine();
  const approval={replace:true,emergency:true,quarantine:'saved',artifact};
  f.values.set(STORAGE_KEY,raw+'-changed');
  assert.equal((await f.store.restore(preview,approval)).reason,'conflict');
  assert.equal(f.storage.getItem(V4_STORAGE_KEY),null);
  f.values.set(V4_META_KEY,'{"version":1,"engaged":true,"confirmed":null}');
  const reopened=f.makeStore();
  await reopened.initialize();
  assert.equal(reopened.canInitialRecover,false);
  assert.throws(()=>reopened.preview(incoming),{reason:'conflict'});
  assert.deepEqual(f.writes,[]);
});

test('initial recovery restarts after readback failure only when the previously approved body is present',async()=>{
  const raw='{fictional-legacy-corruption',f=fixture(raw);
  await f.store.initialize();
  const preview=f.store.preview(await source(legacy(3))),artifact=f.store.quarantine();
  f.hooks.afterWrite=key=>{
    if(key===V4_STORAGE_KEY)f.hooks.read=readKey=>{if(readKey===key)throw Error('fictional readback failure');};
  };
  const result=await f.store.restore(preview,{replace:true,emergency:true,quarantine:'saved',artifact});
  assert.equal(result.reason,'unverified');
  f.hooks.read=f.hooks.afterWrite=null;
  const reopened=f.makeStore();
  assert.ok((await reopened.initialize()).ok);
  assert.equal(reopened.state.version,4);
  assert.equal(f.storage.getItem(STORAGE_KEY),raw);
  assert.equal(f.writes.filter(key=>key===V4_STORAGE_KEY).length,1);
});

test('ambiguous legacy completion is visible and blocked across save, backup and reload',async()=>{
  const data=upgradeStateToV4(legacy(),'fictional-conflict');
  data.items[1].due=data.history[0].due;
  data.taskSeries.push({seriesId:task.id,itemId:task.id,currentSlot:0,
    rules:[{fromSlot:0,base:data.history[0].due,repeat:'daily',anchorDay:8,anchorMonth:11,generation:'fictional-rule'}],exceptions:[]});
  const f=fixture(serializeState(data),{activated:true});
  await f.store.refresh();
  assert.equal(model.taskRecurrences(f.store.state,day).get(task.id)?.legacyConflict,true);
  assert.ok(model.legacyOccurrenceConflicts(f.store.state).get(task.id).has(data.history[0].due));
  assert.equal((await f.store.mutate(d=>model.complete(d,task.id))).ok,false);
  assert.equal((await f.store.mutate(d=>model.removeItem(d,task.id))).ok,false);
  assert.equal((await f.store.mutate(d=>model.restore(d,history.id))).ok,false);
  assert.equal((await f.store.mutate(d=>{d.items[0].title='架空の無関係な変更';})).ok,true);
  const exported=(await readBackupFile((await f.store.backup()).file)).data;
  const reopened=f.makeStore();
  await reopened.refresh();
  assert.deepEqual(reopened.state.history,data.history);
  assert.deepEqual(exported.items[1],data.items[1]);
  assert.equal(model.taskRecurrences(reopened.state,day).get(task.id)?.blocked,true);
  assert.ok(model.legacyOccurrenceConflicts(exported).get(task.id).has(data.history[0].due));
});

test('current storage guide documents dedicated keys, interrupted migration and rollback',async()=>{
  const readme=await readFile(new URL('../README.md',import.meta.url),'utf8');
  const section=readme.match(/## 保存・分離\r?\n([\s\S]*?)(?=\r?\n## |$)/)?.[1]??'';
  for(const term of ['my-schedule.prototype.v1','my-schedule.prototype.v4','my-schedule.v4-activation.v1','中断','切り戻し','緊急復旧','同時'])assert.ok(section.includes(term),term);
});
