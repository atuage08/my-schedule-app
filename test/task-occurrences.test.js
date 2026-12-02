import assert from 'node:assert/strict';
import test from 'node:test';
import {createBackup,readBackupFile} from '../src/backup.js';
import {nextDate,parseState,serializeState,validateItem,virtualTaskOccurrences,taskOccurrenceHorizon,taskOperationContext,V4_STORAGE_KEY} from '../src/model.js';
import {ScheduleStore,V4_STATE_KEY} from '../src/storage.js';

function tracked(repeat='daily',due='2026-01-01'){
  const task={id:'fictional-series',type:'task',title:'架空の繰り返しタスク',due,repeat,pinned:false,excluded:[]};
  const rule={fromSlot:0,base:due,repeat,anchorDay:Number(due.slice(8)),anchorMonth:Number(due.slice(5,7)),generation:'fictional-rule'};
  const series={seriesId:task.id,itemId:task.id,currentSlot:0,rules:[rule],exceptions:[]};
  return {version:4,saveGeneration:'fictional-save',saveRevision:'fictional-revision',items:[task],history:[],taskSeries:[series]};
}

test('task month-end follows calendar endings without changing the monthly anchor',()=>{
  assert.equal(nextDate('2024-01-31','month-end'),'2024-02-29');
  assert.equal(nextDate('2024-02-29','month-end'),'2024-03-31');
  assert.equal(nextDate('2025-01-31','month-end'),'2025-02-28');
  assert.equal(nextDate('2025-04-30','month-end'),'2025-05-31');
  assert.equal(nextDate('2024-02-29','monthly',31),'2024-03-31');
  assert.equal(nextDate('2024-02-29','monthly',29),'2024-03-29');
  assert.equal(nextDate('2100-12-31','month-end'),null);
  assert.equal(taskOccurrenceHorizon('2026-11-30'),'2027-02-28');
  assert.equal(taskOccurrenceHorizon('2023-11-30'),'2024-02-29');
  assert.throws(()=>nextDate('2024-02-28','month-end'),/月末日/);
  assert.throws(()=>validateItem({...tracked().items[0],repeat:'month-end',due:null}),/月末日/);
  assert.throws(()=>validateItem({...tracked().items[0],repeat:'month-end',due:'2026-01-30'}),/月末日/);
  assert.throws(()=>validateItem({id:'fictional-event',type:'event',title:'架空の予定',start:'2026-01-31T09:00',end:'2026-01-31T10:00',excluded:[],allDay:false,repeat:'month-end'}),/繰り返し/);
  assert.doesNotThrow(()=>validateItem({...tracked().items[0],repeat:'none',due:null}));
});

test('v4 month-end rules and backups round trip while the older schema stays unchanged',async()=>{
  const data=tracked('month-end','2024-01-31');
  assert.deepEqual((await readBackupFile((await createBackup(data)).file)).data,data);
  for(const version of [1,2,3]){
    assert.throws(()=>parseState(JSON.stringify({version,items:data.items,history:[],
      ...(version===3?{notificationLink:{version:1,mode:'review',records:[],legacyRemovals:[]}}:{})})),/v4/);
  }
  const dates=[...virtualTaskOccurrences(data,'2024-01-01','2024-04-30')].map(({slotNo,due})=>[slotNo,due]);
  assert.deepEqual(dates,[[1,'2024-02-29'],[2,'2024-03-31'],[3,'2024-04-30']]);
});

test('virtual ranges calculate distant slots without persisting or recreating occupied slots',()=>{
  const data=tracked(),series=data.taskSeries[0],task=data.items[0];
  series.exceptions.push({slotNo:1,kind:'deleted',originalDue:'2026-01-02',taskId:null});
  data.history.push({id:'fictional-history',title:task.title,due:'2026-01-03',completedAt:'2026-01-03T00:00:00Z',
    sourceId:task.id,seriesId:task.id,task:{...task,due:'2026-01-03'},
    occurrence:{seriesId:task.id,slotNo:2},restoredAt:'2026-01-04T00:00:00Z',restoredItemId:'fictional-restored'});
  const saved=serializeState(data);
  assert.deepEqual([...virtualTaskOccurrences(data,'2026-01-01','2026-01-04')].map(({slotNo})=>slotNo),[3]);
  assert.deepEqual([...virtualTaskOccurrences(data,'2099-12-29','2100-01-01')].map(({due})=>due),
    ['2099-12-29','2099-12-30','2099-12-31','2100-01-01']);
  assert.equal(serializeState(data),saved);
});

test('virtual ranges use active rule boundaries and retain an ambiguous old history without guessing a slot',()=>{
  const data=tracked('weekly','2026-11-02'),series=data.taskSeries[0],task=data.items[0];
  series.rules.push({fromSlot:2,base:'2026-11-18',repeat:'weekly',anchorDay:18,anchorMonth:11,generation:'fictional-wednesday'});
  series.retiredRules=[{fromSlot:2,base:'2026-11-16',repeat:'weekly',anchorDay:16,anchorMonth:11,generation:'fictional-monday'}];
  data.history.push({id:'fictional-old-history',title:task.title,due:'2026-11-25',completedAt:'2026-11-25T00:00:00Z',
    sourceId:task.id,seriesId:task.id,task:{...task,due:'2026-11-25'}});
  const saved=serializeState(data);
  assert.deepEqual([...virtualTaskOccurrences(data,'2026-11-02','2026-11-30')].map(({slotNo,due,blocked})=>[slotNo,due,blocked]),
    [[1,'2026-11-09',false],[2,'2026-11-18',false],[3,'2026-11-25',true]]);
  assert.equal(serializeState(data),saved);
});

