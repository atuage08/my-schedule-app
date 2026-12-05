import { MIN_DATE, MAX_DATE, MAX_EVENT_END, calendarMonthGrid, calendarSwipeDirection, dateKey, validDate } from './model.js';
import {holidayName,holidayYearNotice} from './holidays.js';
const padded = n => String(n).padStart(2, '0');

function timeOption(n, unit) {
  const option = document.createElement('option');
  option.value = padded(n);
  option.textContent = option.value + unit;
  return option;
}

// A date-only value is a calendar day, not an instant in the device time zone.
export function dateHint(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < MIN_DATE || value > MAX_DATE) return '';
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  return value.replaceAll('-', '/') + '（' + '日月火水木金土'[date.getUTCDay()] + '）';
}

const dateHints = new WeakMap();
const datePickers = new WeakMap();
function refreshDateHint(input) {
  const hint = dateHints.get(input);
  if (hint) {
    hint.textContent = input.validity.valid ? dateHint(input.value) : '';
    hint.hidden = !hint.textContent;
  }
}

function attachDatePicker(input) {
  const doc=input.ownerDocument;
  const make=(tag,text,className)=>{
    const node=doc.createElement(tag);
    node.textContent=text;
    if(className)node.className=className;
    if(tag==='button')node.type='button';
    return node;
  };
  const label=input.closest('label');
  const controls=make('div','','date-picker-controls');
  const toggle=make('button','カレンダーから選ぶ','date-picker-toggle');
  toggle.setAttribute('aria-expanded','false');
  const panel=make('div','','date-picker');
  panel.hidden=true;
  panel.setAttribute('aria-label','日付を選択');
  let month,gesture,swipeUntil=0,previousValue=input.value;
  const bound=value=>Math.min(2100*12+11,Math.max(2000*12,value));
  const monthIndex=value=>Number(value.slice(0,4))*12+Number(value.slice(5,7))-1;
  const move=offset=>{month=bound(month+offset);draw();};
  function draw(){
    const monthKey=Math.floor(month/12)+'-'+padded(month%12+1);
    const heading=make('div','','date-picker-heading');
    const prev=make('button','‹'),next=make('button','›');
    prev.setAttribute('aria-label','前月');
    next.setAttribute('aria-label','翌月');
    prev.disabled=bound(month-1)===month;
    next.disabled=bound(month+1)===month;
    prev.onclick=()=>{move(-1);panel.querySelector('[aria-label="前月"]:not(:disabled),[aria-label="翌月"]:not(:disabled)')?.focus();};
    next.onclick=()=>{move(1);(panel.querySelector('[aria-label="翌月"]:not(:disabled)')||panel.querySelector('button:not(:disabled)'))?.focus();};
    heading.append(prev,make('strong',Math.floor(month/12)+'年 '+(month%12+1)+'月'),next);
    const days=make('div','','date-picker-grid');
    [...'日月火水木金土'].forEach(day=>days.append(make('span',day)));
    for(const {date,enabled} of calendarMonthGrid(monthKey)){
      const button=make('button',String(Number(date.slice(8))),date.startsWith(monthKey)?'':'outside');
      button.disabled=(!enabled&&date!==MAX_EVENT_END.slice(0,10))||(!!input.min&&date<input.min)||(!!input.max&&date>input.max);
      const holiday=enabled&&holidayName(date);
      if(holiday)button.classList.add('holiday');
      button.setAttribute('aria-label',(dateHint(date)||date)+(holiday?' '+holiday:''));
      button.setAttribute('aria-pressed',String(date===input.value));
      button.onclick=event=>{
        if((event.pointerType==='touch'||event.sourceCapabilities?.firesTouchEvents)&&Date.now()<swipeUntil)return;
        input.value=date;
        input.dispatchEvent(new Event('change',{bubbles:true}));
        panel.querySelector('[aria-pressed="true"]')?.focus();
      };
      days.append(button);
    }
    const notice=holidayYearNotice(monthKey);
    panel.replaceChildren(heading,days,...(notice?[make('small',notice)]:[]));
  }
  toggle.onclick=()=>{
    panel.hidden=!panel.hidden;
    toggle.setAttribute('aria-expanded',String(!panel.hidden));
    if(!panel.hidden){
      month=bound(monthIndex(validDate(input.value)?input.value:dateKey()));
      draw();
    }
  };
  const refresh=()=>{
    if(previousValue===input.value)return;
    previousValue=input.value;
    if(panel.hidden)return;
    if(validDate(input.value))month=bound(monthIndex(input.value));
    draw();
  };
  input.addEventListener('change',refresh);
  panel.addEventListener('touchstart',event=>{
    swipeUntil=0;
    const touch=event.touches.length===1?event.touches[0]:null;
    gesture=touch&&[touch.clientX,touch.clientY];
  },{passive:true});
  panel.addEventListener('touchcancel',()=>{gesture=null;});
  panel.addEventListener('touchend',event=>{
    const touch=event.changedTouches[0];
    const direction=gesture&&touch&&calendarSwipeDirection(touch.clientX-gesture[0],touch.clientY-gesture[1]);
    gesture=null;
    if(direction){swipeUntil=Date.now()+350;move(direction);}
  },{passive:true});
  controls.append(toggle,panel);
  label.after(controls);
  return refresh;
}

