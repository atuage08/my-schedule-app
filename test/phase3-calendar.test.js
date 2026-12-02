import assert from 'node:assert/strict';
import test from 'node:test';
import {calendarMonthGrid,calendarSummary,calendarSummaryAsync,calendarSwipeDirection,compareTaskDeadlines,dueGroups,taskOverdue} from '../src/model.js';
import {holidayName,holidayYearNotice} from '../src/holidays.js';

test('uncovered years show a notice and do not infer holiday dates or names',()=>{
  for(const date of ['1954-12-31','2028-01-01','2028-02-29','2100-12-31']){
    assert.equal(holidayName(date),undefined);
    assert.equal(holidayYearNotice(date),date.slice(0,4)+'年の日本の祝日は未登録です。');
  }
});

test('all 2026 and 2027 dates and names agree with the Cabinet Office annual tables',()=>{
  // https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html
  const expected={
    2026:'01-01 元日|01-12 成人の日|02-11 建国記念の日|02-23 天皇誕生日|03-20 春分の日|04-29 昭和の日|05-03 憲法記念日|05-04 みどりの日|05-05 こどもの日|05-06 休日|07-20 海の日|08-11 山の日|09-21 敬老の日|09-22 休日|09-23 秋分の日|10-12 スポーツの日|11-03 文化の日|11-23 勤労感謝の日',
    2027:'01-01 元日|01-11 成人の日|02-11 建国記念の日|02-23 天皇誕生日|03-21 春分の日|03-22 休日|04-29 昭和の日|05-03 憲法記念日|05-04 みどりの日|05-05 こどもの日|07-19 海の日|08-11 山の日|09-20 敬老の日|09-23 秋分の日|10-11 スポーツの日|11-03 文化の日|11-23 勤労感謝の日'
  };
  for(const [year,table] of Object.entries(expected)){
    const observed=[];
    for(let month=1;month<=12;month++){
      const prefix=year+'-'+String(month).padStart(2,'0');
      for(const {date} of calendarMonthGrid(prefix)){
        if(date.startsWith(prefix)&&holidayName(date))observed.push(date.slice(5)+' '+holidayName(date));
      }
    }
    assert.equal(observed.join('|'),table);
    assert.equal(holidayYearNotice(year+'-01-01'),'');
  }
  assert.equal(holidayName('2027-02-28'),undefined);
  assert.equal(holidayName('2000-01-01'),'元日');
  assert.equal(holidayName('2024-02-29'),undefined);
});

test('Sunday month grids use four, five or six weeks and preserve adjacent dates',()=>{
  assert.deepEqual(['2026-02','2024-02','2026-08'].map(month=>calendarMonthGrid(month).length),[28,35,42]);
  assert.equal(calendarMonthGrid('2024-02')[0].date,'2024-01-28');
  assert.ok(calendarMonthGrid('2024-02').some(day=>day.date==='2024-02-29'));
  assert.equal(calendarMonthGrid('2025-01')[0].date,'2024-12-29');
});

test('annual marks include on-demand virtual due dates far beyond three calendar months',()=>{
  const item={id:'fictional-daily',title:'架空の年表示',type:'task',due:'2026-01-01',repeat:'daily',excluded:[],pinned:false};
  const state={version:4,items:[item],taskSeries:[],history:[]};
  const {days,bars}=calendarSummary(state.items,'2026-01-01','2026-12-31',{state,marksOnly:true});
  assert.equal(days.length,365);
  assert.equal(days.at(-1).hasTask,true);
  assert.equal(days.at(-1).top.length,0);
  assert.deepEqual(bars,[]);
});

test('annual marks project 1000 daily series without retaining individual entries',()=>{
  const items=Array.from({length:1000},(_,index)=>({id:'daily-'+index,title:'架空の毎日タスク',type:'task',
    due:'2100-01-01',repeat:'daily',excluded:[],pinned:false}));
  const state={version:4,items,taskSeries:[],history:[]};
  const {days,bars}=calendarSummary(items,'2100-01-01','2100-12-31',{state,marksOnly:true});
  assert.ok(days.every(day=>day.hasTask&&!day.hasEvent&&day.top.length===0));
  assert.deepEqual(bars,[]);
  assert.ok(items.every(item=>item.due==='2100-01-01'));
});

test('annual marks preserve disjoint event days and exclude midnight end dates',()=>{
  const event=(id,start,end)=>({id,type:'event',title:id,start,end,allDay:false,repeat:'none',excluded:[]});
  const items=[event('before','2023-12-30T08:00','2024-01-03T00:00'),
    event('later','2024-12-30T09:00','2025-01-01T00:00')];
  const {days}=calendarSummary(items,'2024-01-01','2024-12-31',{marksOnly:true});
  assert.deepEqual(days.filter(day=>day.hasEvent).map(day=>day.date),['2024-01-01','2024-01-02','2024-12-30','2024-12-31']);
});

