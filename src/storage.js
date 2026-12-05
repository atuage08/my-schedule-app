import {NOTIFICATIONS_ENABLED,assertBasicMutation} from './features.js';
import {stageV3,needsV3} from './notification-v3.js';
import {STORAGE_KEY,V4_STORAGE_KEY,parseState,serializeState,seed,rollTasks,dateKey,validDate,newId,upgradeStateToV4,assertV4Mutation} from './model.js';
import {applyTaskOccurrenceOperation,taskOperationContext} from './model.js';
import {checkedData,createBackup,createQuarantine,prepareRestore,dataDigest,freeze} from './backup.js';
import {stageRemovals,commitRemovals,readRemovals} from './notification-removals.js';

export const LOCK_NAME='my-schedule.data-write.v1';
export const META_KEY='my-schedule.backup-meta.v1';
export const V4_META_KEY='my-schedule.backup-meta.v4';
export const V4_STATE_KEY='my-schedule.v4-activation.v1';
export const V4_ENDED_KEY='my-schedule.v4-ended-attempts.v1';
export const MIGRATION_KEY='my-schedule.pre-v2.v1';
export const MIGRATION_V3_KEY='my-schedule.pre-v3.v1';
export const MIGRATION_V4_KEY='my-schedule.pre-v4.v1';
export const MIGRATION_LIMITS=Object.freeze({entries:3,chars:4000000});
export const BACKUP_INTERVAL=336*60*60*1000;
const messages={conflict:'データが変更されました。読み直してから確認をやり直してください',blocked:'保存を停止しています。バックアップ・緊急復旧を確認してください',locks:'Web Locksを利用できないため書き込みを停止しています',save:'保存できませんでした。元データは変更していません',unverified:'書き込みを試みましたが、保存先の状態を確認できず成否は不確定です。この画面では追加の保存・復元を停止します。再読み込み前に保持中の元データを退避してください',busy:'保存処理中です。完了を待ってください',date:'日付と復元候補を再確認してください'};
const error=reason=>Object.assign(Error(messages[reason]||'処理を完了できませんでした'),{reason});
function mutationValidationFailure(cause){
  if(['notification-protected','task-rule-mapping'].includes(cause?.code))return {ok:false,reason:cause.code,message:cause.message};
  return {ok:false,reason:'validation',message:'変更を検証できません。入力と保存上限を確認してください'};
}
messages['retention-limit']='過去の保持対象が上限（8件・合計32MiB）に達するため、新しい上書きを停止しました。保持対象を退避してからページの扱いを判断してください。自動破棄はしません';
messages.migration='移行前原本を退避・確認できないため移行を停止しました。本体の書き込みは行っていません。バックアップ画面を確認してください';
messages['migration-format']='移行候補の形式・容量を確認できないため書き込みを停止しました。旧形式のJSONを書き出せます';
messages['restore-backup']='現在のデータのJSONを保存し、この画面で実ファイルの保存を確認してください';
messages['migration-state']='v4の移行状態を確認できないため書き込みを停止しました。旧データとv4の保存内容を保持しています';
messages['migration-approval']='旧版を終了し、最新の移行元JSONを保存したことを確認してください';
messages['migration-end']='中断した移行の記録と候補を保持できないため、試行を終了していません';
const ACTIVE_V4='{"version":1,"phase":"active"}';
const digestValid=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
async function rawDigest(raw){
  // Hash the exact UTF-16 code units, including an unpaired surrogate in legacy text.
  const bytes=new Uint8Array(raw.length*2);
  for(let index=0;index<raw.length;index++){const unit=raw.charCodeAt(index);bytes[index*2]=unit&255;bytes[index*2+1]=unit>>>8;}
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
}
function pendingV4(raw){
  try{
    if(typeof raw!=='string'||raw.length>512)return null;
    const value=JSON.parse(raw);
    const fields=['day','digest','generation','phase','sourceDigest','version'];
    if(Object.hasOwn(value??{},'previous'))fields.push('previous');
    if(Object.hasOwn(value??{},'recovery'))fields.push('recovery');
    if(!value||Object.keys(value).sort().join(',')!==fields.sort().join(',')||
      value.version!==1||value.phase!=='pending'||!digestValid(value.digest)||
      typeof value.generation!=='string'||!/^[a-f0-9-]{32,36}$/.test(value.generation)||
      value.previous!==undefined&&(!Number.isInteger(value.previous)||value.previous<0||value.previous>=MIGRATION_LIMITS.entries)||
      value.recovery!==undefined&&(value.recovery!==true||value.day!==null)||
      !(value.day===null?digestValid(value.sourceDigest)||(value.recovery===true&&value.sourceDigest===null):
        validDate(value.day)&&value.sourceDigest===null))return null;
    return value;
  }catch{return null;}
}
function endedV4(raw){
  try{
    if(typeof raw!=='string'||raw.length>128)return null;
    const value=JSON.parse(raw);
    return value?.version===1&&value.phase==='ended'&&Number.isInteger(value.attempt)&&
      value.attempt>=0&&value.attempt<MIGRATION_LIMITS.entries&&Object.keys(value).length===3?value:null;
  }catch{return null;}
}
function endedAttempts(raw){
  if(raw===null)return [];
  if(raw.length>MIGRATION_LIMITS.chars)throw error('migration-end');
  const entries=JSON.parse(raw);
  if(!Array.isArray(entries)||entries.length>MIGRATION_LIMITS.entries)throw error('migration-end');
  for(const entry of entries){
    if(!entry||Object.keys(entry).sort().join(',')!=='candidate,marker'||!pendingV4(entry.marker)||
      entry.candidate!==null&&parseState(entry.candidate).version!==4)throw error('migration-end');
  }
  return entries;
}
function parseMigration(raw,versions=[1]){
  if(raw===null)return {version:1,entries:[]};
  if(typeof raw!=='string'||raw.length>MIGRATION_LIMITS.chars)throw error('migration');
  const value=JSON.parse(raw);
  if(!value||Object.keys(value).sort().join(',')!=='entries,version'||value.version!==1||!Array.isArray(value.entries)||value.entries.length>MIGRATION_LIMITS.entries)throw error('migration');
  const seen=new Set();
  for(const entry of value.entries){
    if(!entry||Object.keys(entry).sort().join(',')!=='capturedAt,raw'||typeof entry.capturedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry.capturedAt)||!Number.isFinite(Date.parse(entry.capturedAt))||new Date(entry.capturedAt).toISOString()!==entry.capturedAt||!versions.includes(parseState(entry.raw).version)||seen.has(entry.raw))throw error('migration');
    seen.add(entry.raw);
  }
  return value;
}
function migrationArchive(target){
  if(target===4)return {key:MIGRATION_V4_KEY,versions:[1,2,3]};
  if(target===true)return {key:MIGRATION_V3_KEY,versions:[1,2]};
  return {key:MIGRATION_KEY,versions:[1]};
}
const emptyMeta=()=>({version:1,engaged:null,confirmed:null});
export function parseMeta(raw){
  if(raw===null)return emptyMeta();
  if(typeof raw!=='string'||raw.length>2048)throw Error('Invalid metadata');
  const meta=JSON.parse(raw);
  if(!meta||Object.keys(meta).sort().join(',')!=='confirmed,engaged,version'||meta.version!==1||![true,false,null].includes(meta.engaged))throw Error('Invalid metadata');
  const c=meta.confirmed;
  if(c!==null&&(!c||Object.keys(c).sort().join(',')!=='at,digest,id'||!Number.isSafeInteger(c.at)||c.at<0||typeof c.digest!=='string'||!/^[0-9a-f]{64}$/.test(c.digest)||typeof c.id!=='string'||!c.id||c.id.length>128))throw Error('Invalid metadata');
  return meta;
}
export class ScheduleStore{
  #backupBases=new WeakMap();
  #restoreBackupBase=null;
  #restorePreview=null;
  constructor({storage,locks,now=()=>new Date(),upgradeV4=false}={}){
    this.storage=storage;this.locks=locks;this.now=now;this.raw=undefined;this.state=null;this.status='unavailable';this.revision=0;this.busy=false;this.lastWall=now().getTime();this.clockBack=false;
    // A write-outcome latch is independent of later successful reads. Its only
    // lifetime is this store/page; there is deliberately no implicit reset.
    this.protection=null;this.currentRawSnapshot=null;this.observation='unreadable';this.retainedRecoveries=[];this.snapshotSequence=0;
    this.upgradeV4=upgradeV4;
    this.dataKey=upgradeV4?V4_STORAGE_KEY:STORAGE_KEY;
    this.metaKey=upgradeV4?V4_META_KEY:META_KEY;
    this.readKey=this.dataKey;this.marker=null;this.readMode=null;
  }
  get writable(){return !!this.locks?.request&&this.status==='ready'&&!this.busy;}
  token(){return Object.freeze({raw:this.raw,revision:this.revision});}
  matches(base){return base?.raw===this.raw&&base.revision===this.revision;}
  _observe(raw){
    if(raw===null){this.currentRawSnapshot=null;this.observation='missing';return null;}
    try{const data=parseState(raw);this.currentRawSnapshot=null;this.observation='valid';return data;}
    catch(cause){
      const kind=cause.code==='state-size'?'unclassified':cause.code==='unsupported-version'?'unsupported':'corrupt';
      if(this.currentRawSnapshot?.raw!==raw)this.currentRawSnapshot=Object.freeze({id:'current-'+(++this.snapshotSequence),raw,kind,capturedAt:this.now().toISOString()});
      this.observation=kind;
      return null;
    }
  }
  _read(){
    const raw=this.storage.getItem(this.dataKey);
    if(!this.upgradeV4)return {raw,key:this.dataKey,marker:null,mode:'active'};
    const marker=this.storage.getItem(V4_STATE_KEY);
    if(marker===ACTIVE_V4)return {raw,key:this.dataKey,marker,mode:'active'};
    const ended=endedV4(marker);
    const hasV4Meta=this.storage.getItem(V4_META_KEY)!==null;
    if(ended&&!hasV4Meta&&this._endedCandidate(ended.attempt)===raw){
      return {raw:this.storage.getItem(STORAGE_KEY),key:STORAGE_KEY,marker,mode:'ended',previousBody:raw};
    }
    if(!hasV4Meta&&pendingV4(marker)){
      if(raw!==null)return {raw,key:this.dataKey,marker,mode:'pending-body'};
      return {raw:this.storage.getItem(STORAGE_KEY),key:STORAGE_KEY,marker,mode:'pending-legacy'};
    }
    if(marker!==null||raw!==null||hasV4Meta){
      return {raw,key:this.dataKey,marker,mode:'blocked'};
    }
    const legacy=this.storage.getItem(STORAGE_KEY);
    const evidence=[MIGRATION_V4_KEY,V4_ENDED_KEY].some(key=>this.storage.getItem(key)!==null);
    const mode=evidence?'legacy-evidence':'legacy';
    return {raw:legacy,key:STORAGE_KEY,marker,mode};
  }
  _adopt({raw,key,marker,mode,previousBody=null}){
    const data=this._observe(raw);
    if(this.protection)return; // Observation never clears the write-outcome latch.
    if(raw!==this.raw||key!==this.readKey||marker!==this.marker||mode!==this.readMode)this.revision++;
    this.raw=raw;this.readKey=key;this.marker=marker;this.readMode=mode;
    this.previousBody=previousBody;
    this.state=data?freeze(data):null;
    if(mode==='blocked'||mode==='pending-body'||(mode==='legacy'||mode==='ended')&&data?.version===4||
      this.upgradeV4&&mode==='active'&&data&&data.version!==4){this.status='migration-state';return;}
    if(mode==='pending-legacy'||mode==='legacy-evidence'){this.status=data&&data.version<4?'migration-required':'migration-state';return;}
    if((mode==='legacy'||mode==='ended')&&raw!==null){this.status=data?'migration-required':'legacy-unavailable';return;}
    this.status=raw===null?'missing':data?'ready':this.observation;
  }
  async _lock(action){if(!this.locks?.request)throw error('locks');return this.locks.request(LOCK_NAME,{mode:'exclusive'},action);}
  _refresh(){
    try{this._adopt(this._read());}catch{this.observation='unreadable';this.currentRawSnapshot=null;if(!this.protection){this.status='unavailable';this.state=null;this.revision++;}}
  }
  async refresh(){
    const read=()=>this._refresh();
    if(this.locks?.request)await this._lock(read);else read();
    return this.status;
  }
  async initialize(){
    if(this.protection)return;
    try{
      if(!this.locks?.request){await this.refresh();return;}
      return await this._lock(async()=>{
        const reading=this._read();this._adopt(reading);
        if(this.upgradeV4){
          const pending=pendingV4(reading.marker);
          const sample=!pending&&reading.mode==='legacy'&&reading.raw===null&&
            [META_KEY,MIGRATION_V4_KEY,MIGRATION_V3_KEY,MIGRATION_KEY].every(key=>this.storage.getItem(key)===null);
          if(!pending&&!sample)return;
          let result;
          try{
            if(pending)result=await this._resumeV4(reading.marker,pending);
            else{
              const generation=newId(),day=dateKey(this.now());
              result=await this._prepareV4(serializeState(upgradeStateToV4(seed(day),generation)),{generation,day,legacy:null});
            }
          }catch(cause){
            if(!cause.reason)throw cause;
            result={ok:false,committed:false,reason:cause.reason,message:cause.message};
          }
          if(!result.ok&&!this.protection)this._refresh();
          return result;
        }
        if(reading.raw===null&&this.storage.getItem(META_KEY)===null){
          const result=this._write(serializeState(seed(dateKey(this.now()))));
          if(result.ok)this._metadata(meta=>({...meta,engaged:false}));
          return result;
        }
      });
    }catch{this.status='unavailable';this.state=null;}
  }
  async migrate({legacyClosed=false}={},base=this.token()){
    const result=await this._operation(async()=>{
      this._check(base);
      if(!this.canMigrate)throw error('migration-state');
      if(!legacyClosed||!this.restoreBackupConfirmed({base}))throw error('migration-approval');
      const generation=newId();
      let candidate;
      try{candidate=serializeState(upgradeStateToV4(this.state,generation));}
      catch{throw error('migration-format');}
      return this._prepareV4(candidate,{generation,day:null,legacy:base.raw});
    });
    if(!result.ok&&!this.protection&&this.locks?.request)await this.refresh();
    return result;
  }
  get canMigrate(){return this.upgradeV4&&this.status==='migration-required'&&['legacy','ended'].includes(this.readMode);}
  get canEndMigration(){
    return this.upgradeV4&&!this.protection&&this.status!=='unavailable'&&['pending-legacy','pending-body'].includes(this.readMode);
  }
  _endedCandidate(index){
    const entry=endedAttempts(this.storage.getItem(V4_ENDED_KEY))[index];
    if(!entry)throw error('migration-end');
    return entry.candidate;
  }
  async endMigration({confirmed=false}={},base=this.token()){
    const result=await this._operation(async()=>{
      this._check(base);
      const marker=this.marker,pending=pendingV4(marker);
      if(!confirmed||!this.canEndMigration||this.storage.getItem(V4_META_KEY)!==null)throw error('migration-end');
      const candidate=this.storage.getItem(this.dataKey);
      const legacy=this.storage.getItem(STORAGE_KEY);
      const previous=pending.previous===undefined?null:this._endedCandidate(pending.previous);
      if(candidate!==previous&&(candidate===null||parseState(candidate).version!==4||await rawDigest(candidate)!==pending.digest))
        throw error('migration-end');
      this._check(base);
      if(this.storage.getItem(this.dataKey)!==candidate||this.storage.getItem(STORAGE_KEY)!==legacy||
        this.storage.getItem(V4_META_KEY)!==null)throw error('conflict');
      const prior=this.storage.getItem(V4_ENDED_KEY),entries=endedAttempts(prior);
      let attempt=entries.findIndex(entry=>entry.marker===marker&&entry.candidate===candidate);
      if(attempt<0){
        if(entries.length>=MIGRATION_LIMITS.entries)throw error('migration-end');
        attempt=entries.length;entries.push({marker,candidate});
        const archive=JSON.stringify(entries);
        if(archive.length>MIGRATION_LIMITS.chars)throw error('migration-end');
        this.storage.setItem(V4_ENDED_KEY,archive);
        if(this.storage.getItem(V4_ENDED_KEY)!==archive)throw error('migration-end');
      }
      this._check(base);
      if(this.storage.getItem(this.dataKey)!==candidate||this.storage.getItem(STORAGE_KEY)!==legacy||
        this.storage.getItem(V4_META_KEY)!==null)throw error('conflict');
      const ended=JSON.stringify({version:1,phase:'ended',attempt});
      try{
        this.storage.setItem(V4_STATE_KEY,ended);
        if(this.storage.getItem(V4_STATE_KEY)!==ended||this.storage.getItem(this.dataKey)!==candidate)return this._unverified();
        this._adopt(this._read());
      }catch{return this._unverified();}
      this.#restoreBackupBase=null;
      return {ok:true};
    });
    if(!result.ok&&!this.protection&&this.locks?.request)await this.refresh();
    return result;
  }
  async _prepareV4(candidate,{generation,day,legacy,recovery=false,approvalIssue}){
    const base=this.token();
    const markerBefore=this.marker,ended=endedV4(markerBefore);
    const previous=ended?this._endedCandidate(ended.attempt):null;
    const pending={version:1,phase:'pending',generation,day,digest:await rawDigest(candidate),
      sourceDigest:legacy===null?null:await rawDigest(legacy)};
    if(ended)pending.previous=ended.attempt;
    if(recovery)pending.recovery=true;
    this._check(base);
    if(this.storage.getItem(V4_STATE_KEY)!==markerBefore||this.storage.getItem(this.dataKey)!==previous||
      this.storage.getItem(V4_META_KEY)!==null||
      this.storage.getItem(STORAGE_KEY)!==legacy)throw error('conflict');
    const issue=approvalIssue?.();
    if(issue)throw error(issue);
    const marker=JSON.stringify(pending);
    // An uncertain journal write can leave a pending entry, but never authorizes a body write.
    try{
      this.storage.setItem(V4_STATE_KEY,marker);
      if(this.storage.getItem(V4_STATE_KEY)!==marker)throw error('migration-state');
    }catch{throw error('migration-state');}
    return this._resumeV4(marker,pending,recovery?candidate:undefined,approvalIssue);
  }
  async _resumeV4(marker,pending,recoveryCandidate,approvalIssue){
    const fail=reason=>({ok:false,committed:false,reason,message:messages[reason]});
    let legacy;
    try{
      const hasActivationEvidence=()=>this.storage.getItem(V4_META_KEY)!==null||
        pending.recovery&&pending.previous===undefined&&[MIGRATION_V4_KEY,V4_ENDED_KEY].some(key=>this.storage.getItem(key)!==null);
      if(hasActivationEvidence())return fail('migration-state');
      legacy=this.storage.getItem(STORAGE_KEY);
      if(pending.sourceDigest===null?legacy!==null:legacy===null||await rawDigest(legacy)!==pending.sourceDigest)return fail('conflict');
      const existing=this.storage.getItem(this.dataKey);
      const previous=pending.previous===undefined?null:this._endedCandidate(pending.previous);
      let candidate;
      if(pending.recovery){
        candidate=recoveryCandidate??existing;
        if(candidate===null||candidate===previous||parseState(candidate).version!==4)return fail('migration-state');
      }else{
        const old=legacy===null?seed(pending.day):parseState(legacy);
        if(old.version===4)return fail('migration-state');
        candidate=serializeState(upgradeStateToV4(old,pending.generation));
      }
      if(await rawDigest(candidate)!==pending.digest)return fail('migration-state');
      if(existing!==previous&&existing!==candidate)return fail('migration-state');
      if(legacy!==null&&!pending.recovery){
        try{this._archive(4,legacy,STORAGE_KEY);}
        catch{return fail('migration');}
      }
      if(this.storage.getItem(V4_STATE_KEY)!==marker||this.storage.getItem(STORAGE_KEY)!==legacy||hasActivationEvidence()||
        this.storage.getItem(this.dataKey)!==existing)return fail('conflict');
      const issue=approvalIssue?.();
      if(issue)return fail(issue);
      if(existing!==candidate){
        try{this.storage.setItem(this.dataKey,candidate);}catch{
          try{if(this.storage.getItem(this.dataKey)===existing)return fail('save');}catch{/* The body write outcome is unknown. */}
          return this._unverified();
        }
      }
      try{
        const saved=this.storage.getItem(this.dataKey);
        if(saved!==candidate||serializeState(parseState(saved))!==candidate)return this._unverified();
        if(this.storage.getItem(STORAGE_KEY)!==legacy||this.storage.getItem(V4_STATE_KEY)!==marker||hasActivationEvidence())return fail('conflict');
        this.storage.setItem(V4_STATE_KEY,ACTIVE_V4);
        if(this.storage.getItem(V4_STATE_KEY)!==ACTIVE_V4||this.storage.getItem(this.dataKey)!==candidate)return this._unverified();
        this._adopt({raw:saved,key:this.dataKey,marker:ACTIVE_V4,mode:'active'});
      }catch{return this._unverified();}
      this._metadata(meta=>({...meta,engaged:legacy!==null||pending.recovery===true}));
      return {ok:true,committed:true,verified:true,migrated:true};
    }catch{return fail('migration-state');}
  }
  _unverified(recovery=false){
    this.protection=Object.freeze({kind:recovery?'recovery-unverified':'save-unverified'});
    this.currentRawSnapshot=null;this.observation='uncertain-after-write';
    this.revision++;this.state=null;this.status='unverified';
    return {ok:false,committed:null,verified:false,reason:'unverified',message:messages.unverified};
  }
  _check(base){
    if(this.protection)throw error('unverified');
    if(!this.matches(base))throw error('conflict');
    let current;try{current=this._read();}catch{this.status='unavailable';throw error('blocked');}
    if(current.raw!==base.raw||current.key!==this.readKey||current.marker!==this.marker||current.mode!==this.readMode){
      this._adopt(current);throw error('conflict');
    }
  }
  _write(raw,{recovery=false,taskClock}={}){
    if(this.protection)return {ok:false,committed:false,reason:'unverified',message:messages.unverified};
    // Called only inside the common write lock, after the current baseline check.
    // Never overwrite or discard an earlier preimage to make room for a migration.
    const target=parseState(raw).version,previous=this.observation==='valid'?this.state?.version:null;
    if(this.upgradeV4?target!==4||this.readMode!=='active':target===4)return {ok:false,reason:'migration-state',message:messages['migration-state']};
    const archives=[];
    if(previous&&target>previous){
      if(previous===1)archives.push(false);
      if(target===3)archives.push(true);
    }
    try{
      for(const archive of archives)this._archive(archive);
    }catch{
      return {ok:false,committed:false,reason:'migration',message:messages.migration};
    }
    try{
      this._check(this.token());
      if(taskClock){
        const current=taskOperationContext(this.now());
        if(taskClock.day!==current.day||taskClock.zone!==current.zone)throw error('date');
      }
    }catch(cause){
      const reason=cause.reason||'blocked';
      return {ok:false,committed:false,reason,message:messages[reason]};
    }
    try{
      try{this.storage.setItem(this.dataKey,raw);}catch(cause){
        const current=this._read();
        if(current.raw===this.raw&&current.marker===this.marker)return {ok:false,committed:false,reason:'save',message:messages.save};
        throw cause;
      }
      const saved=this._read();
      if(saved.raw!==raw||saved.marker!==this.marker||serializeState(parseState(saved.raw))!==raw)throw Error('Readback differs');
      this._adopt(saved);return {ok:true,committed:true,verified:true};
    }catch{return this._unverified(recovery);}
  }
  _archive(target,source=this.raw,sourceKey=this.dataKey){
    const {key,versions}=migrationArchive(target);
    let encoded=this.storage.getItem(key);
    const archive=parseMigration(encoded,versions);
    if(!archive.entries.some(entry=>entry.raw===source)){
      if(archive.entries.length>=MIGRATION_LIMITS.entries)throw error('migration');
      archive.entries.push({raw:source,capturedAt:this.now().toISOString()});
      encoded=JSON.stringify(archive);
      if(encoded.length>MIGRATION_LIMITS.chars)throw error('migration');
      this.storage.setItem(key,encoded);
    }
    if(this.storage.getItem(key)!==encoded||this.storage.getItem(sourceKey)!==source)throw error('migration');
  }
  _metadata(action){
    try{
      let meta;try{meta=parseMeta(this.storage.getItem(this.metaKey));}catch{meta=emptyMeta();}
      const raw=JSON.stringify(action(meta));parseMeta(raw);this.storage.setItem(this.metaKey,raw);return null;
    }catch{return 'データの保存とは別に、バックアップ案内用の記録を保存できませんでした';}
  }
  async _operation(action){
    if(this.protection)return {ok:false,committed:false,reason:'unverified',message:messages.unverified};
    if(this.busy)return {ok:false,committed:false,reason:'busy',message:messages.busy};
    this.busy=true;
    try{return await this._lock(action);}catch(cause){return {ok:false,committed:false,reason:cause.reason||'blocked',message:messages[cause.reason]||messages.blocked};}
    finally{this.busy=false;}
  }
  async mutate(action,base=this.token(),{user=true,queueRemovals=false,notificationV3=false,checkBeforeWrite}={}){
    if(this.status!=='ready')return {ok:false,reason:'blocked',message:messages.blocked};
    const legacyNotifications=NOTIFICATIONS_ENABLED&&this.state.version<4;
    let raw,draft;
    try{
      draft=structuredClone(this.state);
      action(draft);
      assertBasicMutation(this.state,draft);
      raw=legacyNotifications&&notificationV3?null:serializeState(draft);
    }catch(cause){
      return mutationValidationFailure(cause);
    }
    return this._operation(()=>{
      this._check(base);
      // The exact bytes just read under the lock match this.state's baseline.
      try{assertV4Mutation(this.state,draft);}catch(cause){return mutationValidationFailure(cause);}
      checkBeforeWrite?.();
      if(legacyNotifications&&notificationV3){try{if(needsV3(this.state,draft))stageV3(this.state,draft,this.state.version===3?[]:readRemovals(this.storage).value.entries);raw=serializeState(draft);}catch{return {ok:false,committed:false,reason:'notification-v3',message:'通知連携情報を検証・保持できないため保存を停止しました'};}}
      if(raw===serializeState(this.state))return {ok:true,committed:false,verified:true};
      if(draft.version===4){
        draft.saveRevision=newId();
        raw=serializeState(draft);
      }
      let removalPlan=null;
      if(legacyNotifications&&queueRemovals&&draft.version!==3){
        try{removalPlan=stageRemovals(this.storage,this.state,parseState(raw),this.now());}
        catch{return {ok:false,committed:false,reason:'removals',message:'解除対象IDを保存確認できないため、アプリ内の変更も停止しました。解除待ち領域・容量を確認してください'};}
        // Queue I/O must not hide an intervening data change.
        this._check(base);
      }
      const result=this._write(raw);
      if(result.ok&&removalPlan){try{commitRemovals(this.storage,removalPlan);}catch{result.warning='アプリ内の保存は完了しましたが、解除待ちの確定を確認できません。対象IDは保持し、解除連携を停止しています';}}
      if(result.ok&&user){this.engagedInSession=true;result.warning=[result.warning,this._metadata(meta=>({...meta,engaged:true}))].filter(Boolean).join('。')||null;}
      return result;
    });
  }
  async rollover(){
    if(this.upgradeV4&&this.state?.version===4)
      return this.taskOccurrenceOperation({kind:'rollover'},this.token(),taskOperationContext(this.now()));
    return this.mutate(draft=>rollTasks(draft,dateKey(this.now())),this.token(),{user:false});
  }
  async taskOccurrenceOperation(command,base,context){
    if(!this.upgradeV4||this.status!=='ready')return {ok:false,reason:'blocked',message:messages.blocked};
    const request=structuredClone(command);
    return this._operation(()=>{
      this._check(base);
      const now=this.now(),current=taskOperationContext(now);
      if(context?.day!==current.day||context?.zone!==current.zone)throw error('date');
      const draft=structuredClone(this.state);
      try{
        applyTaskOccurrenceOperation(draft,request,now);
        assertBasicMutation(this.state,draft);
        if(serializeState(draft)===this.raw)return {ok:true,committed:false,verified:true};
        draft.saveRevision=newId();
        const result=this._write(serializeState(draft),{taskClock:context});
        if(result.ok&&request.kind!=='rollover'){this.engagedInSession=true;result.warning=this._metadata(meta=>({...meta,engaged:true}));}
        return result;
      }catch(cause){return {ok:false,reason:cause.reason||cause.code||'task-operation',message:cause.message,duplicates:cause.duplicates};}
    });
  }
  removalStatus(){try{return {entries:readRemovals(this.storage).value.entries,unavailable:false};}catch{return {entries:[],unavailable:true};}}
  async backup(){
    // A single read fixes the snapshot, even when write locks are unavailable.
    const read=()=>{
      const reading=this._read(),{raw}=reading;
      if(raw===null)throw error('blocked');
      const data=parseState(raw);
      this._adopt(reading);
      return {data,base:this.token(),sourceKey:reading.key,mode:reading.mode};
    };
    const {data,base,sourceKey,mode}=this.locks?.request?await this._lock(read):read();
    const purpose=!this.upgradeV4||mode==='active'?'backup':sourceKey===STORAGE_KEY?'migration-source':'migration-candidate';
    const snapshot=Object.freeze({...await createBackup(data,this.now()),sourceKey,saveGeneration:data.saveGeneration??null,purpose});
    this.#backupBases.set(snapshot,base);
    return snapshot;
  }
  migrationStatus(target=false){
    const {key,versions}=migrationArchive(target);
    try{return {entries:parseMigration(this.storage.getItem(key),versions).entries.map((entry,index)=>({index,capturedAt:entry.capturedAt})),unavailable:false};}
    catch{return {entries:[],unavailable:true};}
  }
  async migrationBackup(index,target=false){
    if(!Number.isInteger(index)||index<0)throw error('migration');
    const read=()=>{
      const {key,versions}=migrationArchive(target);
      const entry=parseMigration(this.storage.getItem(key),versions).entries[index];
      if(!entry)throw error('migration');return {data:parseState(entry.raw),capturedAt:entry.capturedAt};
    };
    const entry=this.locks?.request?await this._lock(read):read();
    return Object.freeze({...await createBackup(entry.data,this.now()),purpose:'migration',sourceKey:migrationArchive(target).key,
      saveGeneration:null,sourceVersion:entry.data.version,capturedAt:entry.capturedAt});
  }
  endedMigrationCandidates(){
    try{return endedAttempts(this.storage.getItem(V4_ENDED_KEY)).flatMap((entry,index)=>entry.candidate===null?[]:[index]);}
    catch{return [];}
  }
  async endedMigrationBackup(index){
    const raw=await this._lock(()=>this._endedCandidate(index));
    if(raw===null)throw error('migration-end');
    const snapshot=await createBackup(parseState(raw),this.now());
    return Object.freeze({...snapshot,sourceKey:V4_ENDED_KEY,saveGeneration:snapshot.data.saveGeneration,purpose:'ended-migration'});
  }
  restoreBackupConfirmed(preview){
    const base=this.#restoreBackupBase;
    return !!base&&this.matches(base)&&base.raw===preview.base.raw&&base.revision===preview.base.revision;
  }
  preview(source,base=this.token()){
    if(!this.matches(base)||!this.canRestore)throw error('conflict');
    const data=checkedData(source.data);
    if(!this.upgradeV4&&data.version===4)throw error('migration-state');
    const generation=this.upgradeV4?newId():undefined;
    const context=taskOperationContext(this.now());
    const preview=freeze({sourceData:data,exportedAt:source.exportedAt,base,emergency:this.status!=='ready',
      initialRecovery:this.canInitialRecover,context,plan:prepareRestore(data,context.day,generation)});
    this.#restorePreview={preview,generation};
    return preview;
  }
  get canInitialRecover(){
    if(!this.upgradeV4||!['legacy','ended'].includes(this.readMode)||this.previousBody!==null)return false;
    if(this.status==='missing'&&this.raw===null)return true;
    if(this.status!=='legacy-unavailable'||this.observation!=='corrupt')return false;
    // A recognized v4 (or newer) version header is evidence that this is not an ordinary legacy preimage.
    try{if(JSON.parse(this.raw)?.version>=4)return false;}catch{/* Malformed legacy text can only be recovered after raw export. */}
    return true;
  }
  get canRestore(){return this.canInitialRecover||['ready','corrupt','missing'].includes(this.status)&&this.readMode==='active';}
  async restore(preview,approval){
    const confirmation=this.#restorePreview;
    if(!confirmation||confirmation.preview!==preview)return {ok:false,reason:'conflict',message:messages.conflict,preview:null};
    if(!approval?.replace||(preview.emergency&&(!approval.emergency||!['saved','skip'].includes(approval.quarantine))))return {ok:false,reason:'approval',message:'置き換え範囲と元データ消失の確認が必要です'};
    const result=await this._operation(async()=>{
      if(this.#restorePreview!==confirmation)throw error('conflict');
      this._check(preview.base);
      if(!this.canRestore||preview.initialRecovery!==this.canInitialRecover)throw error('blocked');
      if(!preview.emergency&&!this.restoreBackupConfirmed(preview))throw error('restore-backup');
      if(this.upgradeV4&&preview.emergency&&this.raw!==null){
        if(approval.quarantine!=='saved'||approval.artifact?.source!=='current'||approval.artifact.raw!==this.raw)
          throw error('restore-backup');
        this.verifyQuarantine(approval.artifact);
      }
      const context=taskOperationContext(this.now());
      const plan=prepareRestore(preview.sourceData,context.day,confirmation.generation);
      if(context.zone!==preview.context.zone||(preview.initialRecovery&&context.day!==preview.context.day)||plan.raw!==preview.plan.raw||
        JSON.stringify(plan.retained)!==JSON.stringify(preview.plan.retained)||
        JSON.stringify(plan.changes)!==JSON.stringify(preview.plan.changes)){
        this.#restorePreview=null;
        return {ok:false,reason:'date',message:messages.date,preview:this.preview({data:preview.sourceData,exportedAt:preview.exportedAt},preview.base)};
      }
      if(preview.initialRecovery){
        const approvalIssue=()=>{
          if(this.#restorePreview!==confirmation)return 'conflict';
          const latest=taskOperationContext(this.now());
          if(latest.day!==context.day||latest.zone!==context.zone){
            this.#restorePreview=null;
            return 'date';
          }
        };
        const restored=await this._prepareV4(plan.raw,{generation:plan.candidate.saveGeneration,day:null,legacy:preview.base.raw,recovery:true,approvalIssue});
        if(restored.ok&&this.#restorePreview===confirmation)this.#restorePreview=null;
        return restored;
      }
      const recoveryTarget=preview.emergency&&typeof preview.base.raw==='string'?{raw:preview.base.raw,capturedAt:this.now().toISOString()}:null;
      // Bound failed-attempt retention without ever evicting an older target.
      // Refuse a new write if keeping its preimage would exceed the budget.
      if(recoveryTarget&&!this.retainedRecoveries.some(target=>target.raw===recoveryTarget.raw)&&this.retainedRecoveries.length&&
        (this.retainedRecoveries.length>=8||this.retainedRecoveries.reduce((sum,target)=>sum+target.raw.length*2,0)+recoveryTarget.raw.length*2>32*1024*1024))throw error('retention-limit');
      const changed=this.status!=='ready'||plan.raw!==serializeState(this.state);
      const result=this._write(plan.raw,{recovery:preview.emergency});
      if(result.ok&&this.#restorePreview===confirmation)this.#restorePreview=null;
      if(result.ok&&preview.emergency)this.retainedRecoveries=[]; // Includes recovery of a deleted key.
      else if(recoveryTarget){
          let target=this.retainedRecoveries.find(target=>target.raw===recoveryTarget.raw);
          if(!target){target=Object.freeze({...recoveryTarget,id:'retained-'+(++this.snapshotSequence),reason:result.reason});this.retainedRecoveries.push(target);}
          if(this.protection)this.protection=Object.freeze({...this.protection,targetId:target.id});
      }
      if(result.ok&&changed){this.engagedInSession=true;result.warning=this._metadata(meta=>({...meta,engaged:true}));}
      return result;
    });
    if(result.ok)this.#restoreBackupBase=null;
    if(result.ok||['date','conflict','blocked','unverified','migration-state'].includes(result.reason)||result.reason?.startsWith('quarantine-')){
      if(this.#restorePreview===confirmation)this.#restorePreview=null;
      if(!result.ok&&!Object.hasOwn(result,'preview'))result.preview=null;
    }
    if(preview.initialRecovery&&!result.ok&&!this.protection&&this.locks?.request)await this.refresh();
    return result;
  }
  _readForQuarantine(){
    try{const reading=this._read();this._adopt(reading);return reading.raw;}
    catch{this.observation='unreadable';this.currentRawSnapshot=null;throw Object.assign(Error('保存先を読めず現在性を確認できないため、現在データの退避を停止しました。過去の保持対象は別の操作で退避してください'),{reason:'quarantine-unreadable'});}
  }
  _quarantineArtifact(target,source,currentMatch,checkedAt){
    const artifact=createQuarantine(target.raw,this.now());
    const kind=target.kind??'corrupt';
    const file=new File([artifact.file],artifact.file.name.replace('corrupt-',kind+'-'+source+'-'+target.id+'-'),{type:artifact.file.type});
    return Object.freeze({...artifact,file,source,kind,targetId:target.id,capturedAt:target.capturedAt,currentMatch,checkedAt});
  }
  quarantine(){
    // Export only the currently observed raw data, never a retained recovery target.
    const expected=this.currentRawSnapshot;
    if(!expected)throw Object.assign(Error('現在の退避対象がありません。保存先の状態を再確認してください'),{reason:'quarantine-missing'});
    const raw=this._readForQuarantine();
    if(raw!==expected.raw||this.currentRawSnapshot?.id!==expected.id)throw Object.assign(Error('退避対象と現在の保存先が変わりました。古いデータを現在のものとして出力せず停止しました。内容の状態を再確認してください'),{reason:'quarantine-conflict'});
    return this._quarantineArtifact(expected,'current',true,this.now().toISOString());
  }
  retainedQuarantine(id=this.protection?.targetId){
    const target=this.retainedRecoveries.find(target=>target.id===id);
    if(!target)throw Object.assign(Error('指定された過去の保持対象はありません'),{reason:'quarantine-missing'});
    let currentMatch=null;try{currentMatch=this._readForQuarantine()===target.raw;}catch{/* Historical bytes remain available, but currentness is unknown. */}
    return this._quarantineArtifact(target,'retained',currentMatch,this.now().toISOString());
  }
  verifyQuarantine(artifact){
    if(artifact.source==='retained'){
      if(!this.retainedRecoveries.some(target=>target.id===artifact.targetId&&target.raw===artifact.raw))throw Object.assign(Error('この保持対象は復旧完了により終了しています'),{reason:'quarantine-expired'});
      let currentMatch=null;try{currentMatch=this._readForQuarantine()===artifact.raw;}catch{/* Historical export makes no currentness claim. */}
      return {currentMatch,checkedAt:this.now().toISOString()};
    }
    if(artifact.source!=='current'||this._readForQuarantine()!==artifact.raw||this.currentRawSnapshot?.id!==artifact.targetId)throw Object.assign(Error('準備後に保存先が変わりました。古い退避ファイルの保存を停止しました。現在のデータから準備し直してください'),{reason:'quarantine-conflict'});
    return {currentMatch:true,checkedAt:this.now().toISOString()};
  }
  quarantineInfo(){
    const target=this.currentRawSnapshot;
    return target?{available:true,id:target.id,bytes:target.raw.length*2,capturedAt:target.capturedAt,observation:this.observation}:{available:false,bytes:null,capturedAt:null,observation:this.observation};
  }
  retainedQuarantineInfo(){return this.retainedRecoveries.map(target=>({id:target.id,bytes:target.raw.length*2,capturedAt:target.capturedAt,reason:target.reason}));}
  backupStatus(){
    try{const meta=parseMeta(this.storage.getItem(this.metaKey));return meta.confirmed?{kind:'confirmed',at:meta.confirmed.at}:{kind:meta.engaged===null?'unknown':'unconfirmed'};}
    catch{return {kind:'unknown'};}
  }
  async confirmBackup(snapshot){
    if(this.protection)return {ok:false,reason:'unverified',message:messages.unverified};
    // The receipt always describes this prepared file, never current data.
    const digest=await dataDigest(snapshot.data);
    if(digest!==snapshot.digest)throw Error('バックアップの識別情報を確認できません');
    return this._lock(()=>{
      if(this.protection)return {ok:false,reason:'unverified',message:messages.unverified};
      const at=this.now().getTime();
      const base=this.#backupBases.get(snapshot);
      let current=false;
      try{if(base){this._check(base);current=true;}}catch{/* The saved file still describes the prepared snapshot. */}
      if(this.upgradeV4){
        if(snapshot.purpose==='migration-source'){
          current=current&&this.canMigrate&&this.readKey===snapshot.sourceKey;
          if(current)this.#restoreBackupBase=base;
          return {ok:true,current};
        }
        current=current&&snapshot.purpose==='backup'&&this.status==='ready'&&
          this.readKey===snapshot.sourceKey&&this.state.saveGeneration===snapshot.saveGeneration;
        if(!current)return {ok:true,current:false};
      }
      const warning=this._metadata(meta=>({...meta,confirmed:{at,digest,id:snapshot.id}}));
      if(warning)return {ok:false,message:'ファイルの保存確認日時を記録できませんでした。再試行してください'};
      if(current)this.#restoreBackupBase=base;
      this.clockBack=false;this.lastWall=at;return {ok:true,current};
    });
  }
  async reminder(){
    const now=this.now().getTime();if(now<this.lastWall)this.clockBack=true;this.lastWall=Math.max(now,this.lastWall);
    let meta;try{meta=parseMeta(this.storage.getItem(this.metaKey));}catch{return {kind:'unknown'};}
    if(this.status!=='ready')return {kind:'none'};
    if(!meta.confirmed)return {kind:meta.engaged===true||this.engagedInSession?'first':meta.engaged===null?'unknown':'none'};
    if(this.clockBack||now<meta.confirmed.at)return {kind:'clock'};
    const digest=await dataDigest(this.state);
    return {kind:now-meta.confirmed.at>=BACKUP_INTERVAL&&digest!==meta.confirmed.digest?'due':'none'};
  }
}