export function enhanceDateFields(form,{picker=false}={}) {
  const inputs = [...form.querySelectorAll('input[type="date"]')];
  for (const input of inputs) {
    if (dateHints.has(input)) continue;
    if (!input.parentElement.classList.contains('date-time-control')) {
      const group = input.ownerDocument.createElement('span');
      group.className = 'date-input-control';
      input.before(group);
      group.append(input);
    }
    const hint = input.ownerDocument.createElement('span');
    hint.className = 'date-hint';
    hint.id = 'date-hint-' + (input.name || input.getAttribute('aria-label'));
    input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), hint.id].filter(Boolean).join(' '));
    input.after(hint);
    dateHints.set(input, hint);
    for (const event of ['input', 'change']) input.addEventListener(event, () => refreshDateHint(input));
    if(picker)datePickers.set(input,attachDatePicker(input));
  }
  const refresh=()=>inputs.forEach(input=>{refreshDateHint(input);datePickers.get(input)?.();});
  refresh();
  return {refresh};
}

export function taskTimeFields(due,initial,details) {
  const doc=due.ownerDocument,group=doc.createElement('fieldset');
  group.className='task-time-controls';
  const legend=doc.createElement('legend');
  legend.textContent='期限時刻（任意）';
  const select=label=>{
    const input=doc.createElement('select');
    input.setAttribute('aria-label',label);
    return input;
  };
  const checkbox=label=>{
    const wrapper=doc.createElement('label'),input=doc.createElement('input');
    input.type='checkbox';
    wrapper.append(input,label);
    return [wrapper,input];
  };
  const [enableLabel,enable]=checkbox('時刻を設定');
  const [precisionLabel,precision]=checkbox('1分単位で入力');
  const hour=select('期限の時（24時間）'),minute=select('期限の分');
  hour.append(...Array.from({length:24},(_,n)=>timeOption(n,'時')));
  enable.checked=initial!==undefined;
  precision.checked=Boolean(initial&&Number(initial.slice(3))%10);
  hour.value=initial?.slice(0,2)??'00';
  const minutes=value=>{
    const step=precision.checked?1:10;
    const values=Array.from({length:60/step},(_,n)=>n*step);
    if(!values.includes(Number(value)))values.push(Number(value));
    values.sort((a,b)=>a-b);
    minute.replaceChildren(...values.map(n=>timeOption(n,'分')));
    minute.value=value;
  };
  minutes(initial?.slice(3)??'00');
  precision.onchange=()=>minutes(minute.value);
  const sync=event=>{
    const allowed=Boolean(due.value)&&due.validity.valid;
    // A partially edited native date often reports an empty value.
    if(event?.type==='change'&&!due.value&&!due.validity.badInput){
      enable.checked=false;precision.checked=false;hour.value='00';minutes('00');
    }
    enable.disabled=!allowed;
    hour.disabled=minute.disabled=precision.disabled=!allowed||!enable.checked;
  };
  enable.onchange=sync;
  for(const type of ['input','change'])due.addEventListener(type,sync);
  group.append(legend,enableLabel,hour,minute,precisionLabel);
  if(details){
    details.append(group);
    details.open=initial!==undefined;
  }else (due.closest('label')??due).after(group);
  sync();
  return {value:()=>{
    if(!due.validity.valid)throw Error('有効な期限日を入力してください');
    return due.value&&enable.checked?hour.value+':'+minute.value:undefined;
  }};
}

export function enhanceTimeFields(form) {
  let precise = ['start', 'end'].some(name => Number(form.elements[name].value.slice(-2)) % 10 !== 0);
  const controls = [];

  for (const [name, label] of [['start', '開始'], ['end', '終了']]) {
    const source = form.elements[name];
    const group = document.createElement('span');
    group.className = 'date-time-control';
    const date = document.createElement('input');
    date.type = 'date';
    date.min = MIN_DATE;
    date.max = name==='end'?MAX_EVENT_END.slice(0,10):MAX_DATE;
    date.required = true;
    date.setAttribute('aria-label', label + '日');
    const hour = document.createElement('select');
    hour.required = true;
    hour.setAttribute('aria-label', label + '時（24時間）');
    hour.append(...Array.from({length: 24}, (_, n) => timeOption(n, '時')));
    const minute = document.createElement('select');
    minute.setAttribute('aria-label', label + '分');
    source.type = 'hidden';
    source.before(group);
    group.append(date, hour, minute);

    const checkEnd = value => {
      const allowed = name!=='end'||value<=MAX_EVENT_END;
      date.setCustomValidity(allowed?'':'2101年1月1日の終了時刻は00:00のみ指定できます。');
      return allowed;
    };
    const refresh = () => {
      const value = source.value;
      date.value = value.slice(0, 10);
      checkEnd(value);
      refreshDateHint(date);
      hour.value = value.slice(11, 13);
      const current = Number(value.slice(-2));
      const minutes = Array.from({length: precise ? 60 : 6}, (_, i) => i * (precise ? 1 : 10));
      if (!minutes.includes(current)) minutes.push(current);
      minutes.sort((a, b) => a - b);
      minute.replaceChildren(...minutes.map(n => timeOption(n, '分')));
      minute.value = padded(current);
    };
    const change = () => {
      date.setCustomValidity('');
      if (!date.validity.valid || !hour.validity.valid) return;
      const value = date.value + 'T' + hour.value + ':' + minute.value;
      if (!checkEnd(value)) return;
      if (value === source.value) return;
      source.value = value;
      source.onchange?.();
      controls.forEach(update => update());
    };
    for (const control of [date, hour, minute]) control.onchange = change;
    controls.push(refresh);
    refresh();
  }

  return {
    get precise() { return precise; },
    setPrecise(value) { precise = value; controls.forEach(update => update()); },
    refresh() { controls.forEach(update => update()); }
  };
}