async function savedStore(data,initialNow=new Date(2026,0,1,12)){
  const values=new Map([[V4_STORAGE_KEY,serializeState(data)],[V4_STATE_KEY,'{"version":1,"phase":"active"}']]);
  let now=initialNow,tail=Promise.resolve(),bodyWrites=0,rejectWrites=false;
  const storage={getItem:key=>values.get(key)??null,setItem(key,value){
    if(key===V4_STORAGE_KEY&&rejectWrites)throw Error('Fictional write failure');
    values.set(key,value);
    if(key===V4_STORAGE_KEY)bodyWrites++;
  }};
  const locks={request(_name,_settings,operation){const result=tail.then(operation);tail=result.catch(()=>{});return result;}};
  const reload=async()=>{const store=new ScheduleStore({storage,locks,now:()=>now,upgradeV4:true});await store.refresh();return store;};
  return {values,reload,store:await reload(),writes:()=>bodyWrites,setNow:value=>{now=value;},rejectWrites:()=>{rejectWrites=true;},
    run:(store,command,base=store.token(),context=taskOperationContext(now))=>store.taskOccurrenceOperation(command,base,context)};
}
const ref=(slotNo,due)=>({seriesId:'fictional-series',slotNo,due});

function atSlotLimit(){
  const data=tracked('daily','2100-12-29'),[task]=data.items,[series]=data.taskSeries;
  task.excluded.push('2100-12-31');
  series.currentSlot=36889;
  Object.assign(series.rules[0],{fromSlot:36887,base:'2100-12-27',anchorDay:27});
  series.exceptions.push({slotNo:36887,kind:'deleted',originalDue:'2100-12-27',taskId:null});
  data.history.push({id:'fictional-limit-history',title:task.title,due:'2100-12-28',completedAt:'2100-12-28T12:00:00Z',
    task:{...task,due:'2100-12-28'},sourceId:task.id,seriesId:series.seriesId,
    occurrence:{seriesId:series.seriesId,slotNo:36888},ruleGeneration:series.rules[0].generation});
  return data;
}
function withNormalSeries(data){
  const {items:[task],taskSeries:[series]}=tracked('daily','2100-12-30');
  task.id=series.itemId=series.seriesId='fictional-normal';
  data.items.push(task);
  data.taskSeries.push(series);
  return data;
}
const completeAtLimit={kind:'complete',itemId:'fictional-series',...ref(36889,'2100-12-29')};

test('an unsavable elapsed successor does not block rollover for another series',async()=>{
  const data=withNormalSeries(atSlotLimit()),f=await savedStore(data,new Date(2100,11,31,12));
  const result=await f.store.rollover();
  assert.equal(result.verified,true,result.message);
  assert.equal(f.writes(),1);
  const reopened=await f.reload();
  assert.equal(reopened.raw,f.store.raw);
  assert.equal(reopened.state.items[1].due,'2100-12-31');
  assert.equal(reopened.state.taskSeries[1].currentSlot,1);
  assert.deepEqual(reopened.state.items[0],data.items[0]);
  assert.deepEqual(reopened.state.taskSeries[0],data.taskSeries[0]);
  assert.deepEqual(reopened.state.history,data.history);
  const backup=await reopened.backup();
  assert.deepEqual((await readBackupFile(backup.file)).data,reopened.state);
  const incoming=await readBackupFile((await createBackup(data)).file);
  const preview=reopened.preview(incoming);
  assert.deepEqual(preview.plan.candidate.items,reopened.state.items);
  assert.deepEqual(preview.plan.candidate.taskSeries,reopened.state.taskSeries);
  assert.equal((await reopened.confirmBackup(backup)).current,true);
  assert.equal((await reopened.restore(preview,{replace:true})).ok,true);
  assert.equal((await f.reload()).raw,preview.plan.raw);
});

test('an unsavable successor never turns the current occurrence into a valid final slot',async()=>{
  for(const day of [30,31]){
    const f=await savedStore(atSlotLimit(),new Date(2100,11,day,12));
    const before=f.store.raw;
    const rollover=await f.store.rollover();
    assert.equal(rollover.ok,true,rollover.message);
    assert.equal(rollover.committed,false);
    const result=await f.run(f.store,completeAtLimit);
    assert.equal(result.ok,false);
    assert.match(result.message,/発生番号.*上限/);
    assert.equal(f.writes(),0);
    assert.equal(f.values.get(V4_STORAGE_KEY),before);
  }
});

