import {NOTIFICATIONS_ENABLED,assertBasicMutation} from './features.js';
import {validateLink,stageV3} from './notification-v3.js';
export const STORAGE_KEY = 'my-schedule.prototype.v1';
export const V4_STORAGE_KEY = 'my-schedule.prototype.v4';
export const MIN_DATE = '2000-01-01';
export const MAX_DATE = '2100-12-31';
export const MAX_EVENT_END = '2101-01-01T00:00';
export const LIMITS = Object.freeze({ items: 1000, history: 10000, excluded: 512, totalExcluded: 4096, storageChars: 2000000, eventDays: 366 });
export const STATE_VERSIONS = Object.freeze([1,2,3,4]);
export const REPEATS = Object.freeze({ none: '繰り返さない', daily: '毎日', weekly: '毎週', biweekly: '2週間ごと', monthly: '毎月', yearly: '毎年' });
export const TASK_REPEATS = Object.freeze({...REPEATS,'month-end':'毎月末'});
const DAY = 86400000;
const DAY_STEPS = {daily:1, weekly:7, biweekly:14};
const pad = n => String(n).padStart(2, '0');
const idValid = id => typeof id === 'string' && id.length > 0 && id.length <= 128;
function knownKeys(value, allowed) { if (Object.keys(value).some(key=>!allowed.includes(key))) throw Error('未対応の保存データ項目があります'); }
export const dateKey = (date = new Date()) => `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}`;
export const localDate = key => new Date(key + 'T12:00:00');
export const clampDate = key => key < MIN_DATE ? MIN_DATE : key > MAX_DATE ? MAX_DATE : key;
function realDate(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(localDate(s).getTime()) && dateKey(localDate(s)) === s; }
export const validDate = s => realDate(s) && s >= MIN_DATE && s <= MAX_DATE;
function requireDate(s) { if (!realDate(s)) throw Error('日付の形式が不正です'); }
function calendarOrdinal(s) { return Date.UTC(Number(s.slice(0,4)), Number(s.slice(5,7))-1, Number(s.slice(8,10))) / DAY; }
function calendarDate(n) { return new Date(n*DAY).toISOString().slice(0,10); }
function ordinal(s) { requireDate(s); return calendarOrdinal(s); }
export function addDays(key, n) {
  requireDate(key);
  if (!Number.isInteger(n) || Math.abs(n) > 40000) throw Error('日数が範囲外です');
  const d = localDate(key); d.setDate(d.getDate()+n); return dateKey(d);
}
export function previousLocalDate(key) {
  let day=ordinal(key)-1;
  // A skipped civil date must not normalize forward to the exclusive end.
  while(!realDate(calendarDate(day)))day--;
  return calendarDate(day);
}
export function newId(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  return Array.from(cryptoApi.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');
}
export function stamp(d) { return dateKey(d)+'T'+pad(d.getHours())+':'+pad(d.getMinutes()); }
export function validStamp(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) && realDate(s.slice(0,10)) && stamp(new Date(s)) === s; }
export function defaults(selected, now = new Date()) {
  if (!validDate(selected)) throw Error('日付は2000〜2100年で指定してください');
  const start = localDate(selected);
  if (selected === dateKey(now)) {
    start.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
    start.setTime(Math.ceil(start.getTime()/600000)*600000);
  }
  return { start: stamp(start), end: stamp(new Date(start.getTime()+3600000)) };
}
export function shiftEnd(oldStart, oldEnd, newStart) {
  if (![oldStart, oldEnd, newStart].every(validStamp)) throw Error('時刻が不正です');
  return stamp(new Date(new Date(newStart).getTime()+new Date(oldEnd).getTime()-new Date(oldStart).getTime()));
}
function checkRepeat(repeat) { if (!Object.hasOwn(REPEATS, repeat)) throw Error('繰り返しの形式が不正です'); }
function checkTaskRepeat(repeat,base) {
  if(repeat!=='month-end'){checkRepeat(repeat);return;}
  if(!validDate(base)||Number(base.slice(8))!==monthLastDay(Number(base.slice(0,4)),Number(base.slice(5,7))))
    throw Error('毎月末の期限には月末日を指定してください');
}
const monthLastDay=(year,month)=>new Date(Date.UTC(year,month,0)).getUTCDate();
function anchors(day, month) {
  if (!Number.isInteger(day) || day < 1 || day > 31 || !Number.isInteger(month) || month < 1 || month > 12) throw Error('繰り返し基準日が不正です');
}
// Recurrence indices refer to nominal calendar dates, even in a timezone
// that skipped a whole day. A null here means the series has no later slot.
function recurrenceDate(base, repeat, index, day, month, baseDay=calendarOrdinal(base)) {
  if (index < 0) return null;
  let result;
  const step = DAY_STEPS[repeat];
  if (step) result = calendarDate(baseDay + index * step);
  else if (repeat === 'none') result = index === 0 ? base : null;
  else {
    const total = Number(base.slice(0,4))*12 + Number(base.slice(5,7))-1 + (repeat === 'yearly' ? index*12 : index);
    const year = Math.floor(total/12), m = repeat === 'yearly' ? month-1 : total%12;
    if (year > 2100) return null;
    const last=monthLastDay(year,m+1);
    result = `${year}-${pad(m+1)}-${pad(repeat==='month-end'?last:Math.min(day,last))}`;
  }
  return result && result<=MAX_DATE ? result : null;
}
function indexNear(base, target, repeat) {
  const step = DAY_STEPS[repeat];
  if (step) return Math.max(0, Math.floor((calendarOrdinal(target)-calendarOrdinal(base))/step));
  if (repeat === 'monthly'||repeat==='month-end') return Math.max(0, (Number(target.slice(0,4))-Number(base.slice(0,4)))*12+Number(target.slice(5,7))-Number(base.slice(5,7)));
  if (repeat === 'yearly') return Math.max(0, Number(target.slice(0,4))-Number(base.slice(0,4)));
  return 0;
}
export function nextDate(key, repeat, anchorDay = Number(key?.slice(8)), anchorMonth = Number(key?.slice(5,7))) {
  if (!validDate(key)) throw Error('日付は2000〜2100年で指定してください');
  checkTaskRepeat(repeat,key); anchors(anchorDay, anchorMonth);
  return repeat === 'none' ? null : nextTaskSlot(key,repeat,1,anchorDay,anchorMonth);
}
function nextTaskSlot(base,repeat,index,day,month,accept=()=>true){
  const baseDay=calendarOrdinal(base);
  // A missing local date is skipped without changing the series origin.
  // recurrenceDate ends the search at the supported calendar boundary.
  for(;;index++){
    const date=recurrenceDate(base,repeat,index,day,month,baseDay);
    if(!date)return null;
    if(validDate(date)&&accept(date))return date;
  }
}
function firstOnOrAfter(t, today, completed = new Set()) {
  const day = t.anchorDay ?? Number(t.due.slice(8)), month = t.anchorMonth ?? Number(t.due.slice(5,7));
  return nextTaskSlot(t.due,t.repeat,indexNear(t.due,today,t.repeat),day,month,
    date=>date>=today&&!t.excluded.includes(date)&&!completed.has(date));
}
export function validDueTime(value){
  return typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}
