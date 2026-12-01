// Browser-only integration test on a fresh loopback origin and isolated profile.
import {createBackup,readBackupFile} from '../../src/backup.js';
import {dateKey,seed,STORAGE_KEY as LEGACY_KEY,V4_STORAGE_KEY as STORAGE_KEY} from '../../src/model.js';
import {V4_META_KEY as META_KEY,MIGRATION_V4_KEY,V4_STATE_KEY,ScheduleStore} from '../../src/storage.js';
const wait=async condition=>{for(let i=0;i<200;i++){if(condition())return;await new Promise(resolve=>setTimeout(resolve,25));}throw Error('UI wait timed out');};
const buttons=()=>[...document.querySelectorAll('button')];
const action=label=>{const button=buttons().find(node=>node.textContent.trim()===label);if(!button||button.disabled)throw Error('Action unavailable');button.click();};
let passed=0,step='start';
const verify=condition=>{if(!condition)throw Error('Integration assertion failed');passed++;};
try{
  const migrationChecks=sessionStorage.getItem('migration-readonly');
  if(!migrationChecks&&localStorage.getItem(V4_STATE_KEY)===null){
    const raw=JSON.stringify(seed(dateKey()));
    step='interrupted-sample';
    const originalSet=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){
      if(key===STORAGE_KEY)throw Error('fictional sample write denial');
      return originalSet.call(this,key,value);
    };
    try{await import('../../src/app.js');}
    finally{Storage.prototype.setItem=originalSet;}
    verify(JSON.parse(localStorage.getItem(V4_STATE_KEY)).phase==='pending');
    verify(localStorage.getItem(STORAGE_KEY)===null);
    document.querySelector('#backup-open').click();
    verify(!!document.querySelector('#end-migration-ack'));
    verify(document.querySelector('#backup-panel').textContent.includes('v4の移行状態を確認できない'));
    verify(!document.querySelector('#replace-ack'));
    localStorage.setItem(LEGACY_KEY,raw);
    window.dispatchEvent(new StorageEvent('storage',{key:LEGACY_KEY}));
    await wait(()=>!!document.querySelector('[data-edit=sample-event-1]'));
    await wait(()=>document.querySelector('#backup-panel').textContent.includes('旧形式のJSONを書き出せます'));
    document.querySelector('#end-migration-ack').click();
    action('中断した移行を終了する');
    await wait(()=>!!document.querySelector('#migration-legacy-closed'));
    verify(document.querySelector('#migration-legacy-closed').disabled);
    verify(localStorage.getItem(STORAGE_KEY)===null);
    step='migration-readonly';
    action('保存済みデータのJSONを準備');
    await wait(()=>buttons().some(button=>button.textContent==='このJSONファイルを保存できました'&&!button.disabled));
    action('このJSONファイルを保存できました');
    await wait(()=>!document.querySelector('#migration-legacy-closed')?.disabled);
    document.querySelector('#migration-legacy-closed').click();
    Storage.prototype.setItem=function(key,value){
      if(key===MIGRATION_V4_KEY)throw Error('fictional archive write denial');
      return originalSet.call(this,key,value);
    };
    try{
      action('旧データをv4専用領域へ移行');
      await wait(()=>document.querySelector('#backup-panel').textContent.includes('移行を停止しました'));
    }finally{Storage.prototype.setItem=originalSet;}
    action('閉じる');
    verify(document.querySelector('#add').disabled);
    verify(document.querySelector('[data-complete=sample-task-1]').disabled);
    for(const [id,title] of [['sample-task-1','来週の買いものリスト'],['sample-event-1','週末のプランを考える']]){
      const detail=document.querySelector('[data-edit='+id+']');
      verify(detail&&!detail.disabled);
      detail.click();
      const editor=document.querySelector('#editor');
      verify(editor.open&&editor.textContent.includes(title)&&editor.textContent.includes('閲覧のみ'));
      verify(!editor.querySelector('form,#delete,[data-complete],input'));
      editor.querySelector('#protected-close').click();
    }
    verify(localStorage.getItem(LEGACY_KEY)===raw);
    verify(localStorage.getItem(STORAGE_KEY)===null);
    step='migration-retry';
    const older=JSON.parse(raw);
    older.items[0].title='架空の移行中に旧版で更新した予定';
    const updatedLegacy=JSON.stringify(older);
    localStorage.setItem(LEGACY_KEY,updatedLegacy);
    window.dispatchEvent(new StorageEvent('storage',{key:LEGACY_KEY}));
    await wait(()=>document.body.textContent.includes(older.items[0].title));
    document.querySelector('#backup-open').click();
    document.querySelector('#end-migration-ack').click();
    action('中断した移行を終了する');
    await wait(()=>!!document.querySelector('#migration-legacy-closed'));
    verify(document.querySelector('#migration-legacy-closed').disabled);
    action('保存済みデータのJSONを準備');
    await wait(()=>buttons().some(button=>button.textContent==='このJSONファイルを保存できました'&&!button.disabled));
    action('このJSONファイルを保存できました');
    await wait(()=>document.querySelector('#migration-legacy-closed')?.disabled===false);
    document.querySelector('#migration-legacy-closed').click();
    action('旧データをv4専用領域へ移行');
    await wait(()=>!document.querySelector('#add').disabled);
    verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).items[0].title===older.items[0].title);
    verify(localStorage.getItem(LEGACY_KEY)===updatedLegacy);
    sessionStorage.setItem('migration-readonly',String(passed));
    location.reload();
  }else{
  passed=Number(migrationChecks||0);
  await import('../../src/app.js');
  await wait(()=>!document.querySelector('#add').disabled);
  const continuation=sessionStorage.getItem('phase2-reload-check');
  if(continuation){
    const saved=JSON.parse(continuation);passed=saved.passed;
    verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).history.length===saved.history);
    verify(!document.querySelector('#add').disabled);
    verify(!document.querySelector('svg')&&!globalThis.phase2Executed);
    verify(!document.querySelector('#upgrade-notice'));
    step='legacy-occurrence-conflict';
    const raw=localStorage.getItem(STORAGE_KEY),data=JSON.parse(raw),day=dateKey();
    const item={id:'fictional-conflict-task',title:'架空の旧履歴と重なるタスク',type:'task',
      due:day,repeat:'daily',excluded:[],pinned:false};
    data.items.push(item);
    data.history.push({id:'fictional-conflict-history',title:item.title,due:day,completedAt:new Date().toISOString(),
      sourceId:item.id,seriesId:item.id,task:item});
    data.taskSeries.push({seriesId:item.id,itemId:item.id,currentSlot:0,exceptions:[],rules:[
      {fromSlot:0,base:day,repeat:'daily',anchorDay:Number(day.slice(8)),anchorMonth:Number(day.slice(5,7)),generation:'fictional-conflict-rule'}
    ]});
    const ambiguous={...item,id:'fictional-mapping-task',title:'架空の対応未確認例外',due:'2026-11-18',repeat:'biweekly'};
    data.items.push(ambiguous);
    data.taskSeries.push({seriesId:ambiguous.id,itemId:ambiguous.id,currentSlot:2,rules:[
      {fromSlot:0,base:'2026-11-02',repeat:'weekly',anchorDay:2,anchorMonth:11,generation:'fictional-monday'},
      {fromSlot:2,base:ambiguous.due,repeat:'biweekly',anchorDay:18,anchorMonth:11,generation:'fictional-wednesday'}
    ],exceptions:[{slotNo:3,kind:'deleted',originalDue:'2026-11-23',originalRuleGeneration:'fictional-monday',taskId:null}]});
    data.saveRevision='fictional-conflict-revision';
    localStorage.setItem(STORAGE_KEY,JSON.stringify(data));
    window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));
    const detail=()=>document.querySelector('[data-edit=fictional-conflict-task]');
    await wait(()=>detail()?.textContent.includes('同じ期限の旧完了履歴'));
    verify(document.querySelector('[data-complete=fictional-conflict-task]').disabled);
    verify(!document.querySelector('#add').disabled);
    detail().click();
    verify(document.querySelector('#editor').textContent.includes('発生回を特定できない'));
    verify(!document.querySelector('#editor form,#editor #delete'));
    document.querySelector('#protected-close').click();
    const ambiguousDetail=document.querySelector('[data-edit=fictional-mapping-task]');
    verify(ambiguousDetail?.textContent.includes('例外の対応先を確認できない'));
    verify(document.querySelector('[data-complete=fictional-mapping-task]').disabled);
    ambiguousDetail.click();
    verify(document.querySelector('#editor').textContent.includes('発生回 3'));
    verify(!document.querySelector('#editor form,#editor #delete'));
    document.querySelector('#protected-close').click();
    action('✓ 完了したタスクを見る');
    verify(document.querySelector('[data-restore=fictional-conflict-history]').disabled);
    action('← ホームに戻る');
    localStorage.setItem(STORAGE_KEY,raw);
    window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));
    await wait(()=>!detail());
    document.body.dataset.phase2Result='passed:'+passed;
  }else{
  verify(!!navigator.locks?.request);
  const initial=JSON.parse(localStorage.getItem(STORAGE_KEY));
  verify(initial.version===4&&JSON.parse(localStorage.getItem(V4_STATE_KEY)).phase==='active');
  const legacyBefore=localStorage.getItem(LEGACY_KEY),v4Before=localStorage.getItem(STORAGE_KEY);
  verify(JSON.parse(localStorage.getItem(MIGRATION_V4_KEY)).entries[0].raw===legacyBefore);
  const older=new ScheduleStore({storage:localStorage,locks:navigator.locks});
  await older.refresh();
  verify((await older.mutate(draft=>{draft.items[0].title='架空の旧版通常保存';})).ok);
  verify(localStorage.getItem(STORAGE_KEY)===v4Before);
  localStorage.setItem(LEGACY_KEY,'{fictional-old-corruption');
  await older.refresh();
  const legacyRecovery=older.preview({data:JSON.parse(legacyBefore)});
  verify((await older.restore(legacyRecovery,{replace:true,emergency:true,quarantine:'skip'})).ok);
  verify(localStorage.getItem(STORAGE_KEY)===v4Before&&JSON.parse(localStorage.getItem(LEGACY_KEY)).version===1);
  window.dispatchEvent(new StorageEvent('storage',{key:LEGACY_KEY}));
  verify(!!document.querySelector('#upgrade-notice'));
  document.querySelector('[data-view="someday"]').click();verify(!!document.querySelector('#upgrade-notice'));action('← ホームに戻る');
  verify(document.querySelector('#upgrade-confirm').disabled);
  document.querySelector('#upgrade-checked').click();action('確認を記録して案内を閉じる');await wait(()=>!document.querySelector('#upgrade-notice'));
  verify(!document.querySelector('#upgrade-notice'));
  // Real form submission must wait for the asynchronous storage result.
  document.querySelector('#add').click();
  const form=document.querySelector('#entry-form');form.elements.title.value='架空ブラウザ登録';form.requestSubmit();
  await wait(()=>!document.querySelector('#editor').open);
  verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).items.length===initial.items.length+1);
  verify(document.querySelector('#notice').textContent==='保存と読み戻し確認が完了しました');
  const entry=JSON.parse(localStorage.getItem(STORAGE_KEY)).items.find(item=>item.title==='架空ブラウザ登録');
  document.querySelector(`[data-edit="${entry.id}"]`).click();
  const edit=document.querySelector('#entry-form');edit.elements.title.value='架空ブラウザ編集';edit.requestSubmit();
  await wait(()=>!document.querySelector('#editor').open);
  verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).items.find(item=>item.id===entry.id).title==='架空ブラウザ編集');
  document.querySelector(`[data-edit="${entry.id}"]`).click();action('この項目を削除');
  const confirmation=document.querySelector('#delete-confirm');
  await wait(()=>confirmation.open);
  const closed=new Promise(resolve=>confirmation.addEventListener('close',resolve,{once:true}));
  action('キャンセル');action('この項目を削除');
  verify(!confirmation.open);
  await closed;
  verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).items.some(item=>item.id===entry.id));
  action('この項目を削除');await wait(()=>document.querySelector('#delete-confirm').open);action('削除する');
  await wait(()=>!document.querySelector('#editor').open);verify(!JSON.parse(localStorage.getItem(STORAGE_KEY)).items.some(item=>item.id===entry.id));
  document.querySelector('[data-complete]').click();await wait(()=>JSON.parse(localStorage.getItem(STORAGE_KEY)).history.length===1);
  verify(document.querySelector('#notice').textContent==='タスクを完了しました');
  action('✓ 完了したタスクを見る');document.querySelector('[data-restore]').click();
  await wait(()=>JSON.parse(localStorage.getItem(STORAGE_KEY)).history[0].restoredAt);
  verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).items.length===initial.items.length);action('← ホームに戻る');
  // Exercise real browser Web Locks, not the deterministic unit-test lock fake.
  const a=new ScheduleStore({storage:localStorage,locks:navigator.locks,upgradeV4:true});
  const b=new ScheduleStore({storage:localStorage,locks:navigator.locks,upgradeV4:true});
  await a.refresh();await b.refresh();const concurrent=await Promise.all([a.mutate(d=>{d.items[0].title='架空の競合A';}),b.mutate(d=>{d.items[0].title='架空の競合B';})]);
  verify(concurrent.filter(result=>result.ok).length===1);verify(concurrent.some(result=>result.reason==='conflict'));
  window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));await wait(()=>document.body.textContent.includes('架空の競合A')||document.body.textContent.includes('架空の競合B'));
  document.querySelector('#backup-open').click();action('保存済みデータのJSONを準備');
  await wait(()=>buttons().some(b=>b.textContent==='このJSONファイルを保存できました'&&!b.disabled));
  verify(JSON.parse(localStorage.getItem(META_KEY)).confirmed===null);
  verify(buttons().some(b=>b.textContent==='ダウンロードで保存'&&!b.disabled));
  action('このJSONファイルを保存できました');await wait(()=>JSON.parse(localStorage.getItem(META_KEY)).confirmed);
  const receipt=localStorage.getItem(META_KEY);
  const data=JSON.parse(localStorage.getItem(STORAGE_KEY));
  data.history.push({id:'browser-legacy',title:'架空の古い履歴',due:null,completedAt:'2000-01-01T00:00:00Z'});
  data.items[0].title='<svg onload="globalThis.phase2Executed=true">';
  const expectedHistory=data.history.length;
  const artifact=await createBackup(data);verify((await readBackupFile(artifact.file)).data.history.length===expectedHistory);
  async function select(file){
    const chooser=document.querySelector('#backup-file'),transfer=new DataTransfer();transfer.items.add(file);chooser.files=transfer.files;chooser.dispatchEvent(new Event('change',{bubbles:true}));
    await wait(()=>document.querySelector('#replace-ack'));
  }
  async function captureQuarantine(){
    let file;const originalURL=URL.createObjectURL,originalClick=HTMLAnchorElement.prototype.click;
    URL.createObjectURL=value=>{file=value;return originalURL(value);};HTMLAnchorElement.prototype.click=function(){};
    try{
      const section=[...document.querySelectorAll('.file-actions')].find(node=>node.textContent.includes('.bin'));
      [...section.querySelectorAll('button')].find(node=>node.textContent==='ダウンロードで保存').click();
    }finally{URL.createObjectURL=originalURL;HTMLAnchorElement.prototype.click=originalClick;}
    const units=new Uint8Array(await file.arrayBuffer());let text='';for(let i=0;i<units.length;i+=2)text+=String.fromCharCode(units[i]|units[i+1]<<8);
    return {file,text};
  }
  const binReady=()=>[...document.querySelectorAll('.file-actions')].some(node=>node.textContent.includes('.bin')&&[...node.querySelectorAll('button')].some(button=>button.textContent==='ダウンロードで保存'&&!button.disabled));
  step='normal-select';await select(artifact.file);
  verify(buttons().find(b=>b.textContent==='現在データを置き換える').disabled);
  const before=localStorage.getItem(STORAGE_KEY);action('復元をキャンセル');verify(localStorage.getItem(STORAGE_KEY)===before);
  await select(artifact.file);const ack=document.querySelector('#replace-ack');ack.click();action('現在データを置き換える');
  await wait(()=>JSON.parse(localStorage.getItem(STORAGE_KEY)).history.length===expectedHistory&&!document.querySelector('#replace-ack'));
  verify(!document.querySelector('svg'));verify(!globalThis.phase2Executed);verify(localStorage.getItem(META_KEY)===receipt);
  // Corruption is test-owned, only within this unique temporary origin.
  action('閉じる');localStorage.setItem(STORAGE_KEY,'{browser-corrupt');
  window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY,newValue:'a delayed value'}));
  await wait(()=>document.querySelector('#add').disabled);document.querySelector('#backup-open').click();
  verify(document.querySelector('#backup-panel').textContent.includes('破損・検証エラー'));
  step='emergency-select';await select(artifact.file);step='emergency-acknowledgments';
  document.querySelector('#replace-ack').click();document.querySelector('#loss-ack').click();
  verify(buttons().find(b=>b.textContent==='このバックアップで復旧する').disabled);
  verify(!document.querySelector('#skip-ack'));
  action('現在の破損データの退避ファイルを準備');await wait(binReady);
  verify((await captureQuarantine()).text==='{browser-corrupt');
  action('この退避ファイルを保存できました');
  await wait(()=>document.querySelector('#replace-ack')?.disabled===false);
  document.querySelector('#replace-ack').click();document.querySelector('#loss-ack').click();
  step='emergency-commit';action('このバックアップで復旧する');
  await wait(()=>localStorage.getItem(STORAGE_KEY)!=='{browser-corrupt'&&!document.querySelector('#replace-ack'));
  verify(JSON.parse(localStorage.getItem(STORAGE_KEY)).history.length===expectedHistory);
  verify(!document.querySelector('#add').disabled);
  step='new-corruption-after-success';action('閉じる');const afterSuccessB='{browser-B-after-success';localStorage.setItem(STORAGE_KEY,afterSuccessB);
  window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));await wait(()=>document.querySelector('#add').disabled);document.querySelector('#backup-open').click();
  action('現在の破損データの退避ファイルを準備');await wait(binReady);
  const currentB=await captureQuarantine();verify(currentB.text===afterSuccessB);verify(currentB.file.name.includes('current'));verify(!document.querySelector('.retained-targets'));
  // Simulate one failed verification read on this isolated origin, then let
  // later reads succeed. Neither visibility nor backup may unlock the page.
  step='unverified-recovery';action('閉じる');const originalRaw='{browser-original-corrupt\ud800';localStorage.setItem(STORAGE_KEY,originalRaw);
  window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));await new Promise(resolve=>setTimeout(resolve,100));await wait(()=>document.querySelector('#add').disabled);document.querySelector('#backup-open').click();await select(artifact.file);
  const originalGet=Storage.prototype.getItem,originalSet=Storage.prototype.setItem;let failNext=false,dataWrites=0;
  Storage.prototype.setItem=function(key,value){const result=originalSet.call(this,key,value);if(key===STORAGE_KEY){dataWrites++;failNext=true;}return result;};
  Storage.prototype.getItem=function(key){if(key===STORAGE_KEY&&failNext){failNext=false;throw Error('test verification failure');}return originalGet.call(this,key);};
  action('現在の破損データの退避ファイルを準備');await wait(binReady);
  action('この退避ファイルを保存できました');
  await wait(()=>document.querySelector('#replace-ack')?.disabled===false);
  for(const id of ['replace-ack','loss-ack'])document.querySelector('#'+id).click();action('このバックアップで復旧する');
  await wait(()=>document.querySelector('.recovery-protection'));
  verify(document.querySelector('#add').disabled);verify(document.querySelector('#notice').textContent.includes('不確定'));
  document.dispatchEvent(new Event('visibilitychange'));await new Promise(resolve=>setTimeout(resolve,100));
  verify(document.querySelector('#add').disabled);verify(!!document.querySelector('.recovery-protection'));
  action('保存済みデータのJSONを準備');await wait(()=>buttons().some(b=>b.textContent==='このJSONファイルを保存できました'&&!b.disabled));
  verify(document.querySelector('#add').disabled);verify(!!document.querySelector('.recovery-protection'));verify(dataWrites===1);
  document.querySelector('[data-retained-id]').click();await wait(binReady);
  const retained=await captureQuarantine();verify(retained.text===originalRaw);verify(document.querySelector('.recovery-protection').textContent.includes('再読み込み'));verify(dataWrites===1);
  verify(!buttons().some(b=>b.textContent==='このバックアップで復旧する'));
  step='distinct-current-and-protected';const protectedB='{browser-B-while-protected';originalSet.call(localStorage,STORAGE_KEY,protectedB);
  window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));await new Promise(resolve=>setTimeout(resolve,100));
  action('現在の破損データの退避ファイルを準備');await wait(binReady);const observedB=await captureQuarantine();
  verify(observedB.text===protectedB);verify(document.querySelector('#add').disabled);verify(!!document.querySelector('.recovery-protection'));
  document.querySelector('[data-retained-id]').click();await wait(binReady);const historicalA=await captureQuarantine();
  verify(historicalA.text===originalRaw);verify(historicalA.file.name.includes('retained'));verify(dataWrites===1);
  // Simulate a cooperating external recovery before the explicit page reload;
  // even this must not clear the old page's uncertainty latch.
  originalSet.call(localStorage,STORAGE_KEY,JSON.stringify(artifact.data));window.dispatchEvent(new StorageEvent('storage',{key:STORAGE_KEY}));
  await new Promise(resolve=>setTimeout(resolve,100));verify(document.querySelector('#add').disabled);
  Storage.prototype.getItem=originalGet;Storage.prototype.setItem=originalSet;
  step='reload';sessionStorage.setItem('phase2-reload-check',JSON.stringify({passed,history:expectedHistory}));location.reload();
  }
  }
}catch{
  // No backup, raw data, exception values or filenames are logged.
  document.body.dataset.phase2Result='failed:'+passed;
  document.body.dataset.phase2Step=step;
}