test('mixed-series rollover preserves the saved snapshot on conflicts and write failure',async()=>{
  const now=new Date(2100,11,31,12);
  const f=await savedStore(withNormalSeries(atSlotLimit()),now),oldBase=f.store.token(),tab=await f.reload();
  assert.equal((await f.run(tab,{kind:'edit-series',seriesId:'fictional-normal',slotNo:0,due:'2100-12-30',
    title:'架空の別タブ更新',newDue:'2100-12-30',repeat:'daily'})).ok,true);
  const latest=tab.raw;
  assert.equal((await f.run(f.store,{kind:'rollover'},oldBase)).reason,'conflict');
  assert.equal(f.values.get(V4_STORAGE_KEY),latest);
  f.rejectWrites();
  const result=await tab.rollover();
  assert.equal(result.reason,'save');
  assert.equal(result.committed,false);
  assert.equal(f.values.get(V4_STORAGE_KEY),latest);
  assert.equal((await f.reload()).raw,latest);
  assert.equal(f.writes(),1);
});

test('an expired weekly occurrence with a later eligible slot cannot be completed',async()=>{
  const f=await savedStore(tracked('weekly','2026-12-07'),new Date(2026,11,16,12));
  const before=f.store.raw;
  assert.equal((await f.run(f.store,{kind:'complete',itemId:'fictional-series',...ref(0,'2026-12-07')})).reason,'date');
  assert.equal(f.values.get(V4_STORAGE_KEY),before);
  assert.equal((await f.store.rollover()).ok,true);
  assert.equal(f.store.state.items[0].due,'2026-12-21');
  assert.equal(f.store.state.history.length,0);
});

test('the verified final yearly slot can be completed after its deadline and undone independently',async()=>{
  const now=new Date(2100,0,2,12),f=await savedStore(tracked('yearly','2100-01-01'),now);
  const command={kind:'complete',itemId:'fictional-series',...ref(0,'2100-01-01')};
  assert.equal((await f.store.rollover()).committed,false);
  assert.equal((await f.run(f.store,command)).ok,true);
  const reopened=await f.reload(),series=reopened.state.taskSeries[0];
  assert.equal(reopened.state.items.length,0);
  assert.equal(series.currentSlot,null);
  assert.equal(series.exhaustedTask.due,command.due);
  assert.equal(reopened.state.history.length,1);
  const [entry]=reopened.state.history;
  assert.deepEqual([entry.seriesId,entry.occurrence,entry.due,entry.ruleGeneration,entry.completedAt],
    [command.seriesId,{seriesId:command.seriesId,slotNo:0},command.due,'fictional-rule',now.toISOString()]);
  assert.equal([...virtualTaskOccurrences(reopened.state,'2100-01-01','2100-12-31')].length,0);
  assert.equal((await f.run(reopened,command)).ok,false);
  assert.deepEqual((await readBackupFile((await reopened.backup()).file)).data.history,[entry]);
  const undo={kind:'undo-completion',historyId:entry.id};
  assert.equal((await f.run(reopened,undo)).ok,true);
  const [restored]=reopened.state.items;
  assert.equal(restored.due,command.due);
  assert.equal(restored.repeat,'none');
  assert.equal(restored.id,reopened.state.history[0].restoredItemId);
  assert.equal(reopened.state.taskSeries[0].currentSlot,null);
  assert.equal((await f.run(reopened,undo)).ok,false);
});

test('the final slot still rejects stale clock, storage revision and occurrence references',async()=>{
  const first=new Date(2100,0,1,12),now=new Date(2100,0,2,12),f=await savedStore(tracked('yearly','2100-01-01'),first);
  const command={kind:'complete',itemId:'fictional-series',...ref(0,'2100-01-01')};
  const oldClock=taskOperationContext(first),oldBase=f.store.token();
  f.setNow(now);
  assert.equal((await f.run(f.store,command,oldBase,oldClock)).reason,'date');
  const currentClock=taskOperationContext(now);
  assert.equal((await f.run(f.store,command,oldBase,{...currentClock,zone:'Pacific/Apia'})).reason,'date');
  const tab=await f.reload();
  assert.equal((await f.run(tab,{kind:'edit-series',...ref(0,command.due),newDue:command.due,repeat:'yearly',
    title:'架空の別タブ更新'})).ok,true);
  assert.equal((await f.run(f.store,command,oldBase,currentClock)).reason,'conflict');
  assert.equal((await f.run(f.store,{...command,seriesId:'wrong-series'})).ok,false);
  assert.equal((await f.run(f.store,{...command,slotNo:1})).ok,false);
  assert.equal(f.store.state.history.length,0);
  assert.equal((await f.run(f.store,command)).ok,true);
});

test('a later supported slot remains the final slot even if its deadline has also passed',async()=>{
  const f=await savedStore(tracked('yearly','2099-01-01'),new Date(2100,0,2,12));
  const command={kind:'complete',itemId:'fictional-series',...ref(0,'2099-01-01')};
  assert.equal((await f.run(f.store,command)).reason,'date');
  assert.equal((await f.store.rollover()).ok,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,1);
  assert.equal(f.store.state.items[0].due,'2100-01-01');
  assert.equal((await f.run(f.store,{...command,...ref(1,'2100-01-01')})).ok,true);
  assert.deepEqual(f.store.state.history.map(entry=>entry.occurrence.slotNo),[1]);
});