export function compareTaskDeadlines(a,b){
  return a.due.localeCompare(b.due)||(a.dueTime??'24:00').localeCompare(b.dueTime??'24:00');
}
export function taskOverdue(task,now=new Date()){
  if(!task.due)return false;
  const day=dateKey(now),time=pad(now.getHours())+':'+pad(now.getMinutes());
  return task.due<day||task.due===day&&task.dueTime!==undefined&&(task.dueTime<time||task.dueTime===time&&(now.getSeconds()>0||now.getMilliseconds()>0));
}
function updateDueTime(task,dueTime){
  if(dueTime===undefined)delete task.dueTime;
  else task.dueTime=dueTime;
}
export function validateItem(x) {
  if (!x || !idValid(x.id) || typeof x.title !== 'string' || !x.title.trim() || x.title.length > 160) throw Error('名称を1〜160文字で入力してください');
  knownKeys(x,['id','title','type','start','end','allDay','due','dueTime','pinned','repeat','excluded','anchorDay','anchorMonth','seriesId','eventSeriesId','exceptionDate','notification']);
  if ([x.start,x.end].some(value=>value!==undefined&&(typeof value!=='string'||value.length>16))) throw Error('日時の形式が不正です');
  if ((x.due!==undefined&&x.due!==null&&!validDate(x.due)) || (x.pinned!==undefined&&typeof x.pinned!=='boolean') || (x.allDay!==undefined&&typeof x.allDay!=='boolean')) throw Error('項目の補助データが不正です');
  if (!['event','task'].includes(x.type)) throw Error('項目の形式が不正です');
  if(Object.hasOwn(x,'dueTime')&&(x.type!=='task'||!validDate(x.due)||!validDueTime(x.dueTime)))throw Error('期限時刻は期限日と24時間表記の時分を指定してください');
  if(x.type==='task')checkTaskRepeat(x.repeat,x.due);else checkRepeat(x.repeat);
  if (!Array.isArray(x.excluded) || x.excluded.length > LIMITS.excluded || x.excluded.some(d=>!validDate(d)) || new Set(x.excluded).size !== x.excluded.length) throw Error('除外日が不正または多すぎます');
  if (x.type === 'event') {
    if (!validStamp(x.start) || !validDate(x.start.slice(0,10)) || !validStamp(x.end) || x.end > MAX_EVENT_END || x.end <= x.start || typeof x.allDay !== 'boolean') throw Error('開始・終了日時を2000〜2100年の範囲で指定してください');
    if (new Date(x.end)-new Date(x.start) > LIMITS.eventDays*DAY) throw Error('予定は最大366日間です');
    if (x.allDay && (x.start.slice(11) !== '00:00' || x.end.slice(11) !== '00:00')) throw Error('終日予定の時刻が不正です');
  } else {
    if (x.due !== null && !validDate(x.due)) throw Error('期限は2000〜2100年で指定してください');
    if (x.repeat !== 'none' && !x.due) throw Error('繰り返しタスクには初回期限が必要です');
    if (typeof x.pinned !== 'boolean') throw Error('ピン留めの形式が不正です');
  }
  if (x.anchorDay !== undefined || x.anchorMonth !== undefined) anchors(x.anchorDay ?? 1, x.anchorMonth ?? 1);
  if (x.seriesId !== undefined && !idValid(x.seriesId)) throw Error('シリーズIDが不正です');
  if (x.eventSeriesId !== undefined && (x.type !== 'event' || !idValid(x.eventSeriesId))) throw Error('予定シリーズIDが不正です');
  if (x.exceptionDate !== undefined && (x.type !== 'event' || !validDate(x.exceptionDate) || !x.eventSeriesId || x.eventSeriesId === x.id || x.repeat !== 'none')) throw Error('例外予定の関連付けが不正です');
  if (x.eventSeriesId !== undefined && x.eventSeriesId !== x.id && x.exceptionDate === undefined) throw Error('例外予定の元の日付が必要です');
  if(Object.hasOwn(x,'notification')){
    if(x.type!=='event'||x.repeat!=='none'||x.eventSeriesId!==undefined||x.exceptionDate!==undefined)throw Error('通知設定は通常予定だけに対応します');
    validateNotification(x.notification);
  }
  return x;
}
export function validateNotification(value){
  if(!value||Array.isArray(value)||Object.keys(value).sort().join(',')!=='enabled,notifyAt'||typeof value.enabled!=='boolean')throw Error('通知設定の形式が不正です');
  if(!value.enabled){if(value.notifyAt!==null)throw Error('通知なしの日時は空にしてください');return value;}
  if(typeof value.notifyAt!=='string'||!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(value.notifyAt))throw Error('通知日時が不正です');
  const date=new Date(value.notifyAt);
  if(!Number.isFinite(date.getTime())||date.toISOString()!==value.notifyAt)throw Error('通知日時が不正です');
  return value;
}
export function notificationSettings(item){return item.notification===undefined?{enabled:false,notifyAt:null}:{...validateNotification(item.notification)};}
export function notificationFromLocal(enabled,value,previous,now=new Date()){
  if(typeof enabled!=='boolean')throw Error('通知の有無を確認してください');
  if(!enabled)return {enabled:false,notifyAt:null};
  if(typeof value!=='string'||!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))throw Error('通知日時を指定してください');
  const date=new Date(value);
  if(!Number.isFinite(date.getTime())||stamp(date)!==value)throw Error('通知日時が不正です');
  const result=validateNotification({enabled:true,notifyAt:date.toISOString()});
  if(!Number.isFinite(now.getTime())||(date<=now&&previous?.notifyAt!==result.notifyAt))throw Error('通知日時は未来を指定してください');
  return result;
}
export function validateState(s) {
  if (!s || !STATE_VERSIONS.includes(s.version) || !Array.isArray(s.items) || !Array.isArray(s.history) || s.items.length > LIMITS.items || s.history.length > LIMITS.history) throw Error('保存形式が不正、または保存件数の上限です');
  const fields=['version','items','history'];
  if(s.version>=3)fields.push('notificationLink');
  if(s.version===4)fields.push('saveGeneration','saveRevision','taskSeries');
  knownKeys(s,fields);
  if(s.version===3||Object.hasOwn(s,'notificationLink'))validateLink(s.notificationLink);
  if(s.version<4&&(s.items.some(item=>item?.repeat==='month-end')||s.history.some(entry=>entry?.task?.repeat==='month-end')))
    throw Error('毎月末のタスクには保存形式v4が必要です');
  if(s.version<4&&(s.items.some(item=>item&&Object.hasOwn(item,'dueTime'))||s.history.some(entry=>entry?.task&&Object.hasOwn(entry.task,'dueTime'))))
    throw Error('期限時刻には保存形式v4が必要です');
  s.items.forEach(validateItem);

  if(s.version===1&&s.items.some(item=>Object.hasOwn(item,'notification')))throw Error('通知設定には保存形式v2が必要です');
  if (new Set(s.items.map(x=>x.id)).size !== s.items.length) throw Error('IDが重複しています');
  const byId=new Map(s.items.map(item=>[item.id,item])), slots=new Set();
  for(const item of s.items) if(item.exceptionDate!==undefined){
    const parent=byId.get(item.eventSeriesId), slot=JSON.stringify([item.eventSeriesId,item.exceptionDate]);
    if(!parent||parent.type!=='event'||parent.exceptionDate!==undefined||(parent.eventSeriesId||parent.id)!==item.eventSeriesId)throw Error('例外予定の元シリーズが見つかりません');
    if(!parent.excluded.includes(item.exceptionDate)||slots.has(slot))throw Error('例外予定の対象回が不正または重複しています');
    slots.add(slot);
  }
  const series = s.items.filter(x=>x.type==='task' && x.repeat!=='none').map(x=>x.seriesId||x.id);
  if (new Set(series).size !== series.length) throw Error('未完了の繰り返しタスクが重複しています');
  let exclusions = s.items.reduce((sum,x)=>sum+x.excluded.length,0);
  const ids = new Set();
  for (const h of s.history) {
    if (!h || !idValid(h.id) || ids.has(h.id) || typeof h.title !== 'string' || !h.title.trim() || h.title.length > 160 || typeof h.completedAt !== 'string' || h.completedAt.length > 32 || !Number.isFinite(Date.parse(h.completedAt)) || (h.due !== null && !validDate(h.due))) throw Error('完了履歴が不正です');
    ids.add(h.id);
    const fields=['id','title','due','completedAt','sourceId','seriesId','task','restoredAt'];
    if(s.version===4)fields.push('occurrence','restoredItemId','ruleGeneration');
    knownKeys(h,fields);
    if(h.task===undefined&&(h.sourceId!==undefined||h.seriesId!==undefined||h.restoredAt!==undefined))throw Error('履歴の復元情報が不足しています');
    if (h.task !== undefined) {
      validateItem(h.task);
      if (h.task.type !== 'task' || h.title !== h.task.title || h.due !== h.task.due || h.sourceId !== h.task.id || h.seriesId !== (h.task.seriesId||h.task.id)) throw Error('復元情報が一致しません');
      exclusions += h.task.excluded.length;
    }
    if (h.restoredAt !== undefined && (typeof h.restoredAt !== 'string' || h.restoredAt.length > 32 || !Number.isFinite(Date.parse(h.restoredAt)))) throw Error('復元履歴が不正です');
  }
  if(s.version===4)exclusions+=validateTaskSeries(s,byId);
  if (exclusions > LIMITS.totalExcluded) throw Error('繰り返しの除外データが多すぎます');
  return s;
}
function record(value,fields){
  return value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key));
}
const validSlot=slot=>Number.isSafeInteger(slot)&&slot>=0&&slot<=calendarOrdinal(MAX_DATE)-calendarOrdinal(MIN_DATE);
const taskRuleAt=(rules,slot)=>rules.findLast(rule=>rule.fromSlot<=slot);
function validateTaskSeries(state,items){
  const invalid=()=>{throw Error('繰り返しタスクの発生回・関連情報が不正です');};
  if(!idValid(state.saveGeneration)||!idValid(state.saveRevision)||!Array.isArray(state.taskSeries)||state.taskSeries.length>LIMITS.items)invalid();
  const activeSeries=new Map(state.items.filter(item=>item.type==='task'&&item.repeat!=='none').map(item=>[item.seriesId||item.id,item.id]));
  const completedDetached=new Set(state.history.filter(h=>h.task?.repeat==='none').map(h=>h.sourceId));
  const series=new Map(),detached=new Set(),restored=new Set(),exhaustedIds=new Set();
  let size=0;
  for(const entry of state.taskSeries){
    const fields=['seriesId','itemId','currentSlot','rules','exceptions'];
    const hasRetiredRules=entry&&Object.hasOwn(entry,'retiredRules');
    if(hasRetiredRules)fields.push('retiredRules');
    if(entry&&Object.hasOwn(entry,'exhaustedTask'))fields.push('exhaustedTask');
    if(!record(entry,fields)||!idValid(entry.seriesId)||series.has(entry.seriesId)||
      !Array.isArray(entry.rules)||!entry.rules.length||!Array.isArray(entry.exceptions)||
      hasRetiredRules&&!Array.isArray(entry.retiredRules))invalid();
    const retiredRules=entry.retiredRules??[];
    const ruleAndExceptionCount=entry.rules.length+retiredRules.length+entry.exceptions.length;
    if(ruleAndExceptionCount>LIMITS.excluded)invalid();
    size+=ruleAndExceptionCount;
    if(size>LIMITS.totalExcluded)invalid();
    const item=items.get(entry.itemId),generations=new Map(),retiredGenerations=new Map();
    const dateForRule=(rule,slot)=>recurrenceDate(rule.base,rule.repeat,slot-rule.fromSlot,rule.anchorDay,rule.anchorMonth);
    const validateRule=rule=>{
      if(!record(rule,['fromSlot','base','repeat','anchorDay','anchorMonth','generation'])||!validSlot(rule.fromSlot)||
        !validDate(rule.base)||!Object.hasOwn(TASK_REPEATS,rule.repeat)||rule.repeat==='none'||!idValid(rule.generation)||
        generations.has(rule.generation)||retiredGenerations.has(rule.generation))invalid();
      anchors(rule.anchorDay,rule.anchorMonth);
      if(dateForRule(rule,rule.fromSlot)!==rule.base)invalid();
    };
    let previousRule=null;
    for(const rule of entry.rules){
      validateRule(rule);
      if(previousRule){
        if(rule.fromSlot<=previousRule.fromSlot)invalid();
        const lastDate=dateForRule(previousRule,rule.fromSlot-1);
        if(!lastDate||lastDate>=rule.base)invalid();
      }
      generations.set(rule.generation,rule);
      previousRule=rule;
    }
    // Retired generations only establish provenance for original deadlines.
    for(const rule of retiredRules){
      validateRule(rule);
      retiredGenerations.set(rule.generation,rule);
    }
    const ruleAt=slot=>taskRuleAt(entry.rules,slot);
    const slotDate=slot=>{
      if(!validSlot(slot))invalid();
      const rule=ruleAt(slot),date=rule&&dateForRule(rule,slot);
      if(!validDate(date))invalid();
      return date;
    };
    if(entry.itemId===null){
      if(entry.currentSlot!==null||activeSeries.has(entry.seriesId))invalid();
    }else if(!item||item.type!=='task'||item.repeat==='none'||(item.seriesId||item.id)!==entry.seriesId||
      slotDate(entry.currentSlot)!==item.due||item.excluded.includes(item.due)||
      ruleAt(entry.currentSlot).repeat!==item.repeat)invalid();
    if(Object.hasOwn(entry,'exhaustedTask')){
      const task=entry.exhaustedTask;
      validateItem(task);
      if(entry.itemId!==null||task.type!=='task'||task.repeat==='none'||(task.seriesId||task.id)!==entry.seriesId||
        items.has(task.id)||exhaustedIds.has(task.id)||!entry.rules.some(rule=>{
          const slot=rule.fromSlot+indexNear(rule.base,task.due,rule.repeat);
          return ruleAt(slot)===rule&&rule.repeat===task.repeat&&dateForRule(rule,slot)===task.due;
        }))invalid();
      exhaustedIds.add(task.id);
    }
    const occupied=new Set();
    for(const exception of entry.exceptions){
      const fields=['slotNo','kind','originalDue','taskId'];
      const hasOriginalRule=exception&&Object.hasOwn(exception,'originalRuleGeneration');
      if(hasOriginalRule)fields.push('originalRuleGeneration');
      if(exception&&Object.hasOwn(exception,'detachedState'))fields.push('detachedState');
      if(!record(exception,fields)||!['deleted','detached'].includes(exception.kind)||
        occupied.has(exception.slotNo)||exception.slotNo===entry.currentSlot||!validDate(exception.originalDue))invalid();
      const effectiveDate=slotDate(exception.slotNo);
      if(hasOriginalRule){
        const originalRule=retiredGenerations.get(exception.originalRuleGeneration)??generations.get(exception.originalRuleGeneration);
        if(!originalRule||dateForRule(originalRule,exception.slotNo)!==exception.originalDue)invalid();
      }else if(effectiveDate!==exception.originalDue)invalid();
      if(exception.taskId!==null){
        const target=items.get(exception.taskId);
        if(exception.kind!=='detached'||!idValid(exception.taskId)||detached.has(exception.taskId))invalid();
        if(Object.hasOwn(exception,'detachedState')){
          if(target||!['deleted','completed'].includes(exception.detachedState)||
            (exception.detachedState==='completed')!==completedDetached.has(exception.taskId))invalid();
        }else if(!target||target.type!=='task'||target.repeat!=='none')invalid();
        detached.add(exception.taskId);
      }else if(Object.hasOwn(exception,'detachedState'))invalid();
      occupied.add(exception.slotNo);
    }
    series.set(entry.seriesId,{entry,slotDate,occupied,ruleDate(generation,slot){
      const rule=generations.get(generation)??retiredGenerations.get(generation);
      return rule?{due:dateForRule(rule,slot),repeat:rule.repeat}:null;
    }});
  }
  for(const history of state.history){
    const hasGeneration=Object.hasOwn(history,'ruleGeneration');
    if(hasGeneration&&!Object.hasOwn(history,'occurrence'))invalid();
    if(Object.hasOwn(history,'occurrence')){
      const ref=history.occurrence,seriesEntry=series.get(ref?.seriesId);
      if(!record(ref,['seriesId','slotNo'])||!seriesEntry||ref.seriesId!==history.seriesId||
        !validSlot(ref.slotNo)||!history.task||history.task.repeat==='none'||
        seriesEntry.entry.currentSlot===ref.slotNo||seriesEntry.occupied.has(ref.slotNo)||
        Object.hasOwn(history,'restoredAt')!==Object.hasOwn(history,'restoredItemId'))invalid();
      if(hasGeneration){
        const rule=seriesEntry.ruleDate(history.ruleGeneration,ref.slotNo);
        if(!rule||rule.due!==history.due||rule.repeat!==history.task.repeat)invalid();
      }else if(seriesEntry.slotDate(ref.slotNo)!==history.due)invalid();
      seriesEntry.occupied.add(ref.slotNo);
    }
    if(Object.hasOwn(history,'restoredItemId')){
      const id=history.restoredItemId,target=items.get(id);
      if(!history.task||!history.restoredAt||!idValid(id)||id===history.sourceId||restored.has(id)||detached.has(id)||
        target&&(target.type!=='task'||target.repeat!=='none'))invalid();
      restored.add(id);
    }
  }
  return size;
}
function validateNotificationState(s){
  for(const record of s.notificationLink?.records??[]){
    const item=s.items.find(item=>item.id===record.itemId),d=record.desired;
    if(d.enabled&&(!item||item.type!=='event'||item.repeat!=='none'||!item.notification?.enabled||item.title!==d.title||item.notification.notifyAt!==d.notifyAt)||!d.enabled&&item?.notification?.enabled)throw Error('通知希望と予定が一致しません');
  }
  return s;
}
export function parseState(raw) {
  if (typeof raw !== 'string') throw Error('保存文字列を確認できません');
  if (raw.length > LIMITS.storageChars) throw Object.assign(Error('保存データが大きすぎるため形式を確認できません'),{code:'state-size'});
  const data=JSON.parse(raw);
  if(Number.isSafeInteger(data?.version)&&data.version>4)throw Object.assign(Error('この保存形式は現在のアプリでは未対応です'),{code:'unsupported-version'});
  return validateNotificationState(validateState(data));
}
export function serializeState(state) {
  validateNotificationState(validateState(state));
  const raw = JSON.stringify(state);
  if (raw.length > LIMITS.storageChars) throw Error('保存容量の上限です。データは変更していません');
  return raw;
}
export function upgradeStateToV4(state,generation){
  const original=serializeState(state),draft=JSON.parse(original);
  draft.saveGeneration=generation;
  draft.saveRevision=generation;
  if(draft.version!==4){
    draft.taskSeries=[];
    draft.version=4;
    const {saveGeneration,saveRevision,taskSeries,...legacy}=draft;
    legacy.version=state.version;
    if(serializeState(legacy)!==original)throw Error('移行前後の保存内容が一致しません');
  }
  return parseState(serializeState(draft));
}
const taskRulesByGeneration=entry=>new Map([...entry.rules,...(entry.retiredRules??[])].map(rule=>[rule.generation,rule]));
// A valid saved series may contain an unresolved mapping from an earlier v4 candidate.
export function taskRuleMappingConflicts(state){
  const conflicts=new Map();
  for(const entry of state.taskSeries??[]){
    if(!entry.exceptions.length)continue;
    const originals=taskRulesByGeneration(entry);
    const slots=[];
    for(const {slotNo,originalRuleGeneration} of entry.exceptions){
      const original=originals.get(originalRuleGeneration);
      const effective=taskRuleAt(entry.rules,slotNo);
      if(original&&original.repeat!==effective.repeat)slots.push(slotNo);
    }
    if(slots.length)conflicts.set(entry.seriesId,slots);
  }
  return conflicts;
}
function taskRuleMappingError(seriesId,slotNo){
  return Object.assign(Error(`系列「${seriesId}」の発生回 ${slotNo} は、周期変更後の対応先を確認してください`),
    {code:'task-rule-mapping',seriesId,slotNo});
}
export function assertTaskRuleMappings(candidate,previous,seriesScope){
  validateState(candidate);
  for(const [seriesId,[slotNo]] of taskRuleMappingConflicts(candidate)){
    if(seriesScope!==undefined&&seriesId!==seriesScope)continue;
    throw taskRuleMappingError(seriesId,slotNo);
  }
  if(!previous)return;
  const nextSeries=new Map(candidate.taskSeries?.map(entry=>[entry.seriesId,entry]));
  for(const prior of previous.taskSeries??[]){
    if(!prior.exceptions.length||seriesScope!==undefined&&prior.seriesId!==seriesScope)continue;
    const {seriesId}=prior,next=nextSeries.get(seriesId);
    if(!next)throw taskRuleMappingError(seriesId,prior.exceptions[0].slotNo);
    if(JSON.stringify(prior.rules)===JSON.stringify(next.rules)&&
      JSON.stringify(prior.retiredRules)===JSON.stringify(next.retiredRules))continue;
    const nextExceptions=new Map(next.exceptions.map(exception=>[exception.slotNo,exception]));
    const previousRules=taskRulesByGeneration(prior),nextRules=taskRulesByGeneration(next);
    for(const old of prior.exceptions){
      const {slotNo}=old,exception=nextExceptions.get(slotNo);
      if(!exception||exception.kind!==old.kind||exception.taskId!==old.taskId||exception.originalDue!==old.originalDue)
        throw taskRuleMappingError(seriesId,slotNo);
      const oldEffective=taskRuleAt(prior.rules,slotNo),effective=taskRuleAt(next.rules,slotNo);
      const generation=exception.originalRuleGeneration;
      // An omitted generation can only be supplied from the rule proven by the old slot.
      const original=previousRules.get(old.originalRuleGeneration??oldEffective.generation);
      const retained=nextRules.get(generation);
      const preserved=old.originalRuleGeneration===undefined&&generation===undefined||
        retained&&generation===original.generation&&Object.keys(original).every(key=>retained[key]===original[key]);
      if(oldEffective.repeat!==effective.repeat||!preserved)
        throw taskRuleMappingError(seriesId,slotNo);
    }
  }
}
export function assertV4Mutation(before,after){
  if(before.version!==4&&after.version!==4)return;
  const fail=()=>{throw Error('保存世代または発生回に関係するデータはこの段階の通常編集では変更できません');};
  if(before.version!==after.version||before.saveGeneration!==after.saveGeneration||before.saveRevision!==after.saveRevision)fail();
  if(JSON.stringify(before.taskSeries)!==JSON.stringify(after.taskSeries)){
    assertTaskRuleMappings(after,before);
    fail();
  }
  const seriesIds=new Set(before.taskSeries.map(entry=>entry.seriesId));
  const itemIds=new Set(before.taskSeries.flatMap(entry=>[entry.itemId,...entry.exceptions.map(exception=>exception.taskId)]));
  const protectedItem=item=>itemIds.has(item.id)||item.type==='task'&&item.repeat!=='none'&&seriesIds.has(item.seriesId||item.id);
  const protectedHistory=history=>seriesIds.has(history.seriesId)||itemIds.has(history.sourceId)||Object.hasOwn(history,'restoredItemId');
  if(JSON.stringify(before.items.filter(protectedItem))!==JSON.stringify(after.items.filter(protectedItem))||
    JSON.stringify(before.history.filter(protectedHistory))!==JSON.stringify(after.history.filter(protectedHistory)))fail();
}
function retainsCompletion(history){
  // The legacy in-series undo and the independent v4 undo have different effects.
  return !history.restoredAt||history.restoredItemId!==undefined;
}
function completedTaskDates(state) {
  const completed=new Map();
  for(const h of state.history) if(h.task&&h.task.repeat!=='none'&&retainsCompletion(h)){
    if(!completed.has(h.seriesId))completed.set(h.seriesId,new Set());
    completed.get(h.seriesId).add(h.due);
  }
  return completed;
}
// Old completion dates remain unresolved. Consumers must not assign them to a slot by date.
export function legacyOccurrenceConflicts(state){
  const tracked=new Set(state.taskSeries?.map(entry=>entry.seriesId));
  const dates=new Map();
  if(!tracked.size)return dates;
  for(const h of state.history){
    if(!h.occurrence&&h.task&&h.task.repeat!=='none'&&retainsCompletion(h)&&tracked.has(h.seriesId)){
      if(!dates.has(h.seriesId))dates.set(h.seriesId,new Set());
      dates.get(h.seriesId).add(h.due);
    }
  }
  return dates;
}
export function taskRecurrences(state, today = dateKey()) {
  const results = new Map();
  if (!validDate(today)) return results;
  const completed = completedTaskDates(state);
  const tracked=new Set(state.taskSeries?.map(entry=>entry.itemId));
  const conflicts=legacyOccurrenceConflicts(state);
  const mappingConflicts=taskRuleMappingConflicts(state);
  for (const t of state.items) if (t.type === 'task' && t.repeat !== 'none') {
    const seriesId=t.seriesId||t.id;
    if(tracked.has(t.id)){
      const legacyConflict=conflicts.get(seriesId)?.has(t.due);
      const ruleMappingSlots=mappingConflicts.get(seriesId);
      if(legacyConflict||ruleMappingSlots)results.set(t.id,{blocked:true,legacyConflict,ruleMappingSlots});
      continue;
    }
    const dates = completed.get(seriesId);
    results.set(t.id, {
      due: firstOnOrAfter(t, today, dates),
      blocked: t.excluded.includes(t.due) || dates?.has(t.due) === true,
    });
  }
  return results;
}
export function* virtualTaskOccurrences(state,first,last,onlySeries,enabledDays) {
  if(!validDate(first)||!validDate(last)||first>last)throw Error('発生回の表示範囲が不正です');
  if(state.version!==4)return;
  const trackedIds=new Set(state.taskSeries.map(entry=>entry.seriesId));
  const planned=[...state.taskSeries];
  for(const item of state.items){
    const seriesId=item.seriesId||item.id;
    if(item.type!=='task'||item.repeat==='none'||trackedIds.has(seriesId)||onlySeries!==undefined&&onlySeries!==seriesId)continue;
    const draft=currentTaskSeries(item,null);
    if(draft)planned.push(draft);
  }
  if(!planned.length)return;
  const items=new Map(state.items.map(item=>[item.id,item]));
  const consumed=new Map();
  for(const {occurrence} of state.history){
    if(!occurrence)continue;
    if(!consumed.has(occurrence.seriesId))consumed.set(occurrence.seriesId,new Set());
    consumed.get(occurrence.seriesId).add(occurrence.slotNo);
  }
  const legacy=legacyOccurrenceConflicts({...state,taskSeries:planned}),mappings=taskRuleMappingConflicts(state);
  for(const {seriesId,itemId,currentSlot,rules,exceptions} of planned){
    if(itemId===null||onlySeries!==undefined&&onlySeries!==seriesId)continue;
    const item=items.get(itemId),excluded=new Set(item.excluded);
    const exceptionsBySlot=new Set(exceptions.map(exception=>exception.slotNo));
    const historyBySlot=consumed.get(seriesId),legacyDates=legacy.get(seriesId);
    const blocked=mappings.has(seriesId)||legacyDates?.has(item.due)===true;
    for(const [index,rule] of rules.entries()){
      const end=rules[index+1]?.fromSlot??Infinity;
      const start=Math.max(currentSlot+1,rule.fromSlot+indexNear(rule.base,first,rule.repeat));
      const baseDay=calendarOrdinal(rule.base);
      for(let slotNo=start;slotNo<end;slotNo++){
        const due=recurrenceDate(rule.base,rule.repeat,slotNo-rule.fromSlot,rule.anchorDay,rule.anchorMonth,baseDay);
        if(due===null||due>last)break;
        if(due<first||!(enabledDays?enabledDays.has(due):validDate(due))||excluded.has(due)||exceptionsBySlot.has(slotNo)||historyBySlot?.has(slotNo))continue;
        yield {seriesId,itemId,slotNo,due,ruleGeneration:rule.generation,blocked:blocked||legacyDates?.has(due)===true};
      }
    }
  }
}
function occurrenceAt(series,slotNo){
  if(!validSlot(slotNo))return null;
  const rule=taskRuleAt(series.rules,slotNo);
  const due=rule&&recurrenceDate(rule.base,rule.repeat,slotNo-rule.fromSlot,rule.anchorDay,rule.anchorMonth);
  return validDate(due)?{due,rule}:null;
}
export function taskOccurrenceDate(series,slotNo){return occurrenceAt(series,slotNo)?.due??null;}
export function taskOccurrenceHorizon(due){
  if(!validDate(due))throw Error('現行回の期限が不正です');
  const [year,month,day]=due.split('-').map(Number);
  const end=new Date(Date.UTC(year,month+2,1));
  const targetYear=end.getUTCFullYear(),targetMonth=end.getUTCMonth()+1;
  const limit=clampDate(`${targetYear}-${pad(targetMonth)}-${pad(Math.min(day,monthLastDay(targetYear,targetMonth)))}`);
  let last=calendarOrdinal(limit);
  while(!validDate(calendarDate(last)))last--;
  return calendarDate(last);
}
function setTaskOccurrence(state,series,task,occurrence){
  if(!occurrence){
    state.items=state.items.filter(item=>item.id!==task.id);
    series.exhaustedTask=task;
    series.itemId=null;
    series.currentSlot=null;
    return;
  }
  if(series.itemId===null)state.items.push(task);
  delete series.exhaustedTask;
  series.itemId=task.id;
  series.currentSlot=occurrence.slotNo;
  task.due=occurrence.due;
  task.repeat=occurrence.rule.repeat;
  task.anchorDay=occurrence.rule.anchorDay;
  task.anchorMonth=occurrence.rule.anchorMonth;
}
const taskOccurrenceConflict='旧完了履歴または規則との対応を確認してください';
function checkTaskSuccessor(series,next){
  if(next.blocked)return {kind:'blocked',message:taskOccurrenceConflict};
  if(!validSlot(next.slotNo))
    return {kind:'blocked',message:'後続回の発生番号が保存上限を超えるため、系列の繰り越しを停止しています'};
  const occurrence=occurrenceAt(series,next.slotNo);
  if(!occurrence||occurrence.due!==next.due||occurrence.rule.generation!==next.ruleGeneration)
    return {kind:'blocked',message:taskOccurrenceConflict};
  return {kind:'next',occurrence:{...next,rule:occurrence.rule}};
}
function findTaskSuccessor(state,series,task,first,{includeElapsed=false}={}){
  if(legacyOccurrenceConflicts(state).get(series.seriesId)?.has(task.due)||taskRuleMappingConflicts(state).has(series.seriesId))
    return {kind:'blocked',message:taskOccurrenceConflict};
  const next=virtualTaskOccurrences(state,first,MAX_DATE,series.seriesId).next().value;
  if(next)return checkTaskSuccessor(series,next);
  let successor={kind:'final'};
  if(includeElapsed&&task.due<first){
    // At the range limit even the last remaining successor may be overdue.
    for(const occurrence of virtualTaskOccurrences(state,task.due,first,series.seriesId)){
      successor=checkTaskSuccessor(series,occurrence);
      if(successor.kind==='blocked')break;
    }
  }
  return successor;
}
function advanceTaskOccurrence(state,series,task,first,{rollover=false}={}){
  const successor=findTaskSuccessor(state,series,task,first,{includeElapsed:rollover});
  if(successor.kind==='blocked'){
    if(!rollover)throw Error(successor.message);
    return;
  }
  if(successor.kind==='next'||!rollover)setTaskOccurrence(state,series,task,successor.occurrence);
}
function taskOccurrenceTarget(state,command){
  let series=state.taskSeries.find(entry=>entry.seriesId===command.seriesId);
  if(!series){
    const legacy=state.items.find(item=>item.type==='task'&&item.repeat!=='none'&&(item.seriesId||item.id)===command.seriesId);
    if(legacy)series=trackCurrentTask(state,legacy);
  }
  const task=series&&(state.items.find(item=>item.id===series.itemId)??series.exhaustedTask);
  const occurrence=series&&occurrenceAt(series,command.slotNo);
  if(!task||!occurrence||occurrence.due!==command.due)throw Error('対象の発生回を確認できません');
  const old=legacyOccurrenceConflicts(state).get(series.seriesId);
  if(old?.has(task.due)||old?.has(occurrence.due)||taskRuleMappingConflicts(state).has(series.seriesId))
    throw Error(taskOccurrenceConflict);
  return {series,task,occurrence};
}
export function taskOperationContext(now=new Date()){
  return {day:dateKey(now),zone:new Intl.DateTimeFormat().resolvedOptions().timeZone};
}
function detachedTaskException(state,id){
  return state.taskSeries.flatMap(series=>series.exceptions).find(exception=>exception.kind==='detached'&&exception.taskId===id);
}
function checkTaskDuplicate(state,title,due,currentId,origin,decision){
  const items=new Map(state.items.map(item=>[item.id,item]));
  const seriesById=new Map(state.taskSeries.map(series=>[series.seriesId,series]));
  const detached=new Map();
  for(const series of state.taskSeries)for(const exception of series.exceptions){
    if(exception.taskId!==null)detached.set(exception.taskId,{seriesId:series.seriesId,slotNo:exception.slotNo,
      title:(items.get(series.itemId)??series.exhaustedTask)?.title,due:exception.originalDue});
  }
  const duplicates=state.items.filter(item=>item.id!==currentId&&item.type==='task'&&item.title===title&&item.due===due)
    .map(item=>{
      if(item.repeat==='none'){
        const origin=detached.get(item.id);
        return {kind:origin?'detached':'task',title,due,...(item.dueTime?{dueTime:item.dueTime}:{}),itemId:item.id,origin};
      }
      const seriesId=item.seriesId||item.id;
      return {kind:'current',title,due,...(item.dueTime?{dueTime:item.dueTime}:{}),seriesId,slotNo:seriesById.get(seriesId)?.currentSlot??0};
    });
  for(const {seriesId,itemId,slotNo} of virtualTaskOccurrences(state,due,due)){
    const item=items.get(itemId);
    if((seriesId!==origin?.seriesId||slotNo!==origin?.slotNo)&&item.title===title)
      duplicates.push({kind:'virtual',title,due,...(item.dueTime?{dueTime:item.dueTime}:{}),seriesId,slotNo});
  }
  if(decision?.remove){
    const selected=duplicates.find(target=>target.due===decision.remove.due&&target.seriesId===decision.remove.seriesId&&
      target.slotNo===decision.remove.slotNo&&target.itemId===decision.remove.itemId);
    if(!selected)throw Error('削除する重複タスクを確認できません。重複を確認し直してください');
    return selected;
  }
  if(duplicates.length&&decision!=='keep'){
    throw Object.assign(Error('同じ名称・期限のタスクがあります。重複を確認してください'),{code:'task-duplicate',duplicates});
  }
}
function removeTaskDuplicate(state,selected,now){
  if(!selected)return;
  if(selected.seriesId){
    const {seriesId,slotNo,due}=selected;
    applyTaskOccurrenceOperation(state,{kind:'omit',seriesId,slotNo,due},now);
    return;
  }
  const exception=detachedTaskException(state,selected.itemId);
  if(exception)exception.detachedState='deleted';
  state.items=state.items.filter(item=>item.id!==selected.itemId);
}
function newTaskRule(task,fromSlot,generation=newId()){
  return {fromSlot,base:task.due,repeat:task.repeat,anchorDay:task.anchorDay??Number(task.due.slice(8)),
    anchorMonth:task.anchorMonth??Number(task.due.slice(5,7)),generation};
}
function currentTaskSeries(task,generation){
  const seriesId=task.seriesId||task.id;
  const series={seriesId,itemId:task.id,currentSlot:0,rules:[newTaskRule(task,0,generation)],exceptions:[]};
  return task.excluded.includes(task.due)||occurrenceAt(series,0)?.due!==task.due?null:series;
}
function trackCurrentTask(state,task){
  const seriesId=task.seriesId||task.id;
  const existing=state.taskSeries.find(entry=>entry.seriesId===seriesId);
  if(existing)return existing.itemId===task.id?existing:null;
  const series=currentTaskSeries(task,newId());
  if(series)state.taskSeries.push(series);
  return series;
}
export function rollTrackedTasks(state,day,{trackLegacy=false}={}){
  if(state.version!==4)return;
  if(!validDate(day))throw Error('日付が範囲外です');
  const tracked=new Map(state.taskSeries.map(entry=>[entry.itemId,entry]));
  for(const task of state.items){
    if(task.type!=='task'||task.repeat==='none')continue;
    const series=tracked.get(task.id)??(trackLegacy?trackCurrentTask(state,task):null);
    if(series&&task.due<day)advanceTaskOccurrence(state,series,task,day,{rollover:true});
  }
}
function undoTaskCompletion(state,historyId,now){
  const entry=state.history.find(row=>row.id===historyId);
  if(!entry?.task||entry.restoredAt)throw Error('この履歴は復元済み、または元タスクの情報を確認できません');
  const current=state.items.find(item=>item.repeat!=='none'&&(item.seriesId||item.id)===entry.seriesId);
  if(current&&taskRecurrences(state,dateKey(now)).get(current.id)?.blocked)
    throw Error('現行回と完了履歴の対応を確認してください');
  const restored={...structuredClone(entry.task),id:newId(),repeat:'none',excluded:[]};
  delete restored.seriesId;
  state.items.push(restored);
  entry.restoredAt=now.toISOString();
  entry.restoredItemId=restored.id;
}
function completeTaskOccurrence(state,command,now){
  const task=state.items.find(item=>item.id===command.itemId&&item.type==='task');
  if(!task||task.due!==command.due)throw Error('現在の未完了タスクを確認してください');
  const entry={id:newId(),title:task.title,due:task.due,completedAt:now.toISOString(),sourceId:task.id,
    seriesId:task.seriesId||task.id,task:structuredClone(task)};
  if(task.repeat==='none'){
    if(command.slotNo!==undefined)throw Error('対象のタスクを確認してください');
    const detached=detachedTaskException(state,task.id);
    if(detached)detached.detachedState='completed';
    state.items=state.items.filter(item=>item!==task);
    state.history.push(entry);
    return;
  }
  const series=trackCurrentTask(state,task);
  if(!series||command.slotNo!==series.currentSlot||command.seriesId!==undefined&&command.seriesId!==series.seriesId)
    throw Error('現行の発生回を確認してください');
  const {occurrence}=taskOccurrenceTarget(state,{...command,seriesId:series.seriesId});
  const day=dateKey(now),overdue=task.due<day;
  const successor=findTaskSuccessor(state,series,task,day,{includeElapsed:overdue});
  if(successor.kind==='blocked')throw Error(successor.message);
  if(overdue&&successor.kind==='next')
    throw Object.assign(Error('期限が変わりました。最新の発生回を確認してください'),{code:'date'});
  setTaskOccurrence(state,series,task,successor.occurrence);
  entry.occurrence={seriesId:series.seriesId,slotNo:command.slotNo};
  entry.ruleGeneration=occurrence.rule.generation;
  state.history.push(entry);
}
export function applyTaskOccurrenceOperation(state,command,now){
  const {day}=taskOperationContext(now);
  if(state.version!==4||!validDate(day))throw Error('タスク操作の保存形式または日付を確認できません');
  if(command.kind==='rollover'){
    rollTrackedTasks(state,day,{trackLegacy:true});
    return;
  }
  if(command.kind==='complete'){completeTaskOccurrence(state,command,now);return;}
  if(command.kind==='undo-completion'){undoTaskCompletion(state,command.historyId,now);return;}
  if(command.kind==='add-series'){
    checkTaskRepeat(command.repeat,command.due);
    if(command.repeat==='none'||!validDate(command.due))throw Error('繰り返しには初回期限が必要です');
    const task=command.itemId===undefined?{id:newId(),type:'task',pinned:false,excluded:[]}:
      state.items.find(item=>item.id===command.itemId&&item.type==='task'&&item.repeat==='none');
    if(!task||detachedTaskException(state,task.id)||state.history.some(entry=>entry.restoredItemId===task.id))
      throw Error('独立タスクは元の発生回との関連を保持します');
    Object.assign(task,{title:typeof command.title==='string'?command.title.trim():'',due:command.due,repeat:command.repeat,
      anchorDay:Number(command.due.slice(8)),anchorMonth:Number(command.due.slice(5,7))});
    if(Object.hasOwn(command,'dueTime'))updateDueTime(task,command.dueTime);
    if(command.itemId===undefined)state.items.push(task);
    const series=trackCurrentTask(state,task);
    if(!series)throw Error('繰り返し系列のIDまたは初回期限を確認できません');
    if(task.due<day)advanceTaskOccurrence(state,series,task,day,{rollover:true});
    return;
  }
  if(['edit-detached','remove-detached'].includes(command.kind)){
    const item=state.items.find(item=>item.id===command.itemId),exception=detachedTaskException(state,command.itemId);
    if(!item||!exception||exception.detachedState)throw Error('対象の独立タスクを確認できません');
    if(command.kind==='remove-detached'){
      state.items=state.items.filter(entry=>entry!==item);
      exception.detachedState='deleted';
    }else{
      const {newDue,duplicateDecision}=command,title=typeof command.title==='string'?command.title.trim():'';
      if(newDue!==item.due&&(!validDate(newDue)||newDue<day))throw Error('個別変更の期限は今日以降にしてください');
      const duplicate=newDue!==null?checkTaskDuplicate(state,title,newDue,item.id,null,duplicateDecision):null;
      removeTaskDuplicate(state,duplicate,now);
      Object.assign(item,{title,due:newDue});
      if(newDue===null||Object.hasOwn(command,'dueTime'))updateDueTime(item,newDue===null?undefined:command.dueTime);
    }
    return;
  }
  const {series,task,occurrence}=taskOccurrenceTarget(state,command);
  const {slotNo}=command;
  if(command.kind==='edit-series'){
    if(slotNo!==series.currentSlot)throw Error('現行の発生回を確認してください');
    task.title=typeof command.title==='string'?command.title.trim():'';
    const {newDue,repeat}=command;
    if(newDue===null||Object.hasOwn(command,'dueTime'))updateDueTime(task,newDue===null?undefined:command.dueTime);
    if(newDue===task.due&&repeat===task.repeat)return;
    if(task.excluded.length)throw Error('旧形式による除外日との対応を確認してください');
    checkTaskRepeat(repeat,newDue);
    if(repeat!=='none'&&!validDate(newDue))throw Error('繰り返しには初回期限が必要です');
    const affectedFrom=newDue&&newDue<task.due?newDue:task.due;
    const unknownDate=[...(legacyOccurrenceConflicts(state).get(series.seriesId)??[])].find(due=>due>=affectedFrom);
    if(unknownDate)throw Error(`系列「${series.seriesId}」に発生回を確認できない旧完了履歴（期限 ${unknownDate}）があるため、規則変更を停止しました`);
    if(repeat==='none'){
      if(series.exceptions.length)throw Error('既存の個別例外の対応を確認してください');
      series.itemId=null;
      series.currentSlot=null;
      delete task.seriesId;
      task.due=newDue;
      task.repeat='none';
      return;
    }
    const prior=structuredClone(series);
    const retired=series.rules.filter(rule=>rule.fromSlot>=slotNo);
    if(retired.length)series.retiredRules=[...(series.retiredRules??[]),...retired];
    Object.assign(task,{due:newDue,repeat,anchorDay:Number(newDue.slice(8)),anchorMonth:Number(newDue.slice(5,7))});
    series.rules=[...series.rules.filter(rule=>rule.fromSlot<slotNo),newTaskRule(task,slotNo)];
    for(const exception of series.exceptions){
      if(exception.originalRuleGeneration===undefined&&occurrenceAt(series,exception.slotNo)?.due!==exception.originalDue)
        exception.originalRuleGeneration=taskRuleAt(prior.rules,exception.slotNo).generation;
    }
    const completed=state.history.find(entry=>{
      if(entry.occurrence?.seriesId!==series.seriesId||entry.ruleGeneration!==undefined)return false;
      const slot=entry.occurrence.slotNo,effective=occurrenceAt(series,slot);
      return effective?.due!==entry.due||effective.rule.generation!==taskRuleAt(prior.rules,slot)?.generation;
    });
    if(completed)throw Error(`系列「${series.seriesId}」の完了済み発生回 ${completed.occurrence.slotNo} の元期限を旧規則で確認できないため、規則変更を停止しました`);
    assertTaskRuleMappings(state,{taskSeries:[prior]},series.seriesId);
    if(task.due<day)advanceTaskOccurrence(state,series,task,day,{rollover:true});
    return;
  }
  if(command.kind==='remove-series'){
    if(slotNo!==series.currentSlot)throw Error('現行の発生回を確認してください');
    state.items=state.items.filter(item=>item.id!==task.id);
    series.itemId=null;
    series.currentSlot=null;
    delete series.exhaustedTask;
    return;
  }
  const existing=series.exceptions.find(exception=>exception.slotNo===slotNo);
  if(state.history.some(h=>h.occurrence?.seriesId===series.seriesId&&h.occurrence.slotNo===slotNo))
    throw Error('完了済みの発生回は操作できません');
  if(command.kind==='reinstate'){
    if(!existing||existing.originalDue<day||occurrence.due<day||task.excluded.includes(occurrence.due))throw Error('この発生回は復帰できません');
    if(existing.kind==='detached'){
      const detached=state.items.find(item=>item.id===existing.taskId);
      if(!detached&&existing.detachedState!=='deleted')throw Error('独立タスクの完了または削除状態を確認してください');
      if(detached)state.items=state.items.filter(item=>item.id!==detached.id);
    }
    series.exceptions=series.exceptions.filter(exception=>exception!==existing);
    if(series.currentSlot===null||slotNo<series.currentSlot)setTaskOccurrence(state,series,task,{...occurrence,slotNo});
    return;
  }
  if(!['detach','omit'].includes(command.kind)||series.currentSlot===null||slotNo<series.currentSlot||
    slotNo>series.currentSlot&&occurrence.due<day||
    existing||task.excluded.includes(occurrence.due))throw Error('この発生回は対象にできません');
  let taskId=null;
  if(command.kind==='detach'){
    if(!validDate(command.newDue)||command.newDue<day)throw Error('個別変更の期限は今日以降にしてください');
    const title=typeof command.title==='string'?command.title.trim():'';
    const duplicate=checkTaskDuplicate(state,title,command.newDue,slotNo===series.currentSlot?task.id:null,command,command.duplicateDecision);
    removeTaskDuplicate(state,duplicate,now);
    if(series.currentSlot===null||slotNo<series.currentSlot)throw Error('重複の削除後に元の発生回を確認できません');
    taskId=newId();
    const detached={id:taskId,type:'task',title,due:command.newDue,repeat:'none',excluded:[],pinned:false};
    updateDueTime(detached,Object.hasOwn(command,'dueTime')?command.dueTime:task.dueTime);
    state.items.push(detached);
  }
  series.exceptions.push({slotNo,kind:taskId?'detached':'deleted',originalDue:occurrence.due,
    originalRuleGeneration:occurrence.rule.generation,taskId});
  if(slotNo===series.currentSlot)advanceTaskOccurrence(state,series,task,day);
}
export function rollTasks(state, today = dateKey()) {
  if (!validDate(today)) throw Error('日付が範囲外です');
  validateState(state);
  const recurrences = taskRecurrences(state, today);
  for (const task of state.items) {
    const due = recurrences.get(task.id)?.due;
    if (!due) continue;
    task.anchorDay ??= Number(task.due.slice(8));
    task.anchorMonth ??= Number(task.due.slice(5,7));
    task.due = due;
  }
  return state;
}
function completeDraft(state, id, now) {
  validateState(state);
  const t = state.items.find(x=>x.id === id);
  if (!t || t.type !== 'task') return;
  if (t.repeat !== 'none' && (t.excluded.includes(t.due) || completedTaskDates(state).get(t.seriesId || t.id)?.has(t.due))) {
    throw Error('完了済みまたは除外済みの回は完了できません');
  }
  if (state.history.length >= LIMITS.history) throw Error('完了履歴の保存上限です');
  const snapshot = structuredClone(t);
  const history = {id:newId(), title:t.title, due:t.due, completedAt:now.toISOString(), sourceId:t.id, seriesId:t.seriesId||t.id, task:snapshot};
  const due = t.repeat === 'none' ? null : nextDate(t.due,t.repeat,t.anchorDay,t.anchorMonth);
  if (due === null) state.items = state.items.filter(x=>x.id!==id);
  else { t.anchorDay ??= Number(t.due.slice(8)); t.anchorMonth ??= Number(t.due.slice(5,7)); t.due=due; }
  state.history.push(history);
  rollTasks(state,dateKey(now));
}
function restoreDraft(state, historyId, now) {
  validateState(state);
  const h = state.history.find(x=>x.id===historyId);
  if (!h || h.restoredAt) throw Error('この履歴は復元済み、または見つかりません');
  if (!h.task) throw Error('旧形式の履歴には元タスクの情報がなく、安全に復元できません');
  const pending = state.items.find(x=>x.type==='task' && (x.id===h.sourceId || (x.seriesId||x.id)===h.seriesId));
  if (!pending) {
    if (state.items.length >= LIMITS.items) throw Error('タスク件数の上限です');
    if (state.items.some(x=>x.id===h.sourceId)) throw Error('元タスクIDがほかの項目で使用されています');
    const t = structuredClone(h.task);
    if (t.repeat !== 'none') t.seriesId=h.seriesId;
    state.items.push(t);
  }
  // Mark this completion as undone before calculating; other completed occurrences stay skipped.
  h.restoredAt=now.toISOString();
  // A recurring series retains one latest incomplete task; don't rewind another occurrence.
  rollTasks(state,dateKey(now));
  const restored = state.items.find(x=>x.type==='task' && (x.id===h.sourceId || (x.seriesId||x.id)===h.seriesId));
  if (!restored || (restored.repeat !== 'none' && firstOnOrAfter(restored, dateKey(now), completedTaskDates(state).get(restored.seriesId || restored.id)) === null)) {
    throw Error('日付範囲内に復元できる回がありません');
  }
  return h;
}
function localCalendarDate(dayNumber){
  const day=calendarDate(dayNumber);
  return validDate(day)?day:null;
}
function eventSlot(item, base, index, localDay=localCalendarDate, baseDay=calendarOrdinal(base)) {
  const step=DAY_STEPS[item.repeat];
  if(step){
    // Advance the nominal calendar date first. A missing local day is an
    // absent slot and must not be normalized onto the next scheduled day.
    return localDay(baseDay+index*step);
  }
  const date=recurrenceDate(base,item.repeat,index,item.anchorDay??Number(base.slice(8)),item.anchorMonth??Number(base.slice(5,7)),baseDay);
  return validDate(date)?date:null;
}
function repeatedLocalTime(instant, value){
  const nextDay=new Date(instant.getTime()+DAY);
  const minutes=nextDay.getTimezoneOffset()-instant.getTimezoneOffset();
  return minutes>0&&stamp(new Date(instant.getTime()+minutes*60_000))===value;
}
function eventTimes(item) {
  const base=item.start.slice(0,10),clock=item.start.slice(10);
  if(item.allDay){
    const days=ordinal(item.end.slice(0,10))-ordinal(item.start.slice(0,10));
    return day=>{
      const start=day+clock,end=calendarDate(calendarOrdinal(day)+days)+'T00:00';
      if(day!==base&&(!validStamp(start)||!validStamp(end)))return {start,end,warning:'clock'};
      return {start,end,warning:end>MAX_EVENT_END?'end-limit':null};
    };
  }
  const duration=new Date(item.end)-new Date(item.start);
  return day=>{
    if(day===base)return {start:item.start,end:item.end};
    const start=day+clock;
    const instant=new Date(start),endInstant=new Date(instant.getTime()+duration),end=stamp(endInstant);
    // A gap normalizes the start. A clock change can also make the end
    // round-trip to the wrong instant when saved as a local timestamp.
    if(stamp(instant)!==start||end<=start||new Date(end).getTime()!==endInstant.getTime()||
      repeatedLocalTime(instant,start)||repeatedLocalTime(endInstant,end))
      return {start,end,warning:'clock'};
    return {start,end,warning:end>MAX_EVENT_END?'end-limit':null};
  };
}
// A moved exception keeps its original slot in exceptionDate. occurrence is its actual start day.
export function eventOccurrence(item, originalDay) {
  if (item.type !== 'event' || !validDate(originalDay)) return null;
  validateItem(item);
  const base=item.start.slice(0,10);
  const day=item.exceptionDate === undefined ? originalDay : base;
  if (day<base || (item.exceptionDate!==undefined&&item.exceptionDate!==originalDay) || item.excluded.includes(day)) return null;
  const index=indexNear(base,day,item.repeat);
  if (eventSlot(item,base,index)!==day) return null;
  const {start,end,warning}=eventTimes(item)(day);
  return warning?null:{...item,start,end,occurrence:day};
}
function* eventsInRange(item, first, last, {ascending=false, from=null, includeWarnings=false, localDay, incremental=false}={}) {
  if (item.type !== 'event') return;
  validateItem(item);
  const base=item.start.slice(0,10),timesAt=eventTimes(item);
  if (last<base) return;
  const baseDay=ordinal(base);
  const slotAt=index=>eventSlot(item,base,index,localDay,baseDay);
  const warningRow=includeWarnings&&(!from||base>=from)&&item.end>first+'T00:00'&&
    slotAt(0)!==base&&!item.excluded.includes(base)
    ? {...item,occurrence:base,warning:'anchor',storedStart:item.start,storedEnd:item.end} : null;
  // The timed duration can cross a clock change. Leave room for the change
  // and for occurrences that start late in the preceding calendar day.
  const days=Math.max(ordinal(item.end.slice(0,10))-baseDay,
    Math.ceil((new Date(item.end)-new Date(item.start))/DAY))+2;
  const firstDay=ordinal(first);
  const earliest=calendarDate(firstDay-Math.min(days,Math.max(0,firstDay-baseDay)));
  const lower=ascending&&from&&from>earliest?from:earliest;
  const firstIndex=ascending?indexNear(base,lower,item.repeat):0;
  const lastIndex=indexNear(base,last,item.repeat);
  if(ascending&&warningRow)yield warningRow;
  for(let index=ascending?firstIndex:lastIndex;index>=firstIndex&&index<=lastIndex;index+=ascending?1:-1){
    if(incremental)yield null;
    const occurrence=slotAt(index);
    if (!occurrence || occurrence>last) continue;
    // A legacy anchor may point before the persisted start. That slot has no editable identity.
    if(occurrence<base||(ascending&&occurrence<lower))continue;
    const {start,end,warning}=timesAt(occurrence);
    const overlaps=end>first+'T00:00';
    if(!overlaps&&occurrence<first){
      if(!ascending)break;
      continue;
    }
    if(item.excluded.includes(occurrence))continue;
    if(!warning)yield {...item,start,end,occurrence};
    else if(includeWarnings&&(warning==='end-limit'?overlaps:occurrence>=first))
      yield {...item,start,end,occurrence,warning,storedStart:item.start,storedEnd:item.end};
  }
  if(!ascending&&warningRow)yield warningRow;
}
export function eventOn(item, day) {
  return validDate(day) ? eventsInRange(item,day,day).next().value??null : null;
}
export function eventOccurrences(item, first, last) {
  if (!realDate(first)||!realDate(last)||first>last||ordinal(last)-ordinal(first)>=42)
    throw Error('カレンダーの表示範囲が不正です');
  if(last<MIN_DATE||first>MAX_DATE)return [];
  return [...eventsInRange(item,clampDate(first),clampDate(last))].reverse();
}

