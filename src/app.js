import {NOTIFICATIONS_ENABLED,isProtectedItem,PROTECTED_ITEM_MESSAGE} from './features.js';
import {bootNotificationStore,refreshNotificationStore,hasResultFragment} from './notification-connection.js';
import {createConnectionUI} from './notification-connection-ui.js';
import {V3_READY,v3URL} from './notification-v3.js';
import {REMOVAL_READY,REMOVAL_KEY,removalEligible,removalURL} from './notification-removals.js';
import {TEST_ORIGIN,createTestPayload,shortcutURL,eligibleEvent,savedEventURL} from './shortcut-test.js';
import {createDom} from './dom.js';
import {enhanceTimeFields,enhanceDateFields,taskTimeFields} from './time-controls.js';
import {ScheduleStore,V4_STATE_KEY} from './storage.js';
import {createBackupUI} from './backup-ui.js';
import {createBatchImportUI} from './batch-import-ui.js';
import {UpgradeNotice,UPGRADE_KEY} from './upgrade-notice.js';
import {holidayName,holidayYearNotice} from './holidays.js';
import {notificationSettings,notificationFromLocal,stamp,MIN_DATE,MAX_DATE,MAX_EVENT_END,REPEATS,createCalendarSummaryRequests,validDate,deletionPlan,editEventOccurrence,clampDate,dueGroups,restore,removeItem,newId,STORAGE_KEY,dateKey,localDate,addDays,previousLocalDate,defaults,shiftEnd,validateItem,rollTasks,taskRecurrences,taskRuleMappingConflicts,complete,agendaPage,eventOccurrence} from './model.js';
import {TASK_REPEATS,taskOccurrenceDate,taskOccurrenceHorizon,taskOperationContext,virtualTaskOccurrences} from './model.js';
import {calendarMonthGrid,calendarSwipeDirection,compareTaskDeadlines,taskOverdue} from './model.js';
const {h,replace}=createDom(document),$=selector=>document.querySelector(selector);
const fmt=(date,options={month:'long',day:'numeric',weekday:'short'})=>localDate(date).toLocaleDateString('ja-JP',options);
const storage={getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value)};
const store=new ScheduleStore({storage,locks:navigator.locks,upgradeV4:true}),upgrade=new UpgradeNotice({storage,locks:navigator.locks});
let upgradeChecked=false,upgradeBusy=false,lastMutationFailed=false;
let selected=clampDate(dateKey()),viewMonth=selected.slice(0,7),mode='month',view='home',search='',showAllHistory=false,state={version:1,items:[],history:[]},storageBlocked=true,processing=false,reminderKind='none',reminderDismissed=false,reminderSequence=0,lastSaveWarning='';
let agendaDay,agendaItems;
const agendaCursors=[null];
const HOME_TASK_LIMIT=5;
let expandedTaskDay;
const calendarRequests=createCalendarSummaryRequests(updateCalendar);
let calendarBooting=true,calendarRefreshes=0,calendarReadFailed=false,calendarTimeZone;
let calendarSwipeUntil=0;
let refreshClock=taskOperationContext(),dayRefreshTimer,deadlineRefreshTimer;
let taskViewClock=refreshClock,taskViewBase,editorReturnFocus;
const expiredTaskContexts=new WeakSet();
const sameTaskClock=(a,b)=>a.day===b.day&&a.zone===b.zone;
let editorReadGeneration=0,editorReadFailed=false;
const calendarAnnouncement=h('p',{id:'calendar-announcement',class:'visually-hidden',role:'status'});
document.body.append(calendarAnnouncement);
function notify(message){$('#notice').textContent=message;clearTimeout(notify.timer);notify.timer=setTimeout(()=>$('#notice').textContent='',4500);}
const backupUI=createBackupUI({store,onChange:updateApp,notify});
const batchImport=createBatchImportUI({store,onChange:readConfirmed=>{
  if(readConfirmed&&!calendarRefreshes)editorReadFailed=false;
  updateApp();
}});
const connectionUI=NOTIFICATIONS_ENABLED?createConnectionUI({store,onChange:updateApp,notify}):null;
function updateApp(){
  if(store.status!=='ready')calendarRequests.cancel(true);
  state=store.state||{version:1,items:[],history:[]};
  taskViewBase=store.token();
  storageBlocked=store.status!=='ready'||!store.locks?.request;render();scheduleDeadlineRefresh();backupUI.changed();connectionUI?.changed();batchImport.changed();
  const sequence=++reminderSequence;
  store.reminder().then(result=>{if(sequence===reminderSequence){reminderKind=result.kind;render();}},()=>{});
}
async function mutate(action,base=store.token()){
  if(processing)return false;processing=true;render();
  try{
    const result=await store.mutate(action,base,{queueRemovals:NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN,notificationV3:NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN});lastSaveWarning=result.warning||'';lastMutationFailed=!result.ok;if(!result.ok)notify(result.message);else if(result.warning)notify(result.warning);
    return result.ok;
  }finally{processing=false;updateApp();}
}
const empty=text=>h('p',{class:'empty'},text);
const hint=text=>h('p',{class:'hint'},text);
const textButton=(text,attributes={})=>h('button',attributes,text);
function chooseTaskAction(title,message,options,{duplicates=false,dangerValue}={}){
  const dialog=$('#delete-confirm');
  if(dialog.open||dialog.taskChoicePending)return Promise.resolve('cancel');
  const choice={answer:'cancel'};
  const form=h('form',{method:'dialog'},h('h2',{id:'delete-title'},title),typeof message==='string'?h('p',{},message):message,
    h('div',{class:duplicates?'confirm-actions duplicate-task-actions':'confirm-actions'},textButton('キャンセル',{value:'cancel'}),
      options.map(([value,label])=>textButton(label,{value,class:value===dangerValue?'danger':null}))));
  replace(dialog,form);
  form.onsubmit=event=>{
    event.preventDefault();
    if(dialog.taskChoicePending!==choice||!dialog.open)return;
    const value=event.submitter?.value;
    if(options.some(option=>option[0]===value))choice.answer=value;
    try{dialog.close();}catch{choice.answer='cancel';}
  };
  return new Promise(resolve=>{
    const finish=()=>{
      if(dialog.taskChoicePending!==choice)return;
      dialog.taskChoicePending=null;
      dialog.removeEventListener('close',finish);
      resolve(choice.answer);
    };
    dialog.taskChoicePending=choice;
    dialog.addEventListener('close',finish);
    try{dialog.showModal();}catch{finish();}
  });
}
function cancelTaskChoice(){
  const dialog=$('#delete-confirm');
  if(dialog.taskChoicePending)dialog.taskChoicePending.answer='cancel';
  if(dialog.open)dialog.close();
}
const taskSeriesFor=task=>state.taskSeries?.find(entry=>entry.itemId===task?.id);
const taskSlotRef=task=>({seriesId:task.seriesId||task.id,slotNo:taskSeriesFor(task)?.currentSlot??0,due:task.due});
function taskOrigin(taskId){
  return state.taskSeries?.find(entry=>entry.exceptions.some(exception=>exception.taskId===taskId));
}
function duplicateTaskLabel(target){
  const kind={task:'通常タスク',detached:'個別変更タスク',current:'系列の現行回',virtual:'系列の将来回'}[target.kind];
  const identity=target.itemId?`タスクID ${target.itemId}`:`系列ID ${target.seriesId}・発生回 ${target.slotNo}`;
  const origin=target.origin?` 元系列 ${target.origin.title||target.origin.seriesId}・元期限 ${target.origin.due}`:'';
  return `削除する　${target.title} ／ ${target.due}${target.dueTime?' '+target.dueTime:''} ／ ${kind} ／ ${identity}${origin}`;
}
async function saveTaskOperation(command,base=store.token(),context=taskOperationContext()){
  if(processing||storageBlocked||calendarRefreshes)return false;
  if(expiredTaskContexts.has(context)){
    notify('操作の確認が失効しました。最新の項目を開き直してください');
    return false;
  }
  const clockMatches=sameTaskClock(context,taskOperationContext());
  const save=operation=>sameTaskClock(context,taskOperationContext())
    ?store.taskOccurrenceOperation(operation,base,context):{ok:false,reason:'date'};
  processing=true;render();
  try{
    let result=clockMatches?await save(command):{ok:false,reason:'date'};
    if(result.reason==='task-duplicate'){
      const choice=await chooseTaskAction('同じ名称・期限のタスクがあります','残す項目を選んでください。削除する場合は選択した1件だけを削除します。',
        [['keep','両方残す'],...result.duplicates.map((target,index)=>[String(index),duplicateTaskLabel(target)])],{duplicates:true});
      if(choice==='cancel')return false;
      const duplicateDecision=choice==='keep'?'keep':{remove:result.duplicates[Number(choice)]};
      result=await save({...command,duplicateDecision});
    }
    if(result.reason==='date'){
      expiredTaskContexts.add(context);
      await refreshAndRoll();
      notify('日付、タイムゾーンまたは現行回が変わりました。最新の発生回を確認してください');
      return false;
    }
    lastSaveWarning=result.warning||'';lastMutationFailed=!result.ok;
    if(!result.ok)notify(result.message);
    else notify('保存と読み戻し確認が完了しました');
    return result.ok;
  }finally{processing=false;updateApp();}
}
function confirmDeletion(item,scope,occurrence){
  const plan=deletionPlan(state,item.id,scope,occurrence);
  const target=plan.kind==='event-series'?`シリーズ全体（過去・今後のすべての回と関連する例外予定 ${plan.exceptionCount} 件）`
    :plan.kind==='task-series'?'繰り返しタスクのシリーズ全体（現在と今後の回）'
    :plan.kind==='event-exception'?`${fmt(item.start.slice(0,10))}のこの例外予定だけ（元の回：${fmt(plan.occurrence)}）`
    :plan.kind==='event-occurrence'?`${fmt(plan.occurrence)}開始の今回だけ（関連する例外予定 ${plan.exceptionCount} 件を含む）`
    :plan.kind==='task-occurrence'?`${fmt(plan.occurrence)}期限の今回だけ`:'この項目だけ';
  const onlyOne=['event-exception','event-occurrence','task-occurrence'].includes(plan.kind);
  const details=[h('p',{},`「${item.title}」を削除しますか？`),h('p',{},h('strong',{},'削除範囲：'+target)),
    hint((onlyOne?'元シリーズのほかの回は残ります。':'この操作は取り消せません。')+'完了履歴は削除しません。'+
      (NOTIFICATIONS_ENABLED&&item.type==='event'?' Apple側のリマインダーは自動削除されません。連携済みの場合は専用一覧で確認してください。':''))];
  return chooseTaskAction('削除の確認',details,[['delete','削除する']],{dangerValue:'delete'}).then(choice=>choice==='delete');
}
function taskRow(task,recurrence){
  const due=task.due?'期限：'+fmt(task.due,{month:'short',day:'numeric'})+(task.dueTime?' '+task.dueTime:'')+(task.repeat!=='none'?' · '+TASK_REPEATS[task.repeat]:''):null;
  const overdue=taskOverdue(task);
  return h('div',{class:'task-row'},
    textButton('',{class:'checkbox','data-complete':task.id,'data-blocked-occurrence':recurrence?.blocked?'':null,'aria-label':task.title+'を完了'}),
    h('button',{class:'item-title','data-edit':task.id},h('span',{},task.title),
      due&&h('small',{class:overdue?'overdue':''},due+(overdue?' · 期限超過':'')),
      recurrence?.legacyConflict&&h('small',{},'同じ期限の旧完了履歴があるため操作を停止しています'),
      recurrence?.ruleMappingSlots&&h('small',{},'周期変更後の例外の対応先を確認できないため操作を停止しています'),
      recurrence?.due===null&&h('small',{},'対応範囲内に次回なし')),
    !task.due&&textButton(task.pinned?'◆':'◇',{class:'pin '+(task.pinned?'active':''),'data-pin':task.id,'aria-label':task.pinned?'ピンを外す':'ピン留め'}));
}
function virtualTaskRow(occurrence,task){
  const button=textButton('',{type:'button',class:'item-title',disabled:processing||storageBlocked,'data-virtual-slot':occurrence.slotNo});
  button.append(h('span',{},task.title),h('small',{},'繰り返し予定'+(task.dueTime?' · '+task.dueTime:'')));
  button.onclick=()=>openEditorFrom(button,()=>openVirtualTask(occurrence,task));
  return h('div',{class:'task-row'},button);
}
function openVirtualTask(occurrence,task){
  const dialog=$('#editor'),base=taskViewBase,context={...taskViewClock};
  const ref={seriesId:occurrence.seriesId,slotNo:occurrence.slotNo,due:occurrence.due};
  dialog.entrySession={isNew:false};
  const close=textButton('閉じる',{type:'button',id:'protected-close'});
  close.onclick=()=>dialog.close();
  if(occurrence.blocked){
    replace(dialog,h('div',{class:'backup-body'},h('h2',{id:'editor-title'},task.title),h('p',{},occurrence.due),
      hint('旧完了履歴または規則との対応を確認できないため閲覧のみできます。'),close));
    if(!dialog.open)dialog.showModal();return;
  }
  const form=h('form',{id:'virtual-task-form',class:'backup-body'},h('h2',{id:'editor-title'},task.title),
    h('p',{},'元の期限 '+occurrence.due+(task.dueTime?' '+task.dueTime:'')+'（繰り返し予定）'),h('label',{},'名称',h('input',{name:'title',value:task.title,required:true,maxlength:160})),
    h('label',{},'個別変更後の期限',h('input',{name:'due',type:'date',value:occurrence.due,min:context.day,max:MAX_DATE,required:true})),
    h('div',{class:'confirm-actions'},close,h('button',{type:'submit'},'今回だけ変更'),
      textButton('今回だけ削除',{type:'button',id:'omit-virtual'}),textButton('系列全体を編集',{type:'button',id:'edit-virtual-series'})));
  replace(dialog,form);
  enhanceDateFields(form,{picker:true});
  const time=taskTimeFields(form.elements.due,task.dueTime);
  form.onsubmit=async event=>{
    event.preventDefault();
    if(await saveTaskOperation({kind:'detach',...ref,title:form.elements.title.value,newDue:form.elements.due.value,dueTime:time.value()},base,context))dialog.close();
  };
  $('#omit-virtual').onclick=async()=>{
    if(await chooseTaskAction('今回だけ削除',occurrence.due+'の発生回だけを削除します。',[['omit','削除する']])!=='omit')return;
    if(await saveTaskOperation({kind:'omit',...ref},base,context))dialog.close();
  };
  $('#edit-virtual-series').onclick=()=>{dialog.close();openEditor(task,null,'all');};
  if(!dialog.open)dialog.showModal();
}
async function reinstateTask(series,exception,base,context){
  const due=taskOccurrenceDate(series,exception.slotNo);
  if(!due)return false;
  const current=state.items.find(item=>item.id===series.itemId);
  const impact=!current||exception.slotNo<series.currentSlot?'復帰した回が現行の未完了タスクになります。':'現在の未完了期限は維持します。';
  const target=exception.kind==='detached'&&!exception.detachedState?'独立タスクを取り下げます。':'';
  const time=(current??series.exhaustedTask)?.dueTime;
  if(await chooseTaskAction('発生回を系列に戻す','復帰後の期限 '+due+(time?' '+time:'（時刻なし）')+'。'+impact+target,[['restore','復帰する']])!=='restore')return false;
  return saveTaskOperation({kind:'reinstate',seriesId:series.seriesId,slotNo:exception.slotNo,due},base,context);
}
function taskSeriesDetails(series,task,base,context){
  if(!series&&task.repeat==='none')return null;
  const seriesId=series?.seriesId||task.seriesId||task.id;
  const upcoming=validDate(task.due)?[...virtualTaskOccurrences(state,task.due,taskOccurrenceHorizon(task.due),seriesId)]:[];
  const exceptions=(series?.exceptions??[]).map(exception=>{
    const due=taskOccurrenceDate(series,exception.slotNo);
    const label=exception.kind==='deleted'?'個別削除':exception.detachedState==='completed'?'独立タスクは完了済み':
      exception.detachedState==='deleted'?'独立タスクは削除済み':'個別変更';
    const recoverable=due>=context.day&&exception.originalDue>=context.day&&
      (exception.kind==='deleted'||exception.taskId!==null&&exception.detachedState!=='completed');
    const button=textButton('この回を復帰',{type:'button',disabled:!recoverable,'data-reinstate-slot':exception.slotNo});
    button.onclick=async()=>{if(await reinstateTask(series,exception,base,context))$('#editor').close();};
    return h('div',{},h('p',{},due||exception.originalDue,'　'+label),button);
  });
  return h('div',{},upcoming.length>0&&h('details',{},h('summary',{},'次の3か月の発生回'),upcoming.map(occurrence=>virtualTaskRow(occurrence,task))),
    exceptions.length>0&&h('details',{},h('summary',{},'個別変更・削除した回'),exceptions));
}
function exhaustedTaskList(){
  const entries=state.taskSeries?.filter(series=>series.exhaustedTask&&series.exceptions.length)??[];
  if(!entries.length)return null;
  return h('section',{class:'tasks'},h('h2',{},'次回のない繰り返しタスク'),entries.map(series=>{
    const button=textButton(series.exhaustedTask.title,{type:'button',class:'item-title',disabled:processing||storageBlocked});
    button.onclick=()=>{
      const dialog=$('#editor'),close=textButton('閉じる',{type:'button'});
      dialog.entrySession={isNew:false};
      close.onclick=()=>dialog.close();
      replace(dialog,h('div',{class:'backup-body'},h('h2',{id:'editor-title'},series.exhaustedTask.title),
        taskSeriesDetails(series,series.exhaustedTask,taskViewBase,{...taskViewClock}),close));
      dialog.showModal();
    };
    return button;
  }));
}
const calendarDateLabel=new Intl.DateTimeFormat('ja-JP',{timeZone:'UTC',month:'long',day:'numeric',weekday:'short'});
const calendarUTC=date=>new Date(date+'T00:00:00Z');
function currentCalendar(first,last){
  if(calendarBooting||calendarRefreshes){
    calendarRequests.cancel();return {status:'loading'};
  }
  if(calendarReadFailed||store.status!=='ready'||!store.state){
    calendarRequests.cancel(true);return {status:'unavailable'};
  }
  calendarTimeZone=new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return calendarRequests.request(store.state.items,first,last,store.revision,calendarTimeZone,
    {sunday:true,marksOnly:mode==='year',state:store.state});
}
function calendarWeek(days,bars,today,isReadOnly,previousLanes){
  const laneEnds=[-1,-1],occupied=days.map(()=>[false,false]);
  function entryButton(entry,first,last,lane,continuation=false){
    const warning=isReadOnly(entry),time=entry.kind==='timed'||entry.kind==='task'&&entry.dueTime?entry.start.slice(11)+' ':'';
    const label=time+entry.title;
    const node=textButton(label,{
      type:'button',class:'calendar-bar calendar-entry-'+entry.kind+(warning?' calendar-warning':'')+(continuation?' continuation':'')+
        (days[first].date.slice(0,7)!==viewMonth&&days[last].date.slice(0,7)!==viewMonth?' outside-bar':''),'aria-label':days[first].date+' '+label,
      'data-calendar-start':first+1,'data-calendar-end':last+2,'data-calendar-lane':lane+1,
      'data-calendar-bar':JSON.stringify([entry.id,entry.occurrenceDate,entry.virtual?.slotNo,days[first].date,days[last].date])
    });
    node.onclick=event=>openEditorFrom(node,()=>{
      const box=node.getBoundingClientRect();
      const index=event.detail&&box.width?Math.floor((event.clientX-box.left)/box.width*(last-first+1)):0;
      selected=days[Math.max(first,Math.min(last,first+index))].date;
      render();
      const original=state.items.find(item=>item.id===entry.id);
      if(!original)return;
      if(entry.virtual)openVirtualTask(entry.virtual,original);
      else if(entry.warning){
        const dialog=$('#editor'),close=textButton('閉じる',{type:'button'});
        close.onclick=()=>dialog.close();
        replace(dialog,h('div',{class:'backup-body'},h('h2',{id:'editor-title'},entry.title),hint('日時を安全に確定できないため閲覧のみできます。'),eventRow(entry),close));
        dialog.showModal();
      }else openEditor(original,entry.occurrenceDate);
    });
    return node;
  }
  const layer=bars.map(bar=>{
    const key=JSON.stringify([bar.entry.id,bar.entry.occurrenceDate]);
    const preferred=previousLanes.get(key);
    const lane=preferred!==undefined&&laneEnds[preferred]<bar.firstColumn?preferred:laneEnds.findIndex(end=>end<bar.firstColumn);
    previousLanes.set(key,lane);
    laneEnds[lane]=bar.lastColumn;
    for(let column=bar.firstColumn;column<=bar.lastColumn;column++)occupied[column][lane]=true;
    return entryButton(bar.entry,bar.firstColumn,bar.lastColumn,lane,bar.continuation);
  });
  let laneCount=0;
  const buttons=days.map((day,column)=>{
    const key=day.date,entries=day.top||[],singles=entries.filter(entry=>entry.kind!=='multi-day');
    const holiday=day.enabled&&holidayName(key);
    for(let lane=0;lane<2;lane++){
      const single=occupied[column][lane]?null:singles.shift();
      if(single)layer.push(entryButton(single,column,column,lane));
      if(single||occupied[column][lane])laneCount=Math.max(laneCount,lane+1);
    }
    if(day.hiddenCount){
      const more=textButton('＋'+day.hiddenCount+'件',{type:'button',class:'calendar-more','data-calendar-start':column+1,
        'data-more-day':key,'aria-label':key+'の残り'+day.hiddenCount+'件'});
      more.onclick=()=>{selected=key;render();};
      layer.push(more);
    }
    const readOnly=day.hasWarning||entries.some(isReadOnly);
    const label=[
      calendarDateLabel.format(calendarUTC(key)),holiday,day.totalCount===undefined?null:day.totalCount+'件',
      day.hasEvent?'予定あり':null,day.hasTask?'期限付きタスクあり':null,
      ...entries.map(entry=>(entry.kind==='timed'||entry.dueTime?entry.start.slice(11)+' ':'')+entry.title),
      day.hiddenCount?'ほか'+day.hiddenCount+'件':null,readOnly?'閲覧のみの予定あり':null
    ].filter(Boolean).join('、');
    return h('button',{type:'button',class:`day calendar-day weekday-${column} ${holiday?'holiday':''} ${key===selected?'selected':''} ${key===today?'today':''} ${key.slice(0,7)!==viewMonth?'outside':''}`,
      'data-day':key,disabled:!day.enabled,'aria-pressed':key===selected,'aria-label':label},
      h('span',{class:'calendar-day-head','aria-hidden':'true'},Number(key.slice(8)),
        h('span',{class:'day-marks'},day.hasEvent&&h('i',{class:'event-mark'}),day.hasTask&&h('i',{class:'task-mark'}))));
  });
  return h('div',{class:`calendar-week lanes-${laneCount} ${days.some(day=>day.hiddenCount)?'has-overflow':''}`},buttons,h('div',{class:'calendar-bars'},layer));
}
const WEEKDAYS=['日','月','火','水','木','金','土'];
function yearCalendar(year,days,today){
  const marks=new Map(days.map(day=>[day.date,day]));
  return h('div',{class:'year-calendar'},Array.from({length:12},(_,index)=>{
    const month=year+'-'+String(index+1).padStart(2,'0');
    const grid=calendarMonthGrid(month),marked=grid.filter(({date,enabled})=>enabled&&date.startsWith(month)).map(({date})=>marks.get(date));
    const eventDays=marked.filter(day=>day?.hasEvent).length,taskDays=marked.filter(day=>day?.hasTask).length;
    return h('button',{type:'button',class:'year-month','data-view-month':month,'aria-label':`${year}年${index+1}月を表示、予定のある日 ${eventDays}日、期限付きタスクのある日 ${taskDays}日`},
      h('strong',{},index+1+'月'),h('div',{class:'mini-grid','aria-hidden':'true'},
        WEEKDAYS.map((label,index)=>h('span',{class:'weekday-'+index},label)),
        grid.map(({date,enabled})=>{
          if(!date.startsWith(month))return h('span',{});
          const day=marks.get(date),weekday=calendarUTC(date).getUTCDay();
          return h('span',{class:`mini-day weekday-${weekday} ${enabled&&holidayName(date)?'holiday':''} ${date===today?'today':''} ${date===selected?'selected':''} ${enabled?'':'unavailable'}`},Number(date.slice(8)),
            h('span',{class:'day-marks'},day?.hasEvent&&h('i',{class:'event-mark'}),day?.hasTask&&h('i',{class:'task-mark'})));
        })));
  }));
}
function calendar(){
  const annual=mode==='year',year=viewMonth.slice(0,4),grid=annual?[]:calendarMonthGrid(viewMonth);
  const first=annual?year+'-01-01':grid[0].date,last=annual?year+'-12-31':grid.at(-1).date;
  const {status,result}=currentCalendar(first,last),today=dateKey(),weeks=[];
  const snapshot=store.state||state;
  const items=new Map((result?snapshot.items:[]).map(item=>[item.id,item]));
  const days=result?.days||grid;
  const isReadOnly=entry=>!!entry.warning||isProtectedItem(snapshot,items.get(entry.id));
  const previousLanes=new Map();
  for(let i=0;!annual&&i<days.length;i+=7){
    const week=days.slice(i,i+7);
    weeks.push(calendarWeek(week,result?.bars.filter(bar=>bar.weekStart===week[0].date)||[],today,isReadOnly,previousLanes));
  }
  const message={loading:'予定を集計中…',unavailable:'保存済みの予定を読み込めません。',error:'予定を集計できませんでした。'}[status]||'';
  const announcement=message||'予定の集計が完了しました。';
  if(calendarAnnouncement.textContent!==announcement)calendarAnnouncement.textContent=announcement;
  return h('section',{id:'schedule-calendar',class:'calendar','aria-label':'カレンダー',
    'data-calendar-status':status,'data-calendar-first':first,'data-calendar-last':last},
    h('div',{class:'calendar-heading'},h('h2',{},year,h('small',{},'年'),!annual&&Number(viewMonth.slice(5,7)),!annual&&h('small',{},'月')),
      h('div',{class:'segment'},textButton('月',{'data-mode':'month','aria-pressed':!annual}),textButton('年',{'data-mode':'year','aria-pressed':annual}))),
    h('div',{class:'calendar-nav'},textButton('‹',{'data-nav':'-1','aria-label':'前の'+(annual?'年':'月')}),textButton('›',{'data-nav':'1','aria-label':'次の'+(annual?'年':'月')})),
    h('p',{class:'calendar-status','aria-hidden':'true'},message),
    !annual&&h('div',{class:'weekdays'},WEEKDAYS.map((day,index)=>h('span',{class:'weekday-'+index},day))),
    annual?yearCalendar(year,days,today):h('div',{class:'days calendar-days','aria-busy':status==='loading'},weeks),
    result?.days.find(day=>day.date===selected)?.hasWarning&&h('p',{class:'calendar-warning-note'},'選択日に閲覧のみの予定があります。'),
    h('div',{class:'calendar-legend'},h('span',{},h('i',{class:'event-mark','aria-hidden':'true'}),'予定'),h('span',{},h('i',{class:'task-mark','aria-hidden':'true'}),'期限付きタスク')),
    (annual||year!==selected.slice(0,4))&&holidayYearNotice(viewMonth)&&hint(holidayYearNotice(viewMonth)));
}
function calendarFocus(root,control=document.activeElement){
  if(!root?.contains(control))return null;
  const attribute=['data-day','data-mode','data-nav','data-view-month','data-calendar-bar','data-more-day'].find(name=>control.hasAttribute(name));
  return attribute?{attribute,value:control.getAttribute(attribute)}:null;
}
function focusCalendarControl(focus,root=$('#schedule-calendar')){
  if(!root)return;
  const match=focus&&[...root.querySelectorAll('button['+focus.attribute+']:not(:disabled)')]
    .find(button=>button.getAttribute(focus.attribute)===focus.value);
  const fallback=root.querySelector('[data-day][aria-pressed="true"]:not(:disabled),[data-view-month="'+selected.slice(0,7)+'"]')||
    root.querySelector('[data-mode][aria-pressed="true"]:not(:disabled)');
  (match||fallback)?.focus({preventScroll:true});
}
function openEditorFrom(control,open){
  const calendarControl=calendarFocus($('#schedule-calendar'),control);
  const section=control.closest('.agenda')?'.agenda':control.closest('.selected-date-tasks')?'.selected-date-tasks':'main';
  open();
  if($('#editor').open&&(!control.closest('#editor')||!editorReturnFocus))
    editorReturnFocus={control,calendarControl,section};
}
function updateCalendar(){
  const previous=$('#schedule-calendar');
  if(!previous||view!=='home')return;
  const focused=calendarFocus(previous);
  const next=calendar();
  previous.replaceWith(next);bindCalendar(next);
  if(focused)focusCalendarControl(focused,next);
}
function bindCalendar(root){
  function move(delta){
    const anchor=mode==='year'&&[...root.querySelectorAll('[data-view-month]')].find(month=>month.getBoundingClientRect().bottom>0);
    const top=anchor&&anchor.getBoundingClientRect().top;
    const date=calendarUTC(viewMonth+'-01');
    date.setUTCMonth(date.getUTCMonth()+delta*(mode==='year'?12:1));
    viewMonth=clampDate(date.toISOString().slice(0,10)).slice(0,7);
    updateCalendar();
    if(anchor){
      const target=$('[data-view-month="'+viewMonth.slice(0,4)+anchor.dataset.viewMonth.slice(4)+'"]');
      if(target)window.scrollBy(0,target.getBoundingClientRect().top-top);
    }
  }
  let touch;
  root.addEventListener('touchstart',event=>{
    calendarSwipeUntil=0;
    if(event.touches.length!==1){touch=null;return;}
    touch=event.touches[0];
  },{passive:true});
  root.addEventListener('touchcancel',()=>{touch=null;},{passive:true});
  root.addEventListener('touchend',event=>{
    if(!touch||event.changedTouches.length!==1)return;
    const end=event.changedTouches[0],direction=calendarSwipeDirection(end.clientX-touch.clientX,end.clientY-touch.clientY);
    touch=null;
    if(direction){calendarSwipeUntil=performance.now()+350;move(direction);}
  },{passive:true});
  root.addEventListener('click',event=>{
    if((event.pointerType==='touch'||event.sourceCapabilities?.firesTouchEvents)&&performance.now()<calendarSwipeUntil){
      event.preventDefault();event.stopImmediatePropagation();
    }
  },true);
  root.querySelectorAll('[data-day],[data-mode],[data-nav],[data-view-month]').forEach(button=>button.onclick=()=>{
    if(button.disabled)return;
    if(button.dataset.nav){move(Number(button.dataset.nav));return;}
    if(button.dataset.day){selected=button.dataset.day;viewMonth=selected.slice(0,7);render();return;}
    const previous=mode;
    if(button.dataset.viewMonth){viewMonth=button.dataset.viewMonth;mode='month';}
    else mode=button.dataset.mode;
    if(previous!==mode){
      updateCalendar();
      const target=mode==='year'?$('[data-view-month="'+viewMonth+'"]'):$('#schedule-calendar');
      target?.scrollIntoView({block:'nearest'});
    }
  });
}
function eventRow(event){
  if(event.warning){
    const reason={
      anchor:'繰り返しの基準日と保存済み日時が一致しないため、編集対象を特定できません。',
      clock:'夏時間などによる時刻の切り替えで、この回の現地日時を安全に特定できません。',
      'end-limit':'この回の終了日時は対応範囲を超えています。'
    }[event.warning];
    return h('div',{class:'event event-readonly','data-agenda-warning':event.warning},h('div',{class:'event-body'},
      h('strong',{},event.title),
      h('small',{},'保存日時 '+event.storedStart+' 〜 '+event.storedEnd),
      event.warning!=='anchor'&&h('small',{},'この回の開始日時 '+event.start),
      h('small',{},reason+' 閲覧のみ')));
  }
  const time=event.allDay?'終日':event.start.slice(0,10)<selected?'継続中':event.start.slice(11);
  const end=event.allDay?'':event.end.slice(0,10)>selected?'翌日以降まで':event.end.slice(11);
  let subtitle=event.allDay?'日付だけの予定':event.repeat!=='none'?REPEATS[event.repeat]:'自分の時間';
  if(event.end.slice(0,10)>event.start.slice(0,10))subtitle+=' · '+fmt(event.allDay?previousLocalDate(event.end.slice(0,10)):event.end.slice(0,10),{month:'numeric',day:'numeric'})+'まで';
  if(isProtectedItem(state,event))subtitle+=' · 保護中（閲覧のみ）';
  return h('button',{class:'event','data-edit':event.id,'data-occurrence':event.exceptionDate??event.occurrence},h('div',{class:'event-time'},time,h('small',{},end)),h('div',{class:'event-body'},h('strong',{},event.title),h('small',{},subtitle)),h('span',{},'›'));
}
function home(due,someday,row){
  if(agendaDay!==selected||agendaItems!==state.items){
    agendaDay=selected;agendaItems=state.items;agendaCursors.length=1;
  }
  const {rows,next}=agendaPage(state.items,selected,agendaCursors.at(-1));
  const pageNumber=agendaCursors.length;
  const pageButton=(label,direction,disabled,change)=>{
    const button=textButton(label,{type:'button',class:'agenda-page-button',disabled,'data-agenda-page':direction,'aria-describedby':'agenda-page-position'});
    button.onclick=()=>{
      change();render();
      ($('.agenda-pages [data-agenda-page="'+direction+'"]:not(:disabled)')||$('.agenda-pages button:not(:disabled)'))?.focus();
    };
    return button;
  };
  const pagination=(pageNumber>1||next)&&h('div',{class:'agenda-pages',role:'group','aria-label':'予定一覧のページ'},
    pageButton('前へ','previous',pageNumber===1,()=>agendaCursors.pop()),
    h('span',{id:'agenda-page-position',role:'status'},pageNumber+'ページ'+(next?'':'（最終）')),
    pageButton('次へ','next',!next,()=>agendaCursors.push(next)));
  const virtual=validDate(selected)?[...virtualTaskOccurrences(state,selected,selected)]:[];
  const tasksById=new Map(due.map(task=>[task.id,task]));
  const registration=new Map(state.items.map(({id},index)=>[id,index]));
  const selectedTasks=[...due.filter(task=>task.due===selected),...virtual.map(task=>({...task,dueTime:tasksById.get(task.itemId)?.dueTime}))];
  selectedTasks.sort((a,b)=>compareTaskDeadlines(a,b)||registration.get(a.id??a.itemId)-registration.get(b.id??b.itemId));
  if(agendaDay!==expandedTaskDay)expandedTaskDay=undefined;
  const expanded=expandedTaskDay===selected;
  const visibleTasks=expanded?selectedTasks:selectedTasks.slice(0,HOME_TASK_LIMIT);
  const remaining=selectedTasks.length-HOME_TASK_LIMIT;
  const toggle=remaining>0&&textButton(expanded?'折りたたむ':'残り'+remaining+'件を表示',{
    type:'button',class:'due-button','data-task-expand':'','aria-expanded':expanded,'aria-controls':'selected-task-rows'});
  if(toggle)toggle.onclick=()=>{expandedTaskDay=expanded?undefined:selected;render();$('[data-task-expand]')?.focus();};
  const selectedLabel=fmt(selected,{year:'numeric',month:'short',day:'numeric'});
  const now=new Date(),overdueCount=due.filter(task=>taskOverdue(task,now)).length;
  const holiday=holidayName(selected),holidayNotice=holidayYearNotice(selected);
  return [calendar(),h('section',{class:'agenda home-list'},h('div',{class:'section-title'},h('h2',{},selectedLabel+'の予定'),h('span',{class:'count'},(pagination?'このページ ':'')+rows.length+'件')),
    holiday?h('p',{class:'holiday'},holiday):holidayNotice&&hint(holidayNotice),rows.length?rows.map(eventRow):empty('予定はありません'),pagination),
    h('section',{class:'tasks selected-date-tasks home-list'},h('h2',{},selectedLabel+'が期限のタスク',h('span',{class:'count'},selectedTasks.length+'件')),
      h('div',{id:'selected-task-rows'},visibleTasks.length?visibleTasks.map(task=>task.id?row(task):virtualTaskRow(task,tasksById.get(task.itemId))):empty('この日が期限のタスクはありません')),toggle),
    h('section',{class:'tasks home-list'},h('div',{class:'section-title due-title'},h('h2',{},'期限のあるタスク',h('span',{class:'count'},due.length+'件')),textButton('すべて見る ›',{class:'due-button','data-view':'due'})),overdueCount>0&&h('p',{class:'hint'},'期限超過 '+overdueCount+'件'),due.length?due.slice(0,HOME_TASK_LIMIT).map(row):empty('期限のあるタスクはありません')),
    exhaustedTaskList(),
    h('button',{class:'someday-card','data-view':'someday'},h('span',{class:'someday-symbol'},'☷'),h('span',{},h('strong',{},'いつかやる'),h('small',{},'思いついたことを、ひとまずここに。')),h('span',{class:'count'},someday.length),h('span',{},'›')),textButton('✓ 完了したタスクを見る',{class:'history-link action-card','data-view':'history'})];
}
const intro=(eyebrow,title,description)=>h('div',{class:'page-intro'},h('span',{class:'eyebrow'},eyebrow),h('h2',{},title),h('p',{},description));
function historyView(){
  const cutoff=new Date();cutoff.setDate(cutoff.getDate()-90);
  const records=state.history.filter(record=>showAllHistory||new Date(record.completedAt)>=cutoff).sort((a,b)=>b.completedAt.localeCompare(a.completedAt));
  const recurrences=taskRecurrences(state);
  const conflicts=new Set(state.items.filter(item=>recurrences.get(item.id)?.legacyConflict).map(item=>item.seriesId||item.id));
  const mappingConflicts=taskRuleMappingConflicts(state);
  const rows=records.map(record=>h('div',{class:'history-row'},h('span',{},record.restoredAt?'↶':'✓'),h('div',{},record.title,h('small',{},new Date(record.completedAt).toLocaleString('ja-JP',{hour12:false})+' 完了'+(record.restoredAt?' · 完了取り消し済み':'')),
    record.due&&h('small',{},'元の期限：'+record.due+(record.task?.dueTime?' '+record.task.dueTime:'')),!record.task&&h('small',{},'旧形式のため元タスクを特定できず復元できません'),
    conflicts.has(record.seriesId)&&h('small',{},'現行回と旧完了履歴に矛盾があるため復元を停止しています'),
    mappingConflicts.has(record.seriesId)&&h('small',{},'周期変更後の例外の対応先を確認できないため復元を停止しています')),
    record.task&&!record.restoredAt&&textButton('未完了に戻す',{class:'restore','data-restore':record.id,'data-blocked-occurrence':conflicts.has(record.seriesId)||mappingConflicts.has(record.seriesId)?'':null})));
  return [intro('LOOK HOW FAR YOU’VE COME','完了したタスク','完了履歴は削除期限を設けず端末内に保存します。'),hint(state.version===4?'完了を取り消すと、元の期限を持つ単発タスクとして戻ります。':'繰り返しの復元は、現在の未完了1件に統合し最新期限を維持します。'),h('label',{class:'history-toggle'},h('input',{type:'checkbox',id:'all-history',checked:showAllHistory}),' 90日より前の履歴も表示'),h('section',{class:'tasks'},rows.length?rows:empty((showAllHistory?'':'直近90日に')+'完了したタスクはありません'))];
}
function removalPanel(){
  if(!NOTIFICATIONS_ENABLED||window.location.origin!==TEST_ORIGIN)return null;
  const pending=store.removalStatus();
  if(state.version===3){
    const link=state.notificationLink;
    const rows=link.records.map(record=>h('div',{class:'removal-entry'},h('strong',{},record.desired.title),hint(record.desired.enabled?'希望状態：通知ON':'希望状態：通知休止'),hint('対象ID：'+record.itemId),hint('反映状態：'+({unverified:'未照合',active:'ON確認済み',inactive:'休止確認済み',unknown:'結果不明'}[record.status])),record.pending&&hint('依頼ID：'+record.pending.operationId+' ／ '+({pending:'未送信',unknown:'結果不明',suspended:'復元後の確認待ち'}[record.pending.status]))));
    return h('section',{class:'removal-panel'},h('h3',{},'通知休止・再開（v3）'),hint('アプリ内設定と依頼は保存済みです。世代対応ショートカットの実機検証が終わるまで送信しません。'),h('details',{},h('summary',{},'対象IDと連携状態を確認（'+link.records.length+'件）'),rows),hint('旧解除待ちID：'+link.legacyRemovals.length+'件（保留して保持）'));
  }
  if(!pending.unavailable&&!pending.entries.length)return null;
  return h('section',{class:'removal-panel'},h('h3',{},'通知の解除待ち'),hint('アプリ内の変更とApple側の解除は別です。解除用ショートカットは未有効です。IDは自動削除しません。'),pending.unavailable?hint('解除待ちを読み取れません。既存内容は削除せず、解除連携を停止しています。'):h('details',{},h('summary',{},pending.entries.length+'件の対象IDを確認'),pending.entries.map(entry=>h('div',{class:'removal-entry'},h('strong',{},entry.title),hint('対象ID：'+entry.itemId),hint('操作ID：'+entry.operationId),hint(entry.phase==='prepared'?'アプリ内変更の成否が未確定です。解除禁止。':removalEligible(entry,state)?'アプリ内の変更は保存確認済み。Apple側の解除は未確認。':'現在の予定と一致しません。解除禁止。'),h('button',{type:'button',class:'notification-button','data-removal':entry.operationId,disabled:!REMOVAL_READY||processing||storageBlocked||lastMutationFailed||!removalEligible(entry,state)},'解除連携（準備中）')))));
}
function render(){
  const previousCalendar=$('#schedule-calendar');
  const focusedCalendar=previousCalendar&&calendarFocus(previousCalendar);
  if(view!=='home'){
    calendarRequests.cancel();
    if(calendarAnnouncement.textContent)calendarAnnouncement.textContent='';
  }
  const recurrences=taskRecurrences(state);
  const row=task=>taskRow(task,recurrences.get(task.id));
  const due=state.items.filter(item=>item.type==='task'&&item.due).sort(compareTaskDeadlines);
  const someday=state.items.filter(item=>item.type==='task'&&!item.due).sort((a,b)=>Number(b.pinned)-Number(a.pinned));
  let content;
  if(view==='home')content=home(due,someday,row);
  else if(view==='due')content=[intro('ONE THING AT A TIME','期限のあるタスク','小さな一歩を、ひとつずつ。'),[...dueGroups(due)].map(([label,tasks])=>h('section',{class:'tasks'},h('h3',{},label),tasks.length?tasks.map(row):empty('該当するタスクはありません')))];
  else if(view==='someday'){
    const filtered=someday.filter(task=>task.title.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
    content=[intro('ROOM FOR POSSIBILITIES','いつかやる','まだ日付のない、あなたのアイデア。'),h('label',{class:'search'},h('span',{},'⌕'),h('input',{id:'search',type:'search',placeholder:'タスクを検索',value:search,'aria-label':'いつかやるを検索'})),h('div',{class:'tasks'},filtered.length?filtered.map(row):empty('タスクが見つかりません')),hint('◇ でピン留め。タップして期限を設定できます。')];
  }else content=historyView();
  const heading=view!=='home'&&textButton('← ホームに戻る',{class:'back','data-view':'home'});
  const reminderText={first:'データを変更しました。JSONバックアップを保存しておくと安心です。',due:'前回の保存確認から336時間以上経過し、データが変わっています。',clock:'時計が変わったため、バックアップからの経過時間を確認できません。'}[reminderKind];
  replace($('#app'),h('div',{class:'app-shell'},h('header',{class:'app-header'},h('div',{class:'brand'},h('span',{class:'brand-mark','aria-hidden':'true'}),h('h1',{},'マイスケジュール')),view==='home'&&textButton('今日へ',{class:'today-button','data-today':''})),h('main',{},heading,
    NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN&&h('section',{'aria-label':'ショートカット連携の検証'},h('button',{id:'shortcut-test',type:'button',class:'text-button action-card',disabled:state.version===3},'ショートカット連携テスト'),h('p',{class:'hint'},state.version===3?'旧形式の検証送信はv3では停止しています。':'架空の予定をJSONで渡します。通知日時は操作時から約10分後です。通知連携の成功は未確認です。')),
    upgrade.required&&h('section',{id:'upgrade-notice',class:'upgrade-notice',role:'region','aria-label':'更新後の確認'},h('h2',{},'更新後に一度、旧版の終了を確認してください'),h('p',{},'更新前から開いている他のタブ・ホーム画面版をすべて閉じ、新版を開き直してください。旧版は同じWeb Lockに参加しません。'),h('p',{},'この確認は自己申告です。旧版との競合を完全に検出・防止できるものではありません。'),h('label',{class:'backup-check'},h('input',{type:'checkbox',id:'upgrade-checked',checked:upgradeChecked,disabled:upgradeBusy}),' 旧版を終了し、新版を開き直したことを確認しました'),h('button',{id:'upgrade-confirm',disabled:upgradeBusy||!upgradeChecked},'確認を記録して案内を閉じる')),
    lastSaveWarning&&h('p',{class:'error',role:'status'},lastSaveWarning),
    !reminderDismissed&&reminderText&&h('section',{class:'backup-reminder'},h('p',{},reminderText),h('button',{id:'backup-reminder-open'},'バックアップを開く'),h('button',{id:'backup-dismiss'},'今回は閉じる')),
    !NOTIFICATIONS_ENABLED&&hasResultFragment(window.location.hash)&&h('p',{class:'error',role:'status'},'通知結果URLは基本機能先行版では処理しません。初期化・結果保存・自動繰り越しを停止しています。'),
    storageBlocked&&h('p',{class:'error'},store.status==='unverified'?'書き込みの成否は不確定です。この画面では通常操作・追加の復元を停止しています。バックアップ・復元から保持中の元データを退避してください。再読み込み・終了でメモリー上の退避対象は失われます。':'通常保存を停止しています。元データを削除・初期化せず保護しています。バックアップ・復元から状態を確認できます。'),content,view==='home'&&removalPanel(),view==='home'&&h('section',{class:'home-settings'},h('button',{id:'backup-open',type:'button',class:'backup-entry action-card'},'▣ バックアップ・復元'),NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN&&h('details',{},h('summary',{},'開発用の接続試験（架空予定のみ）'),h('button',{id:'connection-test-open',type:'button',class:'action-card'},'通知接続試験を開く'))),h('footer',{},h('span',{class:'local-dot'}),NOTIFICATIONS_ENABLED?' この端末だけに保存 · 架空データの試作品':' この端末内に保存 · 基本機能先行版',h('br'),h('small',{},'通知・ChatGPT連携は提供していません'))),h('div',{class:'add-dock'},h('button',{class:'add-button',id:'add'},'＋ ',h('span',{},'追加')))));
  bind();
  const itemsById=new Map(state.items.map(item=>[item.id,item]));
  const entry=$('#editor')?.entrySession;
  const waitingForRead=entry?.usedImport&&(calendarRefreshes>0||editorReadFailed);
  const canReadLegacy=storageBlocked&&store.status==='migration-required';
  document.querySelectorAll('#add,[data-complete],[data-restore],[data-pin],[data-edit],#entry-form .save,#delete,#batch-open').forEach(node=>{
    const readOnlyDetail=canReadLegacy&&node.dataset?.edit!==undefined;
    const itemId=node.dataset?.complete||node.dataset?.pin;
    node.disabled=processing||(storageBlocked&&!readOnlyDetail)||(waitingForRead&&node.closest('#entry-form'))||
      node.dataset?.blockedOccurrence!==undefined||!!(itemId&&isProtectedItem(state,itemsById.get(itemId)));
  });
  if(focusedCalendar)focusCalendarControl(focusedCalendar);
}
function bind(){
  if($('#shortcut-test'))$('#shortcut-test').onclick=()=>{
    if(!NOTIFICATIONS_ENABLED||window.location.origin!==TEST_ORIGIN)return;
    try{window.location.href=shortcutURL(createTestPayload());}catch{notify('連携データを作成できませんでした。ショートカットは起動していません');}
  };
  if($('#upgrade-checked'))$('#upgrade-checked').onchange=event=>{upgradeChecked=event.target.checked;$('#upgrade-confirm').disabled=upgradeBusy||!upgradeChecked;};
  if($('#upgrade-confirm'))$('#upgrade-confirm').onclick=async()=>{
    if(upgradeBusy)return;upgradeBusy=true;render();
    try{const result=await upgrade.acknowledge(upgradeChecked);notify(result.ok?'新版の利用確認を記録しました':result.message);if(result.ok)upgradeChecked=false;}
    finally{upgradeBusy=false;render();}
  };
  if($('#connection-test-open'))$('#connection-test-open').onclick=()=>connectionUI.open();
  if($('#backup-open'))$('#backup-open').onclick=()=>backupUI.open();
  document.querySelectorAll('[data-removal]').forEach(button=>button.onclick=()=>{try{if(!NOTIFICATIONS_ENABLED||processing||storageBlocked||lastMutationFailed)throw Error('Stopped');const url=removalURL({origin:window.location.origin,store,operationId:button.dataset.removal});window.location.href=url;}catch{notify('解除連携は未有効、または対象を確認できません。対象IDは保持しています');}});
  if($('#backup-reminder-open'))$('#backup-reminder-open').onclick=()=>backupUI.open();
  if($('#backup-dismiss'))$('#backup-dismiss').onclick=()=>{reminderDismissed=true;render();};
  document.querySelectorAll('[data-view]').forEach(button=>button.onclick=()=>{view=button.dataset.view;search='';render();window.scrollTo(0,0);});
  const calendarRoot=$('#schedule-calendar');
  if(calendarRoot)bindCalendar(calendarRoot);
  if($('[data-today]'))$('[data-today]').onclick=()=>{
    const keyboardFocus=document.activeElement===$('[data-today]');
    selected=clampDate(dateKey());viewMonth=selected.slice(0,7);render();
    const todayMonth=mode==='year'&&$('[data-view-month="'+viewMonth+'"]');
    if(todayMonth)todayMonth.scrollIntoView({block:'nearest'});
    if(keyboardFocus)(todayMonth||$('[data-today]'))?.focus({preventScroll:true});
  };
  const completeBase=state.version===4?taskViewBase:null,completeClock=completeBase&&taskViewClock;
  document.querySelectorAll('[data-complete]').forEach(button=>button.onclick=async()=>{
    if(!button.isConnected||button.disabled)return;
    const item=state.items.find(task=>task.id===button.dataset.complete);
    if(!item)return;
    const ok=state.version===4?await saveTaskOperation({kind:'complete',itemId:item.id,due:item.due,
      ...(item.repeat==='none'?{}:taskSlotRef(item))},completeBase,completeClock):await mutate(draft=>complete(draft,item.id));
    if(ok)notify('タスクを完了しました');
  });
  document.querySelectorAll('[data-restore]').forEach(button=>button.onclick=async()=>{
    const historyId=button.dataset.restore;
    const ok=state.version===4?await saveTaskOperation({kind:'undo-completion',historyId}):await mutate(draft=>restore(draft,historyId));
    if(ok)notify('未完了に戻しました');
  });
  document.querySelectorAll('[data-pin]').forEach(button=>button.onclick=async()=>{if(await mutate(draft=>{const task=draft.items.find(item=>item.id===button.dataset.pin);task.pinned=!task.pinned;}))render();});
  document.querySelectorAll('[data-edit]').forEach(button=>button.onclick=()=>{
    const item=state.items.find(item=>item.id===button.dataset.edit);
    if(item)openEditorFrom(button,()=>openEditor(item,button.dataset.occurrence));
    else notify('対象の項目が見つかりません。画面を開き直してください');
  });
  $('#add').onclick=()=>openEditorFrom($('#add'),()=>openEditor());
  if($('#search'))$('#search').oninput=event=>{const position=event.target.selectionStart;search=event.target.value;render();$('#search').focus();try{$('#search').setSelectionRange(position,position);}catch{}};
  if($('#all-history'))$('#all-history').onchange=event=>{showAllHistory=event.target.checked;render();};
}
function openEditor(original=null,occurrence=null,preferredScope=null){
  if(storageBlocked&&(!original||store.status!=='migration-required'))return;
  let entryBase=state.version===4?taskViewBase:store.token();
  const taskContext=state.version===4?{...taskViewClock}:taskOperationContext();
  const detachedOrigin=state.version===4&&original?.type==='task'?taskOrigin(original.id):null;
  const dialog=$('#editor');
  const session={isNew:!original,usedImport:false,rebase(){entryBase=store.token();}};
  dialog.entrySession=session;
  const hasOccurrence=original?.type==='event'&&(original.repeat!=='none'||original.exceptionDate!==undefined||occurrence!==null);
  const current=hasOccurrence?eventOccurrence(original,occurrence):null;
  const missingTarget='対象の回が見つかりません。予定を開き直してください';
  if(hasOccurrence&&!current){notify(missingTarget);return;}
  const assertTarget=items=>{
    if(!original)return;
    const item=items.find(item=>item.id===original.id);
    if(!item||item.type!==original.type||(hasOccurrence&&!eventOccurrence(item,occurrence)))throw Error(missingTarget);
  };
  const recurrence=original?.type==='task'?taskRecurrences(state).get(original.id):null;
  const protectedItem=isProtectedItem(state,original);
  if(store.status==='migration-required'||protectedItem||recurrence?.legacyConflict||recurrence?.ruleMappingSlots){
    const dates=current||original;
    const when=original.type==='task'?original.due||'期限なし':original.allDay?'終日 '+dates.start.slice(0,10)+' 〜 '+previousLocalDate(dates.end.slice(0,10)):dates.start+' 〜 '+dates.end;
    replace(dialog,h('div',{class:'backup-body'},h('h2',{},original.title),h('p',{},when),h('p',{},REPEATS[original.repeat]),
      store.status==='migration-required'&&h('p',{role:'status'},'保存形式の移行が完了していないため、閲覧のみできます。'),
      recurrence?.legacyConflict&&h('p',{role:'status'},'同じ系列・期限の旧完了履歴があります。発生回を特定できないため、タスクと履歴を保持して操作を停止しています。'),
      recurrence?.ruleMappingSlots&&h('p',{role:'status'},`系列「${original.seriesId||original.id}」の発生回 ${recurrence.ruleMappingSlots.join('、')} は、周期変更後の例外の対応先を確認できないため操作を停止しています。`),
      protectedItem&&h('p',{role:'status'},PROTECTED_ITEM_MESSAGE),
      h('button',{type:'button',id:'protected-close',class:'action-card'},'閉じる')));
    $('#protected-close').onclick=()=>dialog.close();dialog.showModal();return;
  }
  let type=original?.type||'event';
  const noNext=original?.type==='task'&&original.repeat!=='none'&&recurrence?.due===null;
  const data=original?structuredClone(original):{id:newId(),title:'',...defaults(selected),allDay:false,due:null,pinned:false,repeat:'none',excluded:[]};
  if(current){data.start=current.start;data.end=current.end;}
  function draw(){
    const input=(name,value,attributes={})=>h('input',{name,value,...attributes});
    const select=(name,options)=>h('select',{name},options.map(([value,label,selected])=>h('option',{value,selected},label)));
    const dateInput=name=>input(name,data.allDay?(name==='end'?previousLocalDate(data.end.slice(0,10)):data.start.slice(0,10)):data[name],{type:data.allDay?'date':'datetime-local',step:data.allDay?1:600,min:MIN_DATE+(data.allDay?'':'T00:00'),max:data.allDay?MAX_DATE:name==='end'?MAX_EVENT_END:MAX_DATE+'T23:59',required:true});
    const fields=type==='event'?[h('label',{class:'toggle-row'},'終日',h('input',{name:'allDay',type:'checkbox',checked:data.allDay})),h('label',{},'開始',dateInput('start')),h('label',{},'終了',dateInput('end')),hint(data.allDay?'終了日を含みます':'24時間表記 · 通常は10分単位')]:[h('label',{},'期限 ',h('span',{class:'optional'},'任意'),input('due',data.due||'',{type:'date',min:MIN_DATE,max:MAX_DATE})),hint('名称だけでも保存できます。期限なしは「いつかやる」へ。')];
    const repeat=select('repeat',Object.entries(type==='task'&&state.version===4?TASK_REPEATS:REPEATS)
      .filter(([key])=>(!data.exceptionDate||key==='none')&&(!detachedOrigin||key==='none'))
      .map(([key,label])=>[key,label,data.repeat===key]));
    const details=h('details',{},h('summary',{},'詳細設定'),h('label',{},'繰り返し',repeat),type==='event'&&h('label',{class:'toggle-row'},'1分単位で入力',h('input',{type:'checkbox',id:'minute-step'})),hint('毎月・毎年は基準日を維持し、存在しない日は月末にします。日付は2000〜2100年、予定は最大366日間です。'));
    const allByDefault=preferredScope==='all'||noNext;
    const range=original&&original.repeat!=='none'?h('label',{},'繰り返しの変更範囲',select('scope',[['one','今回だけ',!allByDefault],['all','すべて',allByDefault]])):null;
    const deleteRange=original?.exceptionDate?[h('label',{},'削除の範囲',select('deleteScope',[['one','この例外予定だけ',true],['all','元シリーズとすべての例外予定',false]])),hint('保存はこの例外予定だけを変更します。元シリーズとの関連付けは維持します。')]:null;
    const supportsNotification=NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN&&type==='event'&&data.repeat==='none'&&data.eventSeriesId===undefined&&data.exceptionDate===undefined;
    const setting=notificationSettings(data);
    const notification=supportsNotification&&h('section',{'aria-label':'予定の通知設定'},h('h3',{},'通知設定（テスト）'),h('label',{},input('notifyEnabled','',{id:'event-notify-enabled',type:'checkbox',checked:setting.enabled}),' 通知する'),h('label',{},'通知日時（端末の現地時刻）',input('notifyLocal',setting.enabled?stamp(new Date(setting.notifyAt)):data.start.slice(0,16),{id:'event-notify-at',type:'datetime-local',step:60,min:'2000-01-01T00:00',max:'2099-12-31T23:59',disabled:!setting.enabled})),hint('通知日時は開始日時の変更には追従しません。保存はアプリ内だけです。通知連携を保存するとv3になります。旧版では読めません。更新前の他のタブ・ホーム画面版は閉じてください。'),hint('通知の変更は保存後に連携してください。通知OFF・予定削除では解除待ちIDを保持します。解除用ショートカットの準備中はApple側を手動で確認・解除してください。'),original&&h('div',{},h('p',{},original.notification?.enabled?'アプリ内：通知設定保存済み。リマインダーへの反映結果は未確認です。':'アプリ内：通知なし。以前のリマインダーが残っている可能性があります。'),h('label',{},h('input',{id:'event-notify-confirm',type:'checkbox'}),' 架空の予定であり、保存済みのタイトル・ID・通知日時を渡すことを確認しました'),textButton('🔔 保存済み設定を通知連携する',{id:'event-shortcut',type:'button',class:'notification-button',disabled:!V3_READY||processing||storageBlocked||lastMutationFailed||!original.notification?.enabled}),h('p',{id:'event-shortcut-status',role:'status'},'世代対応ショートカットの検証待ちです。送信は無効です。通知OFFはアプリ内で保存できますが、iPhone側の休止はまだ実行しません。')));
    let importEntry;
    if(!original){
      const entry=textButton('まとめて取り込む',{id:'batch-open',type:'button',class:'batch-secondary',
        disabled:storageBlocked||session.usedImport&&(calendarRefreshes>0||editorReadFailed)});
      entry.onclick=()=>{
        session.usedImport=true;
        batchImport.open(entry,()=>{
          if(dialog.open&&dialog.entrySession===session&&store.status==='ready'&&!calendarRefreshes&&!editorReadFailed)
            session.rebase();
        });
      };
      importEntry=h('div',{class:'batch-entry'},entry);
    }
    const form=h('form',{id:'entry-form'},h('div',{class:'sheet-handle'}),h('div',{class:'sheet-heading'},h('h2',{id:'editor-title'},original?'編集':'新しく追加'),textButton('×',{type:'button',class:'close',id:'close','aria-label':'閉じる'})),importEntry,h('label',{class:'title-input'},h('span',{},'名称'),input('title',data.title,{maxlength:160,required:true,placeholder:type==='event'?'どんな予定？':'やることをひとつ'})),h('div',{class:'entry-fields'},fields,details,range,deleteRange,notification,h('p',{id:'form-error',class:'error',role:'alert'})),h('div',{class:'sheet-bottom'},!original&&h('div',{class:'segment type-switch'},textButton('予定',{type:'button','data-type':'event','aria-pressed':type==='event'}),textButton('タスク',{type:'button','data-type':'task','aria-pressed':type==='task'})),h('button',{class:'save',type:'submit'},original?'変更を保存':'保存する',h('span',{},'✓')),original&&textButton('この項目を削除',{type:'button',class:'delete',id:'delete'})));
    replace(dialog,form);
    if(type==='task'&&original&&state.version===4){
      const series=taskSeriesFor(original),origin=detachedOrigin,fields=form.querySelector('.entry-fields');
      const extra=taskSeriesDetails(series,original,entryBase,taskContext);
      if(extra)fields.append(extra);
      if(origin?.itemId||origin?.exhaustedTask){
        const exception=origin.exceptions.find(value=>value.taskId===original.id);
        const due=taskOccurrenceDate(origin,exception.slotNo);
        const cancel=textButton('個別変更を取り消す',{type:'button',disabled:!due||due<taskContext.day||exception.originalDue<taskContext.day});
        cancel.onclick=async()=>{if(await reinstateTask(origin,exception,entryBase,taskContext))dialog.close();};
        fields.append(cancel);
      }
    }
    if(noNext)form.querySelector('.entry-fields').prepend(h('p',{class:'hint'},'対応範囲内に次回なし。期限や繰り返しを変更できます。'));
    const deadline=type==='task'&&state.version===4?taskTimeFields(form.elements.due,data.dueTime,details):null;
    function capture(){
      const values=new FormData(form);data.title=values.get('title');data.repeat=values.get('repeat');
      if(supportsNotification){const setting=notificationFromLocal($('#event-notify-enabled').checked,$('#event-notify-at').value,original?.notification);if(setting.enabled||data.notification!==undefined)data.notification=setting;}
      if(type!=='event'||data.repeat!=='none'){if(data.notification?.enabled)throw Error('先に通知を解除し、Apple側のリマインダーも確認してください');delete data.notification;}
      if(type==='task'){
        data.due=values.get('due')||null;
        const value=deadline?.value();
        if(value!==undefined)data.dueTime=value;
        else delete data.dueTime;
      }
      else{
        data.allDay=form.elements.start.type==='date';
        const start=values.get('start'),end=values.get('end');
        if(data.allDay){
          data.start=start+'T00:00';
          if(end!==previousLocalDate(data.end.slice(0,10)))data.end=addDays(end,1)+'T00:00';
        }else{data.start=start;data.end=end;}
      }
    }
    if($('#event-notify-enabled'))$('#event-notify-enabled').onchange=()=>{$('#event-notify-at').disabled=!$('#event-notify-enabled').checked;};
    $('#close').onclick=()=>dialog.close();
    document.querySelectorAll('[data-type]').forEach(button=>button.onclick=()=>{try{capture();type=button.dataset.type;if(type==='event'&&data.repeat==='month-end')data.repeat='none';if(!data.start)Object.assign(data,defaults(selected),{allDay:false});draw();}catch(error){$('#form-error').textContent=error.message;}});
    if(type==='event'){
      const timeControls=data.allDay?null:enhanceTimeFields(form);
      form.elements.start.onchange=()=>{
        const start=form.elements.start.value;if(!start)return;
        try{
          if(data.allDay){const duration=Math.max(0,Math.round((localDate(form.elements.end.value)-localDate(data.start.slice(0,10)))/86400000));form.elements.end.value=addDays(start,duration);}
          else form.elements.end.value=shiftEnd(data.start,form.elements.end.value,start);
          data.start=start+(data.allDay?'T00:00':'');timeControls?.refresh();dateControls.refresh();
        }catch(error){$('#form-error').textContent=error.message;}
      };
      form.elements.allDay.onchange=()=>{try{const allDay=form.elements.allDay.checked;capture();data.allDay=allDay;if(allDay){data.start=data.start.slice(0,10)+'T00:00';data.end=addDays(data.start.slice(0,10),1)+'T00:00';}else Object.assign(data,defaults(data.start.slice(0,10)));draw();}catch(error){$('#form-error').textContent=error.message;}};
      if(timeControls){$('#minute-step').checked=timeControls.precise;$('#minute-step').onchange=event=>timeControls.setPrecise(event.target.checked);}
    }
    const dateControls=enhanceDateFields(form,{picker:true});
    if($('#event-shortcut'))$('#event-shortcut').onclick=()=>{
      try{
        capture();
        if(JSON.stringify(data)!==JSON.stringify(original))throw Error('変更を先に保存し、予定を開き直してください');
        if(!NOTIFICATIONS_ENABLED||!V3_READY||processing||storageBlocked||lastMutationFailed||!$('#event-notify-confirm').checked)throw Error('世代対応の受信側を未検証です');
        const url=v3URL({origin:window.location.origin,store,itemId:original.id});
        $('#event-shortcut-status').textContent='ショートカットの起動を要求します。リマインダーへの反映・通知受信は未確認です。';
        window.location.href=url;
      }catch{$('#event-shortcut-status').textContent='連携を開始できません。変更の保存・保存状態・未来の通知日時・架空予定の確認を見直し、必要なら予定を開き直してください。';}
    };
    const scope=()=>form.elements.deleteScope?.value||form.elements.scope?.value||'all';
    if($('#delete'))$('#delete').onclick=async()=>{
      try{
        assertTarget(state.items);
        const deletionScope=scope(),expected=JSON.stringify(state.items.find(item=>item.id===original.id));
        if(!await confirmDeletion(original,deletionScope,occurrence))return;
        if(state.version===4&&original.type==='task'&&(original.repeat!=='none'||detachedOrigin)){
          const command=original.repeat==='none'?{kind:'remove-detached',itemId:original.id}:
            {kind:deletionScope==='one'?'omit':'remove-series',...taskSlotRef(original)};
          if(await saveTaskOperation(command,entryBase,taskContext))dialog.close();
          return;
        }
        if(await mutate(draft=>{
          assertTarget(draft.items);
          if(JSON.stringify(draft.items.find(item=>item.id===original.id))!==expected)throw Error('項目が変更されました。開き直してから削除してください');
          removeItem(draft,original.id,deletionScope,occurrence);
        },entryBase)){dialog.close();render();notify('削除しました');}
      }catch(error){$('#form-error').textContent=error.message;}
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      try{
        if(session.usedImport&&(calendarRefreshes>0||editorReadFailed))throw Error('保存先を確認できるまで登録を停止しています');
        assertTarget(state.items);
        capture();const date=type==='event'?data.start:data.due||selected;
        const keepTaskAnchor=type==='task'&&original&&data.due===original.due&&data.repeat===original.repeat;
        const one=original&&original.repeat!=='none'&&scope()==='one';
        const keepEventAnchor=type==='event'&&current&&!one&&data.repeat===original.repeat&&
          (original.repeat!=='none'||original.exceptionDate!==undefined)&&date.slice(0,10)===current.start.slice(0,10);
        const dueDay=Number(date.slice(8,10)),dueMonth=Number(date.slice(5,7));
        let item={...data,type,title:data.title.trim()};
        if(type!=='task')delete item.dueTime;
        if(!keepEventAnchor){
          item.anchorDay=keepTaskAnchor?(original.anchorDay??dueDay):dueDay;
          item.anchorMonth=keepTaskAnchor?(original.anchorMonth??dueMonth):dueMonth;
        }
        validateItem(item);
        if(type==='task'&&state.version===4&&(item.repeat!=='none'||original?.repeat&&original.repeat!=='none'||detachedOrigin)){
          let command;
          if(original?.repeat&&original.repeat!=='none'){
            const ref=taskSlotRef(original);
            command=one?{kind:'detach',...ref,title:item.title,newDue:item.due,dueTime:item.dueTime}:
              {kind:'edit-series',...ref,title:item.title,newDue:item.due,repeat:item.repeat,dueTime:item.dueTime};
            if(!one&&(item.repeat!==original.repeat||item.due!==original.due)&&
              await chooseTaskAction('系列全体を変更',`新しい初回期限 ${item.due||'なし'}。完了履歴と独立タスクは保持します。`,[['save','変更する']])!=='save')return;
          }else if(detachedOrigin)command={kind:'edit-detached',itemId:original.id,title:item.title,newDue:item.due,dueTime:item.dueTime};
          else command={kind:'add-series',itemId:original?.id,title:item.title,due:item.due,repeat:item.repeat,dueTime:item.dueTime};
          if(await saveTaskOperation(command,entryBase,taskContext))dialog.close();
          return;
        }
        if(one){item={...item,id:newId(),repeat:'none',excluded:[]};delete item.seriesId;}
        else if(original&&original.repeat!=='none'&&type==='event'&&current){
          if(item.start===current.start&&item.end===current.end&&item.allDay===original.allDay){
            item.start=original.start;item.end=original.end;
          }else{
            const days=Math.round((localDate(item.start.slice(0,10))-localDate(occurrence))/86400000);
            const start=addDays(original.start.slice(0,10),days)+item.start.slice(10);
            item.end=shiftEnd(item.start,item.end,start);item.start=start;
          }
          if(!keepEventAnchor){item.anchorDay=Number(item.start.slice(8,10));item.anchorMonth=Number(item.start.slice(5,7));}
        }
        if(await mutate(draft=>{assertTarget(draft.items);if(item.notification!==undefined)draft.version=Math.max(draft.version,2);if(one){if(type==='event')editEventOccurrence(draft,original.id,item,occurrence);else{removeItem(draft,original.id,scope());draft.items.push(item);}}else if(original){draft.items=draft.items.map(existing=>existing.id===item.id?item:existing);}else{draft.items.push(item);}rollTasks(draft);},entryBase)){dialog.close();render();notify(NOTIFICATIONS_ENABLED?'アプリ内に保存しました。通知の反映は別操作です':'保存と読み戻し確認が完了しました');if(NOTIFICATIONS_ENABLED&&window.location.origin===TEST_ORIGIN&&eligibleEvent(item)&&item.notification?.enabled)openEditor(store.state.items.find(saved=>saved.id===item.id));}
      }catch(error){$('#form-error').textContent=error.message;}
    };
  }
  draw();dialog.showModal();
}
$('#editor').addEventListener('click',event=>{if(event.target===$('#editor')){const rect=event.target.getBoundingClientRect();if(event.clientY<rect.top||event.clientX<rect.left||event.clientX>rect.right)event.target.close();}});
$('#editor').addEventListener('close',event=>{
  if(event.target.open)return;
  const origin=editorReturnFocus;
  editorReturnFocus=undefined;
  if(!origin||document.activeElement?.closest('dialog[open]'))return;
  const {control,calendarControl,section}=origin;
  if(calendarControl){focusCalendarControl(calendarControl);return;}
  const match=control.dataset.edit&&[...document.querySelectorAll(section+' [data-edit]:not(:disabled)')]
    .find(button=>button.dataset.edit===control.dataset.edit&&button.dataset.occurrence===control.dataset.occurrence);
  const target=control.isConnected&&!control.disabled?control:match||(control.id==='add'&&$('#add'));
  if(target&&!target.disabled)target.focus({preventScroll:true});
  else if($('#schedule-calendar'))focusCalendarControl(null);
  else $('.back')?.focus({preventScroll:true});
});
async function refreshAndRoll(){
  const readClock=taskOperationContext();
  if(!sameTaskClock(readClock,refreshClock))calendarRequests.cancel(true);
  scheduleDateRefresh();
  const editor=$('#editor'),initialSession=editor.open?editor.entrySession:null;
  const generation=++editorReadGeneration;
  calendarRefreshes++;
  updateCalendar();
  const revision=store.revision;
  if(initialSession?.usedImport){
    $('#entry-form .save').disabled=true;
    $('#batch-open').disabled=true;
  }
  let readFailed=true;
  try{
    upgrade.refresh();
    const result=await refreshNotificationStore(store,()=>window.location.hash);
    if(result.ok&&store.status==='ready'&&generation===editorReadGeneration&&sameTaskClock(readClock,taskOperationContext()))
      taskViewClock=readClock;
    calendarReadFailed=false;
    readFailed=store.status!=='ready';
    if(revision!==store.revision){
      cancelTaskChoice();
      if(editor.open&&!editor.entrySession?.usedImport&&
        (editor.entrySession===initialSession||!editor.entrySession?.isNew))editor.close();
    }
    if(!result.ok)notify(result.message);
  }catch{calendarReadFailed=true;calendarRequests.cancel(true);notify('保存領域の確認を完了できませんでした');}
  finally{
    calendarRefreshes--;
    if(generation===editorReadGeneration)editorReadFailed=readFailed;
    if(!calendarRefreshes){
      if(!editorReadFailed&&store.status==='ready'&&editor.open&&editor.entrySession?.usedImport)
        editor.entrySession.rebase();
      batchImport.changed(editorReadFailed);
    }
  }
  updateApp();
}
function scheduleDateRefresh(){
  clearTimeout(dayRefreshTimer);
  const now=new Date(),next=new Date(now);
  refreshClock=taskOperationContext(now);
  next.setHours(24,0,0,0);
  dayRefreshTimer=setTimeout(refreshAndRoll,Math.max(100,next.getTime()-now.getTime()));
  dayRefreshTimer?.unref?.();
}
function scheduleDeadlineRefresh(){
  clearTimeout(deadlineRefreshTimer);
  const now=new Date(),today=dateKey(now);
  const timed=state.items.filter(item=>item.type==='task'&&item.due===today&&item.dueTime);
  const tick=()=>{
    if(document.hidden)return;
    const context=taskOperationContext();
    if(refreshClock.day!==context.day||refreshClock.zone!==context.zone){refreshAndRoll();return;}
    const current=new Date();
    if(timed.some(item=>taskOverdue(item,now)!==taskOverdue(item,current)))render();
    scheduleDeadlineRefresh();
  };
  deadlineRefreshTimer=setTimeout(tick,60001-(now.getSeconds()*1000+now.getMilliseconds()));
  deadlineRefreshTimer?.unref?.();
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshAndRoll();});
window.addEventListener('pageshow',event=>{if(event.persisted)refreshAndRoll();});
window.addEventListener('focus',()=>{
  const context=taskOperationContext();
  if(refreshClock.day!==context.day||refreshClock.zone!==context.zone)refreshAndRoll();
  else if(state.items.some(item=>item.type==='task'&&item.due===context.day&&item.dueTime)){render();scheduleDeadlineRefresh();}
  else if(calendarTimeZone!==context.zone)updateCalendar();
  batchImport.changed();
});
window.addEventListener('storage',event=>{
  if(event.key===UPGRADE_KEY){upgrade.refresh();render();}
  else if(event.key===null||event.key===store.dataKey||event.key===store.metaKey||event.key===REMOVAL_KEY||
    store.upgradeV4&&(event.key===V4_STATE_KEY||event.key===STORAGE_KEY&&store.readKey===STORAGE_KEY))refreshAndRoll();
});
render();
const bootResult=await bootNotificationStore(store,()=>window.location.hash);
calendarBooting=false;
if(!bootResult.ok)notify(bootResult.message);
updateApp();
if(store.upgradeV4)scheduleDateRefresh();

if(NOTIFICATIONS_ENABLED){
  window.addEventListener('hashchange',()=>connectionUI.receiveLocation());
  window.addEventListener('pageshow',()=>connectionUI.receiveLocation());
  await connectionUI.receiveLocation();
}