test('ambiguous legacy history is a blocked rollover even when no later slot can be used',async()=>{
  for(const [current,legacyDue] of [['2100-01-01','2100-01-01'],['2099-01-01','2100-01-01']]){
    const data=tracked('yearly',current),task=data.items[0];
    data.history.push({id:'fictional-old',title:task.title,due:legacyDue,completedAt:'2100-01-01T12:00:00Z',
      sourceId:task.id,seriesId:task.id,task:{...task,due:legacyDue}});
    const f=await savedStore(data,new Date(2100,0,2,12)),before=f.values.get(V4_STORAGE_KEY);
    assert.equal((await f.store.rollover()).committed,false);
    const result=await f.run(f.store,{kind:'complete',itemId:task.id,...ref(0,current)});
    assert.equal(result.ok,false);
    assert.match(result.message,/旧完了履歴または規則/);
    assert.equal(f.values.get(V4_STORAGE_KEY),before);
  }
});

test('an unresolved rule mapping cannot make an expired series look final',async()=>{
  const data=tracked('yearly','2099-01-01'),series=data.taskSeries[0];
  series.retiredRules=[{fromSlot:1,base:'2100-01-01',repeat:'biweekly',anchorDay:1,anchorMonth:1,generation:'fictional-retired'}];
  series.exceptions=[{slotNo:1,kind:'deleted',originalDue:'2100-01-01',taskId:null,originalRuleGeneration:'fictional-retired'}];
  const f=await savedStore(data,new Date(2100,0,2,12)),before=f.values.get(V4_STORAGE_KEY);
  assert.equal((await f.store.rollover()).committed,false);
  const result=await f.run(f.store,{kind:'complete',itemId:'fictional-series',...ref(0,'2099-01-01')});
  assert.equal(result.ok,false);
  assert.match(result.message,/旧完了履歴または規則/);
  assert.equal(f.values.get(V4_STORAGE_KEY),before);
});

test('a recurring completion cannot record an expired slot before rollover even with the current clock',async()=>{
  const data=tracked('daily','2026-12-11');
  const f=await savedStore(data,new Date(2026,11,10,12));
  const command={kind:'complete',itemId:'fictional-series',...ref(0,'2026-12-11')};
  const raw=f.values.get(V4_STORAGE_KEY);
  f.setNow(new Date(2026,11,12,12));
  assert.equal((await f.run(f.store,command)).ok,false);
  assert.equal(f.values.get(V4_STORAGE_KEY),raw);
  assert.equal((await f.run(f.store,{kind:'rollover'})).ok,true);
  assert.deepEqual(f.store.state.history,[]);
  assert.equal(f.store.state.taskSeries[0].currentSlot,1);
  assert.equal((await f.run(f.store,{...command,...ref(1,'2026-12-12')})).ok,true);
  assert.equal(f.store.state.history[0].due,'2026-12-12');
});

test('a change of day after preparing the locked occurrence write leaves saved bytes untouched',async()=>{
  const first=new Date(2026,11,10,23,59),next=new Date(2026,11,11,0,1);
  const f=await savedStore(tracked('daily','2026-12-11'),first);
  const raw=f.values.get(V4_STORAGE_KEY);
  let reads=0;
  f.store.now=()=>reads++===0?first:next;
  const result=await f.run(f.store,{kind:'omit',...ref(1,'2026-12-12')},f.store.token(),taskOperationContext(first));
  assert.equal(result.reason,'date');
  assert.equal(f.writes(),0);
  assert.equal(f.values.get(V4_STORAGE_KEY),raw);
});

test('v4 optional deadline times round trip and cannot be attributed to legacy or undated records',async()=>{
  const data=tracked();
  const task=data.items[0];
  for(const value of ['00:00','23:59']){
    task.dueTime=value;
    assert.equal(parseState(serializeState(data)).items[0].dueTime,value);
    assert.equal((await readBackupFile((await createBackup(data)).file)).data.items[0].dueTime,value);
  }
  for(const value of [null,undefined,'0:00','24:00','23:60','10:10:00',1000])
    assert.throws(()=>validateItem({...task,dueTime:value}),/期限時刻/);
  assert.throws(()=>validateItem({...task,repeat:'none',due:null}),/期限時刻/);
  assert.throws(()=>parseState(JSON.stringify({version:1,items:[task],history:[]})),/期限時刻/);
  assert.equal(parseState(serializeState(tracked())).items[0].dueTime,undefined);
});