const CALENDAR_PRIORITY={'multi-day':0,timed:1,task:2,'all-day':3};
function compareCalendarEntries(a,b){
  if(a.rank!==b.rank)return a.rank-b.rank;
  const left=a.entry,right=b.entry;
  if(left.kind==='multi-day'){
    if(a.startDay!==b.startDay)return a.startDay-b.startDay;
    if(left.end!==right.end)return left.end>right.end?-1:1;
  }
  if(left.start!==right.start)return left.start<right.start?-1:1;
  if(a.slot!==b.slot)return a.slot<b.slot?-1:1;
  return left.id===right.id?0:left.id<right.id?-1:1;
}
function keepCalendarEntry(top,entry){
  if(!top[0]||compareCalendarEntries(entry,top[0])<0){
    if(top[0])top[1]=top[0];
    top[0]=entry;
  }else if(!top[1]||compareCalendarEntries(entry,top[1])<0)top[1]=entry;
}

// Dates are inclusive grid bounds. Keep nominal cells, including disabled
// cells at the supported limits or on a day missing in the local timezone.
export function calendarMonthGrid(month){
  if(typeof month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||
    month<MIN_DATE.slice(0,7)||month>MAX_DATE.slice(0,7))throw Error('表示する月が不正です');
  const [year,number]=month.split('-').map(Number),start=calendarOrdinal(month+'-01');
  const offset=new Date(start*DAY).getUTCDay();
  const length=Math.ceil((offset+monthLastDay(year,number))/7)*7;
  return Array.from({length},(_,index)=>{
    const date=calendarDate(start-offset+index);
    return {date,enabled:validDate(date)};
  });
}
export function calendarSwipeDirection(dx,dy){
  return Math.abs(dx)>=45&&Math.abs(dx)>Math.abs(dy)*1.5?(dx<0?1:-1):0;
}
function* calendarSummarySteps(items, first, last, incremental=false,{sunday=false,marksOnly=false,state}={}){
  const gridDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
    calendarDate(calendarOrdinal(value))===value;
  if(!Array.isArray(items)||items.length>LIMITS.items||!gridDate(first)||!gridDate(last))
    throw Error('カレンダーの表示範囲が不正です');
  const origin=calendarOrdinal(first),length=calendarOrdinal(last)-origin+1;
  if(length<1||length>(marksOnly?366:42))throw Error('カレンダーの表示範囲が不正です');
  const days=Array.from({length},(_,i)=>{
    const date=calendarDate(origin+i);
    return {date,enabled:validDate(date),totalCount:0,top:[],hiddenCount:0,hasWarning:false,hasEvent:false,hasTask:false};
  });
  const firstValid=days.find(day=>day.enabled)?.date,lastValid=days.findLast(day=>day.enabled)?.date;
  const bars=[];
  if(!firstValid)return {days,bars};

  const counts=new Int32Array(length+1),warnings=new Int32Array(length+1),tasks=new Int32Array(length+1);
  const markedEvents=new Uint8Array(length);
  let unmarkedEvents=marksOnly?days.filter(day=>day.enabled).length:0;
  // Store top candidates on disjoint tree intervals. Long events covering
  // the whole grid compete at the root once, without visiting every day.
  const tree=marksOnly?[]:Array.from({length:4*length},()=>[]);
  function addCandidate(node,left,right,from,to,entry){
    if(from<=left&&right<=to){keepCalendarEntry(tree[node],entry);return;}
    const mid=Math.floor((left+right)/2);
    if(from<mid)addCandidate(node*2,left,mid,from,to,entry);
    if(to>mid)addCandidate(node*2+1,mid,right,from,to,entry);
  }
  function record(entry,startDay,endDay,count=1,second=null){
    const from=Math.max(0,startDay-origin),to=Math.min(length,endDay-origin+1);
    if(from>=to)return;
    if(marksOnly&&entry.kind!=='task'){
      for(let index=from;index<to;index++){
        if(days[index].enabled&&!markedEvents[index]){
          markedEvents[index]=1;
          unmarkedEvents--;
        }
      }
      return;
    }
    counts[from]+=count;counts[to]-=count;
    if(entry.warning){warnings[from]+=count;warnings[to]-=count;}
    if(entry.kind==='task'){tasks[from]++;tasks[to]--;}
    if(!marksOnly){
      const rank=entry.kind==='task'&&entry.dueTime?CALENDAR_PRIORITY.timed:CALENDAR_PRIORITY[entry.kind];
      const slot=entry.occurrenceDate??'';
      addCandidate(1,0,length,from,to,{entry,rank,startDay,slot});
      if(second)addCandidate(1,0,length,from,to,{entry:second,rank,startDay,slot});
    }
  }
  if(state?.version===4){
    const byId=new Map(items.map(item=>[item.id,item]));
    const enabledDays=new Set(days.filter(day=>day.enabled).map(day=>day.date));
    for(const occurrence of virtualTaskOccurrences(state,firstValid,lastValid,undefined,enabledDays)){
      if(incremental)yield;
      const item=byId.get(occurrence.itemId),due=calendarOrdinal(occurrence.due);
      if(marksOnly){const index=due-origin;counts[index]++;counts[index+1]--;tasks[index]++;tasks[index+1]--;continue;}
      record({id:item.id,title:item.title,kind:'task',start:occurrence.due+'T'+(item.dueTime??'00:00'),due:occurrence.due,dueTime:item.dueTime,occurrenceDate:null,virtual:occurrence},due,due);
    }
  }
  const ids=new Set(),patterns=new Map();
  for(const item of items){
    if(incremental)yield;
    validateItem(item);
    if(ids.has(item.id))throw Error('IDが重複しています');
    ids.add(item.id);
    if(item.type!=='event'){
      if(item.due&&item.due>=firstValid&&item.due<=lastValid){
        const due=calendarOrdinal(item.due);
        record({id:item.id,title:item.title,kind:'task',start:item.due+'T'+(item.dueTime??'00:00'),due:item.due,dueTime:item.dueTime,occurrenceDate:null},due,due);
      }
      continue;
    }
    // Identical slot schedules share their projection. Only the two lowest
    // IDs could win a tie, but each saved event contributes to the counts.
    const key=JSON.stringify([item.start,item.end,item.allDay,item.repeat,item.anchorDay,item.anchorMonth,
      item.exceptionDate,item.excluded]);
    let group=patterns.get(key);
    if(!group){group={count:0,first:item,second:null};patterns.set(key,group);}
    group.count++;
    if(item.id<group.first.id){group.second=group.first;group.first=item;}
    else if(item!==group.first&&(!group.second||item.id<group.second.id))group.second=item;
  }
  // The projected start dates are shared across schedules, even when their
  // clock times differ. The cache covers the grid and its bounded lookback.
  const slotDays=new Map(),dayOrdinals=new Map();
  const ordinalFor=day=>{
    if(!dayOrdinals.has(day))dayOrdinals.set(day,calendarOrdinal(day));
    return dayOrdinals.get(day);
  };
  const localDay=number=>{
    if(!slotDays.has(number))slotDays.set(number,localCalendarDate(number));
    return slotDays.get(number);
  };
  for(const group of patterns.values()){
    if(marksOnly&&!unmarkedEvents)break;
    if(incremental)yield;
    for(const event of eventsInRange(group.first,firstValid,lastValid,{includeWarnings:true,localDay,incremental})){
      if(!event){yield;continue;}
      const startDay=ordinalFor(event.start.slice(0,10));
      // A clock warning identifies the affected start day only; it has no
      // reliable projected end. Other warnings keep the known interval.
      const endDay=event.warning==='clock'?startDay:
        ordinalFor(event.end.slice(0,10))-Number(event.end.endsWith('T00:00'));
      const entry={id:event.id,title:event.title,kind:endDay>startDay?'multi-day':event.allDay?'all-day':'timed',
        start:event.start,end:event.warning==='clock'?null:event.end,occurrenceDate:event.exceptionDate??event.occurrence};
      if(event.warning)Object.assign(entry,{warning:event.warning,storedStart:event.storedStart,storedEnd:event.storedEnd});
      const second=group.second?{...entry,id:group.second.id,title:group.second.title}:null;
      record(entry,startDay,endDay,group.count,second);
      if(marksOnly&&!unmarkedEvents)break;
    }
  }
  function collect(node,left,right,parent){
    const top=tree[node];
    for(const entry of parent)keepCalendarEntry(top,entry);
    if(right-left===1){if(days[left].enabled)days[left].top=top.map(({entry})=>entry);return;}
    const mid=Math.floor((left+right)/2);
    collect(node*2,left,mid,top);collect(node*2+1,mid,right,top);
  }
  if(!marksOnly)collect(1,0,length,[]);

  let total=0,warningCount=0,taskCount=0,previousBars=new Map();
  for(const [index,day] of days.entries()){
    total+=counts[index];warningCount+=warnings[index];taskCount+=tasks[index];
    const activeBars=new Map();
    if(day.enabled){
      day.hasTask=taskCount>0;
      day.hasEvent=marksOnly?Boolean(markedEvents[index]):total>taskCount;
      if(marksOnly)continue;
      day.totalCount=total;day.hiddenCount=total-day.top.length;day.hasWarning=warningCount>0;
      const ordinalDay=origin+index;
      const column=((ordinalDay+(sunday?4:3))%7+7)%7;
      for(const entry of day.top){
        if(entry.kind!=='multi-day')continue;
        let bar=column===0?null:previousBars.get(entry);
        if(bar){bar.lastDay=day.date;bar.lastColumn=column;}
        else{
          bar={entry,weekStart:calendarDate(ordinalDay-column),firstDay:day.date,lastDay:day.date,
            firstColumn:column,lastColumn:column,continuation:day.date>entry.start.slice(0,10)};
          bars.push(bar);
        }
        activeBars.set(entry,bar);
      }
    }
    previousBars=activeBars;
  }
  return {days,bars};
}