test('the swipe threshold rejects vertical and short gestures',()=>{
  assert.equal(calendarSwipeDirection(-60,15),1);
  assert.equal(calendarSwipeDirection(60,15),-1);
  assert.equal(calendarSwipeDirection(90,80),0);
  assert.equal(calendarSwipeDirection(30,0),0);
});

test('overlapping bars count hidden events and resume at the next visible interval',()=>{
  const event=(id,start,end)=>({id,type:'event',title:id,start,end,repeat:'none',excluded:[],allDay:false});
  const items=[
    event('long','2026-11-01T08:00','2026-11-05T09:00'),
    event('short','2026-11-01T07:00','2026-11-02T00:00'),
    event('middle','2026-11-02T08:00','2026-11-04T09:00'),
    event('later','2026-11-02T09:00','2026-11-05T00:00')
  ];
  const {days,bars}=calendarSummary(items,'2026-11-01','2026-11-07',{sunday:true});
  assert.equal(days[1].totalCount,3);
  assert.equal(days[1].hiddenCount,1);
  assert.deepEqual(days[1].top.map(entry=>entry.id),['long','later']);
  assert.equal(days[4].totalCount,1);
  assert.equal(bars.find(bar=>bar.entry.id==='later').lastDay,'2026-11-04');
  assert.equal(bars.find(bar=>bar.entry.id==='long').firstColumn,0);
});

test('timed tasks compete with timed events before date-only tasks and single-day all-day events',()=>{
  const due='2026-11-03', task=(id,dueTime)=>({id,type:'task',title:id,due,...(dueTime?{dueTime}:{}),pinned:false,repeat:'none',excluded:[]});
  const event=(id,start,end,allDay=false)=>({id,type:'event',title:id,start,end,allDay,repeat:'none',excluded:[]});
  const items=[task('date-only'),task('first','00:00'),task('last','23:59'),
    event('timed',due+'T12:30',due+'T13:30'),event('all-day',due+'T00:00','2026-11-04T00:00',true)];
  const day=calendarSummary(items,due,due,{sunday:true}).days[0];
  assert.deepEqual(day.top.map(entry=>entry.id),['first','timed']);
  assert.equal(day.hiddenCount,3);
  const now=new Date(2026,10,3,12,0);
  assert.equal(taskOverdue(task('date-only'),now),false);
  assert.equal(taskOverdue(task('noon','12:00'),now),false);
  assert.equal(taskOverdue(task('noon','12:00'),new Date(+now+1)),true);
  assert.deepEqual(items.filter(item=>item.type==='task').sort(compareTaskDeadlines).map(item=>item.id),['first','last','date-only']);
  assert.deepEqual(dueGroups(items,due,now).get('期限超過').map(item=>item.id),['first']);
});

test('monthly projection agrees across slicing, including virtual, excluded and completed slots',async()=>{
  const item={id:'review-series',title:'架空タスク',type:'task',due:'2026-12-01',dueTime:'08:00',repeat:'daily',
    excluded:['2026-12-04'],pinned:false};
  const event={id:'review-event',title:'架空の複数日予定',type:'event',repeat:'none',allDay:false,excluded:[],
    start:'2026-12-01T09:00',end:'2026-12-05T00:00'};
  const series={seriesId:item.id,itemId:item.id,currentSlot:0,
    rules:[{fromSlot:0,base:item.due,repeat:'daily',anchorDay:1,anchorMonth:12,generation:'review-rule'}],
    exceptions:[{slotNo:2,kind:'deleted',originalDue:'2026-12-03',taskId:null}]};
  const state={version:4,items:[item,event],taskSeries:[series],history:[{occurrence:{seriesId:item.id,slotNo:1}}]};
  const bounds=['2026-12-01','2026-12-05'],options={sunday:true,state};
  const expected=calendarSummary(state.items,...bounds,options);
  assert.deepEqual(await calendarSummaryAsync(state.items,...bounds,options),expected);
  assert.deepEqual(expected.days.map(day=>[day.totalCount,day.hiddenCount,day.hasEvent,day.hasTask]),
    [[2,0,true,true],[1,0,true,false],[1,0,true,false],[1,0,true,false],[1,0,false,true]]);
  assert.equal(expected.days[4].top[0].virtual.slotNo,4);
  assert.equal(expected.bars[0].lastDay,'2026-12-04');
});