test('a timed series stays current on the due day and retains its time in mutations, history, and restore',async()=>{
  const data=tracked(),task=data.items[0];
  task.dueTime='00:00';
  const now=new Date(2026,0,1,23,59),f=await savedStore(data,now);
  assert.equal((await f.run(f.store,{kind:'rollover'})).ok,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,0);
  const tab=await f.reload(),stale=tab.token();
  const edit={kind:'edit-series',...ref(0,'2026-01-01'),newDue:'2026-01-01',title:task.title,repeat:'daily',dueTime:'23:59'};
  assert.equal((await f.run(f.store,edit)).ok,true);
  assert.deepEqual(f.store.state.taskSeries[0].rules,data.taskSeries[0].rules);
  assert.equal((await f.run(tab,{...edit,dueTime:'08:00'},stale)).ok,false);
  f.setNow(new Date(2026,0,2,0));
  assert.equal((await f.run(f.store,{kind:'rollover'})).ok,true);
  assert.equal(f.store.state.items[0].due,'2026-01-02');
  assert.equal(f.store.state.items[0].dueTime,'23:59');
  assert.equal((await f.run(f.store,{kind:'complete',itemId:task.id,slotNo:1,due:'2026-01-02'})).ok,true);
  const backup=await f.store.backup(),preview=f.store.preview(await readBackupFile(backup.file));
  await f.store.confirmBackup(backup);
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  const reopened=await f.reload(),record=reopened.state.history[0];
  assert.equal(record.task.dueTime,'23:59');
  assert.equal((await f.run(reopened,{kind:'undo-completion',historyId:record.id})).ok,true);
  assert.equal(reopened.state.items.find(item=>item.id===reopened.state.history[0].restoredItemId)?.dueTime,'23:59');
  assert.equal(reopened.state.items.find(item=>item.id===task.id).due,'2026-01-03');
});
function withLaterLegacyHistory(){
  const data=tracked('weekly','2026-11-02'),task=data.items[0];
  data.history.push({id:'fictional-legacy',title:task.title,due:'2026-11-09',completedAt:'2026-11-01T00:00:00Z',
    sourceId:task.id,seriesId:task.id,task:{...task,due:'2026-11-09'}});
  return data;
}

test('review 1: cancelling old history into an independent task keeps the series conflict active',async()=>{
  const data=withLaterLegacyHistory(),now=new Date(2026,10,2,12),f=await savedStore(data,now);
  assert.equal((await f.run(f.store,{kind:'undo-completion',historyId:'fictional-legacy'})).ok,true);
  const reopened=await f.reload(),history=reopened.state.history[0],independent=reopened.state.items.find(item=>item.id===history.restoredItemId);
  assert.equal(independent?.due,'2026-11-09');
  assert.equal(independent.repeat,'none');
  assert.equal(history.occurrence,undefined);
  const protectedRaw=f.values.get(V4_STORAGE_KEY);
  assert.equal((await f.run(reopened,{kind:'complete',itemId:'fictional-series',slotNo:0,due:'2026-11-02'})).ok,false);
  assert.equal(f.values.get(V4_STORAGE_KEY),protectedRaw);
  assert.equal([...virtualTaskOccurrences(reopened.state,'2026-11-09','2026-11-09')][0].blocked,true);
  assert.deepEqual((await readBackupFile((await reopened.backup()).file)).data.history,[history]);
  assert.equal((await f.run(reopened,{kind:'complete',itemId:independent.id,due:independent.due})).ok,true);
});

test('review 2: weekday and cadence changes cannot leave unresolved later legacy history behind',async()=>{
  const data=withLaterLegacyHistory(),f=await savedStore(data,new Date(2026,10,2,12));
  const raw=f.values.get(V4_STORAGE_KEY);
  const command={kind:'edit-series',...ref(0,'2026-11-02'),newDue:'2026-11-04',title:data.items[0].title};
  assert.equal((await f.run(f.store,{...command,repeat:'weekly'})).ok,false);
  assert.equal((await f.run(f.store,{...command,repeat:'biweekly'})).ok,false);
  assert.equal(f.values.get(V4_STORAGE_KEY),raw);
  const earlier=structuredClone(data);
  earlier.history[0].due=earlier.history[0].task.due='2026-10-26';
  const unaffected=await savedStore(earlier,new Date(2026,10,2,12));
  assert.equal((await unaffected.run(unaffected.store,{...command,repeat:'weekly'})).ok,true);
  assert.deepEqual(unaffected.store.state.history,earlier.history);
});

test('review 3: restore previews the exact tracked rollover and invalidates changed dates and stale tabs',async()=>{
  const data=tracked(),f=await savedStore(data,new Date(2026,0,4,12));
  const incoming=await readBackupFile((await createBackup(data)).file);
  const preview=f.store.preview(incoming);
  assert.equal(preview.plan.candidate.items[0].due,'2026-01-04');
  assert.equal(preview.plan.candidate.taskSeries[0].currentSlot,3);
  assert.deepEqual(preview.plan.changes.map(({before,after,beforeSlot,afterSlot})=>[before,after,beforeSlot,afterSlot]),
    [['2026-01-01','2026-01-04',0,3]]);
  assert.equal((await f.store.confirmBackup(await f.store.backup())).current,true);
  f.setNow(new Date(2026,0,5,12));
  const revised=await f.store.restore(preview,{replace:true});
  assert.equal(revised.reason,'date');
  assert.equal(f.writes(),0);
  assert.equal((await f.store.restore(preview,{replace:true})).reason,'conflict');
  assert.equal((await f.store.restore(revised.preview,{replace:true})).ok,true);
  const reopened=await f.reload();
  assert.equal(reopened.raw,revised.preview.plan.raw);
  assert.equal((await reopened.rollover()).committed,false);
  const stale=f.store.preview(incoming);
  assert.equal((await f.store.confirmBackup(await f.store.backup())).current,true);
  assert.equal((await reopened.mutate(draft=>draft.items.push({id:'fictional-independent-other',type:'task',title:'架空の別タブ更新',due:null,repeat:'none',pinned:false,excluded:[]}))).ok,true);
  assert.equal((await f.store.restore(stale,{replace:true})).reason,'conflict');
});