export function calendarSummary(items,first,last,options){
  return calendarSummarySteps(items,first,last,false,options).next().value;
}

export async function calendarSummaryAsync(items,first,last,{signal,sliceMs=5,...options}={}){
  const work=calendarSummarySteps(items,first,last,true,options);
  // A posted task yields for input and painting without the nested timer clamp.
  const channel=typeof window!=='undefined'&&typeof MessageChannel==='function'?new MessageChannel():null;
  const yieldTask=channel?()=>new Promise(resolve=>{
    channel.port1.onmessage=()=>resolve();
    channel.port2.postMessage(null);
  }):()=>new Promise(resolve=>setTimeout(resolve,0));
  try{
    for(;;){
      signal?.throwIfAborted();
      await yieldTask();
      signal?.throwIfAborted();
      const deadline=performance.now()+sliceMs;
      do{
        const step=work.next();
        if(step.done)return step.value;
      }while(performance.now()<deadline);
    }
  }finally{
    channel?.port1.close();
    channel?.port2.close();
  }
}

export function createCalendarSummaryRequests(onChange,calculate=calendarSummaryAsync){
  const cache=new Map();
  let revision,timeZone,active,requestNumber=0;
  function cancel(clear=false){
    active?.controller?.abort();
    active=null;
    if(clear)cache.clear();
  }
  function request(items,first,last,nextRevision,nextTimeZone,options){
    if(revision!==nextRevision||timeZone!==nextTimeZone){
      cancel(true);revision=nextRevision;timeZone=nextTimeZone;
    }
    const key=first+'/'+last+(options?.sunday?'/sunday':'')+(options?.marksOnly?'/marks':'');
    if(active?.key===key)return active;
    cancel();
    if(cache.has(key)){
      const result=cache.get(key);
      cache.delete(key);cache.set(key,result);
      active={key,status:'ready',result};
      return active;
    }
    const controller=new AbortController(),number=++requestNumber;
    active={key,status:'loading',controller,number};
    calculate(items,first,last,{signal:controller.signal,...options}).then(result=>{
      if(active?.number!==number||controller.signal.aborted)return;
      cache.set(key,result);
      if(cache.size>4)cache.delete(cache.keys().next().value);
      active={key,status:'ready',result};
      onChange();
    },()=>{
      if(active?.number!==number||controller.signal.aborted)return;
      active={key,status:'error'};
      onChange();
    });
    return active;
  }
  return {request,cancel};
}

const AGENDA_PAGE_SIZE=50;
function compareAgenda(a,b){
  if(a.start!==b.start)return a.start<b.start?-1:1;
  return a.id===b.id?0:a.id<b.id?-1:1;
}
export function agendaPage(items, day, after=null){
  if(!validDate(day))return {rows:[],next:null};
  const heads=[];
  for(const item of items){
    if(item.type!=='event')continue;
    const stream=eventsInRange(item,day,day,{ascending:true,from:after?.start.slice(0,10),includeWarnings:true});
    let row=stream.next().value;
    while(row&&after&&compareAgenda(row,after)<=0)row=stream.next().value;
    if(row)heads.push({row,stream});
  }
  // Merge sorted streams without collecting or sorting their tails. One head
  // per saved event and one page of rows are retained regardless of overlap.
  const rows=[];
  while(heads.length&&rows.length<AGENDA_PAGE_SIZE){
    let next=0;
    for(let i=1;i<heads.length;i++)if(compareAgenda(heads[i].row,heads[next].row)<0)next=i;
    const head=heads[next];
    rows.push(head.row);
    head.row=head.stream.next().value;
    if(!head.row){heads[next]=heads[heads.length-1];heads.pop();}
  }
  const last=rows.at(-1);
  return {rows,next:heads.length?{start:last.start,id:last.id}:null};
}
export function dueGroups(tasks, today=dateKey(), now=new Date()) {
  if (!validDate(today)) throw Error('日付が範囲外です');
  const groups=new Map(['期限超過','今日','今後7日以内','それ以降'].map(label=>[label,[]]));
  const end=addDays(today,7);
  for (const task of tasks) {
    validateItem(task);
    if (task.type!=='task' || !task.due) continue;
    const label=task.due<today||(task.due===today&&today===dateKey(now)&&taskOverdue(task,now))?'期限超過':task.due===today?'今日':task.due<=end?'今後7日以内':'それ以降';
    groups.get(label).push(task);
  }
  for (const list of groups.values()) list.sort(compareTaskDeadlines);
  return groups;
}
// Week and month views use this same bounded, presentation-independent calculation.
export function calendarIndicators(items,days){
  if(!Array.isArray(items)||items.length>LIMITS.items||!Array.isArray(days)||days.length>42)throw Error('カレンダーの表示範囲が大きすぎます');
  items.forEach(validateItem);
  const events=items.filter(item=>item.type==='event');
  const deadlines=new Set(items.filter(item=>item.type==='task'&&item.due!==null).map(item=>item.due));
  return new Map(days.map(day=>{
    requireDate(day);
    return [day,{hasEvent:validDate(day)&&events.some(item=>eventsInRange(item,day,day,{includeWarnings:true}).next().value!==undefined),hasTask:validDate(day)&&deadlines.has(day)}];
  }));
}
// Shared by the confirmation UI and the actual deletion. No title/date guessing.
export function deletionPlan(state,id,scope='all',occurrence=null){
  validateState(state);
  const item=state.items.find(x=>x.id===id);
  if(!item)throw Error('削除対象が見つかりません');
  if(!['one','all'].includes(scope))throw Error('削除範囲が不正です');
  if(item.type==='event'){
    const family=item.eventSeriesId||item.id;
    const related=state.items.filter(x=>x.type==='event'&&(x.id===family||x.eventSeriesId===family));
    if(scope==='all'&&(item.repeat!=='none'||item.eventSeriesId!==undefined))return {kind:'event-series',itemIds:related.map(x=>x.id),exceptionCount:related.filter(x=>x.exceptionDate!==undefined).length};
    if(item.exceptionDate!==undefined)return {kind:'event-exception',itemIds:[item.id],exceptionCount:0,occurrence:item.exceptionDate};
    if(item.repeat!=='none'){
      const replacements=related.filter(x=>x.exceptionDate===occurrence);
      const active=eventOccurrence(item,occurrence);
      if(!validDate(occurrence)||(!active&&!(item.excluded.includes(occurrence)&&replacements.length)))throw Error('削除する回の日付が不正です');
      return {kind:'event-occurrence',itemIds:replacements.map(x=>x.id),exceptionCount:replacements.length,occurrence};
    }
    if(related.some(x=>x.id!==item.id))throw Error('関連する例外予定があるため「すべて」を選んでください');
  }
  return {kind:item.type==='task'&&item.repeat!=='none'?(scope==='one'?'task-occurrence':'task-series'):'item',itemIds:[item.id],exceptionCount:0,occurrence:item.due};
}
function removeDraft(state,id,scope,occurrence) {
  const plan=deletionPlan(state,id,scope,occurrence);
  const item=state.items.find(x=>x.id===id);
  if(plan.kind==='event-occurrence'){
    if(!item.excluded.includes(occurrence)){
      if(item.excluded.length>=LIMITS.excluded)throw Error('除外日の上限です');
      item.excluded.push(occurrence);
    }
    const ids=new Set(plan.itemIds);
    state.items=state.items.filter(x=>!ids.has(x.id));
  } else if(plan.kind==='task-occurrence') {
    const due=nextDate(item.due,item.repeat,item.anchorDay,item.anchorMonth);
    if (due) {item.anchorDay??=Number(item.due.slice(8));item.anchorMonth??=Number(item.due.slice(5,7));item.due=due;}
    else state.items=state.items.filter(x=>x.id!==id);
  } else {
    const ids=new Set(plan.itemIds);
    state.items=state.items.filter(x=>!ids.has(x.id));
  }
}
function editEventOccurrenceDraft(state,id,replacement,occurrence){
  validateState(state);
  const parent=state.items.find(x=>x.id===id);
  if(!parent||parent.type!=='event'||parent.repeat==='none'||parent.exceptionDate!==undefined)throw Error('繰り返し予定の元シリーズを選んでください');
  if(replacement.type!=='event')throw Error('例外予定の形式が不正です');
  removeDraft(state,id,'one',occurrence);
  parent.eventSeriesId=parent.id;
  const exception={...structuredClone(replacement),id:newId(),repeat:'none',excluded:[],eventSeriesId:parent.id,exceptionDate:occurrence};
  state.items.push(exception);
  return exception.id;
}
function transaction(state, action) {
  validateState(state);
  const draft=structuredClone(state);
  const result=action(draft);
  assertBasicMutation(state,draft);
  assertV4Mutation(state,draft);
  if(NOTIFICATIONS_ENABLED&&draft.version===3)stageV3(state,draft);
  serializeState(draft);
  state.items=draft.items;
  state.history=draft.history;
  state.version=draft.version;
  if(draft.version===3)state.notificationLink=draft.notificationLink;
  return result;
}
export function complete(state,id,now=new Date()) { return transaction(state,draft=>completeDraft(draft,id,now)); }
export function restore(state,id,now=new Date()) { return transaction(state,draft=>restoreDraft(draft,id,now)); }
export function removeItem(state,id,scope='all',occurrence=null) { return transaction(state,draft=>removeDraft(draft,id,scope,occurrence)); }
export function editEventOccurrence(state,id,replacement,occurrence){return transaction(state,draft=>editEventOccurrenceDraft(draft,id,replacement,occurrence));}
export function seed(today=dateKey()) {
  return {version:1,items:[
    {id:'sample-event-1',type:'event',title:'週末のプランを考える',start:today+'T10:00',end:today+'T11:00',allDay:false,repeat:'none',excluded:[]},
    {id:'sample-event-2',type:'event',title:'カフェでひと休み',start:today+'T15:00',end:today+'T16:00',allDay:false,repeat:'none',excluded:[]},
    {id:'sample-task-1',type:'task',title:'来週の買いものリスト',due:today,pinned:false,repeat:'none',excluded:[]},
    {id:'sample-task-2',type:'task',title:'読みたい本を探す',due:addDays(today,1),pinned:false,repeat:'none',excluded:[]},
    {id:'sample-task-3',type:'task',title:'行ってみたい場所をまとめる',due:null,pinned:true,repeat:'none',excluded:[]},
    {id:'sample-task-4',type:'task',title:'写真をアルバムにする',due:null,pinned:false,repeat:'none',excluded:[]}
  ],history:[]};
}