test('review 3: a timezone change requires fresh approval even when the local date is unchanged',async()=>{
  const original=process.env.TZ;
  try{
    process.env.TZ='UTC';
    const data=tracked(),f=await savedStore(data,new Date('2026-01-05T12:00:00Z'));
    const incoming=await readBackupFile((await createBackup(data)).file),preview=f.store.preview(incoming);
    assert.equal((await f.store.confirmBackup(await f.store.backup())).current,true);
    process.env.TZ='Asia/Tokyo';
    const revised=await f.store.restore(preview,{replace:true});
    assert.equal(revised.reason,'date');
    assert.equal(revised.preview.context.day,preview.context.day);
    assert.notEqual(revised.preview.context.zone,preview.context.zone);
    assert.equal(f.writes(),0);
    assert.equal((await f.store.restore(revised.preview,{replace:true})).ok,true);
  }finally{
    if(original===undefined)delete process.env.TZ;else process.env.TZ=original;
  }
});

test('review 4: duplicate deletion identifies same-name tasks and rejects a stale selection',async()=>{
  const data=tracked(),title='架空の同名タスク';
  for(const id of ['fictional-plain','fictional-detached'])
    data.items.push({id,type:'task',title,due:'2026-01-04',repeat:'none',pinned:false,excluded:[]});
  data.taskSeries[0].exceptions.push({slotNo:2,kind:'detached',originalDue:'2026-01-03',taskId:'fictional-detached'});
  const f=await savedStore(data),base=f.store.token();
  const command={kind:'detach',...ref(1,'2026-01-02'),newDue:'2026-01-04',title};
  const result=await f.run(f.store,command,base);
  assert.equal(result.reason,'task-duplicate');
  assert.deepEqual(result.duplicates.map(({kind,title:label,due,itemId,origin})=>[kind,label,due,itemId,origin?.due]),
    [['task',title,'2026-01-04','fictional-plain',undefined],['detached',title,'2026-01-04','fictional-detached','2026-01-03']]);
  const other=await f.reload();
  assert.equal((await other.mutate(draft=>{draft.items[1].title='架空の更新';})).ok,true);
  assert.equal((await f.run(f.store,{...command,duplicateDecision:{remove:result.duplicates[1]}},base)).reason,'conflict');
  const reopened=await f.reload();
  assert.deepEqual(reopened.state.items.map(item=>item.id),data.items.map(item=>item.id));
});

test('review 5: an absent Apia day at the three-month boundary is clipped inward',()=>{
  const original=process.env.TZ;
  try{
    process.env.TZ='Pacific/Apia';
    const data=tracked('daily','2011-09-30'),last=taskOccurrenceHorizon('2011-09-30');
    assert.equal(last,'2011-12-29');
    assert.deepEqual([...virtualTaskOccurrences(data,'2011-12-28',last)].map(({due})=>due),['2011-12-28','2011-12-29']);
  }finally{
    if(original===undefined)delete process.env.TZ;else process.env.TZ=original;
  }
});

test('detaching is atomic, detects a virtual duplicate, and normal deletion permits explicit future reactivation',async()=>{
  const data=tracked(),f=await savedStore(data);
  const command={kind:'detach',...ref(1,'2026-01-02'),newDue:'2026-01-03',title:data.items[0].title};
  assert.equal((await f.run(f.store,command)).reason,'task-duplicate');
  assert.equal(f.writes(),0);
  assert.equal((await f.run(f.store,{...command,duplicateDecision:'keep'})).ok,true);
  assert.equal(f.writes(),1);
  let reopened=await f.reload();
  const detached=reopened.state.items.find(item=>item.repeat==='none');
  assert.equal(detached.due,'2026-01-03');
  assert.equal(reopened.state.taskSeries[0].exceptions[0].taskId,detached.id);
  assert.deepEqual([...virtualTaskOccurrences(reopened.state,'2026-01-02','2026-01-03')].map(entry=>entry.slotNo),[2]);
  assert.equal((await f.run(reopened,{kind:'remove-detached',itemId:detached.id})).ok,true);
  reopened=await f.reload();
  assert.equal(reopened.state.taskSeries[0].exceptions[0].detachedState,'deleted');
  assert.equal([...virtualTaskOccurrences(reopened.state,'2026-01-02','2026-01-02')].length,0);
  assert.equal((await f.run(reopened,{kind:'reinstate',...ref(1,'2026-01-02')})).ok,true);
  assert.equal([...virtualTaskOccurrences(reopened.state,'2026-01-02','2026-01-02')].length,1);
});

test('omit advances one current task and reinstating a same-day occurrence restores its stable slot',async()=>{
  const f=await savedStore(tracked()),initialContext=taskOperationContext(new Date(2026,0,1,12));
  const old=await f.reload(),base=old.token();
  assert.equal((await f.run(f.store,{kind:'omit',...ref(0,'2026-01-01')})).ok,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,1);
  assert.equal(f.store.state.history.length,0);
  assert.equal((await f.run(old,{kind:'omit',...ref(0,'2026-01-01')},base)).reason,'conflict');
  assert.equal((await f.run(f.store,{kind:'reinstate',...ref(0,'2026-01-01')})).ok,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,0);
  assert.equal(f.store.state.items.length,1);
  f.setNow(new Date(2026,0,2,12));
  assert.equal((await f.run(f.store,{kind:'omit',...ref(1,'2026-01-02')},f.store.token(),initialContext)).reason,'date');
  assert.equal((await f.run(f.store,{kind:'omit',...ref(1,'2026-01-02')},f.store.token(),{...taskOperationContext(new Date(2026,0,2,12)),zone:'Fictional/Changed'})).reason,'date');
});

test('deleting a series keeps the detached task and forbids reinstatement',async()=>{
  const f=await savedStore(tracked());
  assert.equal((await f.run(f.store,{kind:'detach',...ref(1,'2026-01-02'),newDue:'2026-01-09',title:'架空の個別変更'})).ok,true);
  const detached=f.store.state.items.find(item=>item.repeat==='none');
  assert.equal((await f.run(f.store,{kind:'remove-series',...ref(0,'2026-01-01')})).ok,true);
  assert.deepEqual(f.store.state.items,[detached]);
  assert.equal((await f.run(f.store,{kind:'reinstate',...ref(1,'2026-01-02')})).ok,false);
  assert.equal((await f.run(f.store,{kind:'edit-detached',itemId:detached.id,newDue:'2026-01-10',title:'架空の再編集'})).ok,true);
});

test('explicit duplicate deletion removes only the selected occurrence in the same save',async()=>{
  const data=tracked(),f=await savedStore(data);
  const command={kind:'detach',...ref(1,'2026-01-02'),newDue:'2026-01-03',title:data.items[0].title};
  const preview=await f.run(f.store,command);
  assert.deepEqual(preview.duplicates,[{kind:'virtual',title:data.items[0].title,...ref(2,'2026-01-03')}]);
  assert.equal((await f.run(f.store,{...command,duplicateDecision:{remove:ref(3,'2026-01-04')}})).ok,false);
  assert.equal(f.writes(),0);
  assert.equal((await f.run(f.store,{...command,duplicateDecision:{remove:preview.duplicates[0]}})).ok,true);
  assert.equal(f.writes(),1);
  assert.equal(f.store.state.history.length,0);
  assert.deepEqual(f.store.state.taskSeries[0].exceptions.map(({slotNo,kind})=>[slotNo,kind]),[[2,'deleted'],[1,'detached']]);
});

test('completing successive early current slots and undoing an old completion never rewinds the series',async()=>{
  const f=await savedStore(tracked(),new Date(2025,11,31,12));
  const complete=(slotNo,due)=>f.run(f.store,{kind:'complete',itemId:'fictional-series',slotNo,due});
  assert.equal((await complete(1,'2026-01-02')).ok,false);
  assert.equal((await complete(0,'2026-01-01')).ok,true);
  assert.equal((await complete(1,'2026-01-02')).ok,true);
  assert.equal(f.store.state.taskSeries[0].currentSlot,2);
  const [old]=f.store.state.history;
  f.setNow(new Date(2026,0,12,12));
  assert.equal((await f.store.rollover()).ok,true);
  assert.equal(f.store.state.items.length,1);
  assert.equal(f.store.state.items[0].due,'2026-01-12');
  assert.equal((await f.run(f.store,{kind:'undo-completion',historyId:old.id})).ok,true);
  const restored=f.store.state.items.find(item=>item.repeat==='none');
  assert.equal(restored.due,'2026-01-01');
  assert.equal(f.store.state.history[0].restoredItemId,restored.id);
  assert.equal(f.store.state.history[0].occurrence.slotNo,0);
  assert.equal((await f.run(f.store,{kind:'undo-completion',historyId:old.id})).ok,false);
  assert.equal((await f.run(f.store,{kind:'complete',itemId:restored.id,due:restored.due})).ok,true);
  assert.equal(f.store.state.items[0].due,'2026-01-12');
  assert.equal(f.store.state.history.length,3);
});

test('a completed detached task cannot be reinstated and its undo leaves the origin suppressed',async()=>{
  const f=await savedStore(tracked());
  assert.equal((await f.run(f.store,{kind:'detach',...ref(1,'2026-01-02'),newDue:'2026-01-09',title:'架空の切り出し'})).ok,true);
  const task=f.store.state.items[1];
  assert.equal((await f.run(f.store,{kind:'complete',itemId:task.id,due:task.due})).ok,true);
  const reopened=await f.reload();
  assert.equal(reopened.state.taskSeries[0].exceptions[0].detachedState,'completed');
  assert.equal((await f.run(reopened,{kind:'reinstate',...ref(1,'2026-01-02')})).ok,false);
  assert.equal((await f.run(reopened,{kind:'undo-completion',historyId:reopened.state.history[0].id})).ok,true);
  assert.equal(reopened.state.items[1].repeat,'none');
  assert.notEqual(reopened.state.items[1].id,task.id);
  assert.equal([...virtualTaskOccurrences(reopened.state,'2026-01-02','2026-01-02')].length,0);
});

test('series edits keep a deleted slot across weekdays and refuse uncertain cadence changes',async()=>{
  const f=await savedStore(tracked('weekly','2026-01-05'));
  assert.equal((await f.run(f.store,{kind:'omit',...ref(1,'2026-01-12')})).ok,true);
  const before=f.store.state.taskSeries[0].exceptions;
  const edit={kind:'edit-series',...ref(0,'2026-01-05'),newDue:'2026-01-07',title:'架空の新名称'};
  assert.equal((await f.run(f.store,{...edit,repeat:'biweekly'})).reason,'task-rule-mapping');
  assert.equal((await f.run(f.store,{...edit,repeat:'weekly'})).ok,true);
  assert.deepEqual(f.store.state.taskSeries[0].exceptions,before);
  assert.equal([...virtualTaskOccurrences(f.store.state,'2026-01-14','2026-01-14')].length,0);
  assert.equal(f.store.state.taskSeries[0].retiredRules[0].generation,before[0].originalRuleGeneration);
});

test('a revived current slot retains the old rule for later consumed slots after editing, backup and undo',async()=>{
  const f=await savedStore(tracked());
  assert.equal((await f.run(f.store,{kind:'omit',...ref(0,'2026-01-01')})).ok,true);
  assert.equal((await f.run(f.store,{kind:'complete',itemId:'fictional-series',slotNo:1,due:'2026-01-02'})).ok,true);
  assert.equal((await f.run(f.store,{kind:'reinstate',...ref(0,'2026-01-01')})).ok,true);
  const [completed]=f.store.state.history;
  assert.equal(completed.ruleGeneration,'fictional-rule');
  const legacy=structuredClone(f.store.state);
  delete legacy.history[0].ruleGeneration;
  const old=await savedStore(legacy),oldRaw=old.values.get(V4_STORAGE_KEY);
  const edit={kind:'edit-series',...ref(0,'2026-01-01'),newDue:'2026-01-02',repeat:'daily',title:'架空の変更'};
  const result=await old.run(old.store,edit);
  assert.equal(result.ok,false);
  assert.match(result.message,/完了済み発生回 1/);
  assert.equal(old.values.get(V4_STORAGE_KEY),oldRaw);
  assert.equal((await f.run(f.store,edit)).ok,true);
  assert.deepEqual(f.store.state.history,[completed]);
  assert.equal(f.store.state.taskSeries[0].retiredRules[0].generation,completed.ruleGeneration);
  assert.equal([...virtualTaskOccurrences(f.store.state,'2026-01-03','2026-01-03')].length,0);
  const invalid=structuredClone(f.store.state);
  invalid.history[0].ruleGeneration=invalid.taskSeries[0].rules[0].generation;
  assert.throws(()=>serializeState(invalid),/発生回・関連情報/);
  const backup=await f.store.backup(),data=await readBackupFile(backup.file);
  assert.deepEqual(data.data.history,[completed]);
  const preview=f.store.preview(data);
  await f.store.confirmBackup(backup);
  assert.equal((await f.store.restore(preview,{replace:true})).ok,true);
  assert.equal((await f.run(f.store,{kind:'undo-completion',historyId:completed.id})).ok,true);
  assert.equal(f.store.state.items.find(item=>item.repeat==='none').due,completed.due);
  assert.equal(f.store.state.items.find(item=>item.repeat==='daily').due,'2026-01-02');
  assert.equal((await f.run(f.store,{kind:'undo-completion',historyId:completed.id})).ok,false);
  assert.equal([...virtualTaskOccurrences(f.store.state,'2026-01-03','2026-01-03')].length,0);
});

test('an exhausted last slot can be reinstated after reloading without reviving a deleted series',async()=>{
  const f=await savedStore(tracked('month-end','2100-12-31'),new Date(2100,11,31,12));
  assert.equal((await f.run(f.store,{kind:'omit',...ref(0,'2100-12-31')})).ok,true);
  assert.equal(f.store.state.items.length,0);
  assert.equal(f.store.state.taskSeries[0].exhaustedTask.due,'2100-12-31');
  const reopened=await f.reload();
  assert.equal((await f.run(reopened,{kind:'reinstate',...ref(0,'2100-12-31')})).ok,true);
  assert.equal(reopened.state.taskSeries[0].currentSlot,0);
  assert.equal(reopened.state.items[0].due,'2100-12-31');
});

test('first use of a migrated series projects and registers its exact current-rule slots without mapping old history',async()=>{
  const data=tracked();
  data.taskSeries=[];
  const f=await savedStore(data),before=f.values.get(V4_STORAGE_KEY);
  const [future]=virtualTaskOccurrences(f.store.state,'2026-01-02','2026-01-02');
  assert.equal(future.slotNo,1);
  assert.equal(f.values.get(V4_STORAGE_KEY),before);
  assert.equal((await f.run(f.store,{kind:'omit',...ref(future.slotNo,future.due)})).ok,true);
  assert.equal(f.store.state.taskSeries[0].seriesId,'fictional-series');
  assert.equal(f.store.state.taskSeries[0].currentSlot,0);
  assert.equal(f.store.state.taskSeries[0].exceptions[0].slotNo,1);
});
