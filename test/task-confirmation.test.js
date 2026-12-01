import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const source=await readFile(new URL('../src/app.js',import.meta.url),'utf8');
function declaration(name){
  const start=source.indexOf('function '+name+'(');
  return source.slice(start,source.indexOf('\n}',start)+2);
}
function fixture(){
  const dialog={
    open:false,form:null,listeners:new Set(),queued:0,
    showModal(){this.open=true;},
    close(value){if(!this.open)return;this.open=false;this.returnValue=value;this.queued++;},
    addEventListener(_name,listener){this.listeners.add(listener);},
    removeEventListener(_name,listener){this.listeners.delete(listener);},
    dispatchClose(){
      assert.ok(this.queued>0);
      this.queued--;
      for(const listener of this.listeners){this.listeners.delete(listener);listener();}
    },
    submit(value,form=this.form){
      if(form.onsubmit)form.onsubmit({submitter:findButton(form,value),preventDefault(){}});
      else this.close(value);
    }
  };
  function findButton(node,value){
    if(node?.tag==='button'&&node.attributes.value===value)return node;
    for(const child of node?.children?.flat()??[]){
      const found=findButton(child,value);
      if(found)return found;
    }
  }
  const h=(tag,attributes, ...children)=>({tag,attributes,children,value:attributes.value});
  const context={$:()=>dialog,state:{},h,textButton:(text,attributes)=>h('button',attributes,text),hint:text=>text,
    replace:(dialog,form)=>{dialog.form=form;},NOTIFICATIONS_ENABLED:false,
    fmt:date=>date,deletionPlan:(_state,_id,scope)=>({kind:scope==='all'?'task-series':'task-occurrence',occurrence:'2026-11-12'})};
  runInNewContext(['chooseTaskAction','confirmDeletion'].map(declaration).join('\n'),context);
  const task={id:'fictional-series',title:'架空の対象',type:'task'};
  return {dialog,deleteTask:scope=>context.confirmDeletion(task,scope,null),
    reinstate:()=>context.chooseTaskAction('個別変更を取り消す','架空の確認',[['restore','復帰する']])};
}

test('cancelled whole series deletion cannot be approved by a later occurrence deletion',async()=>{
  const {dialog,deleteTask}=fixture();
  const cancelled=deleteTask('all'),cancelledForm=dialog.form;
  dialog.submit('cancel');
  const blocked=deleteTask('one');
  assert.equal(dialog.form,cancelledForm);
  assert.equal(dialog.open,false);
  dialog.dispatchClose();
  assert.equal(await cancelled,false);
  assert.equal(await blocked,false);
  const approved=deleteTask('one');
  dialog.submit('delete');
  dialog.dispatchClose();
  assert.equal(await approved,true);
});

test('a subsequent reinstatement has a separate decision and ignores stale form submits',async()=>{
  const {dialog,deleteTask,reinstate}=fixture();
  const deletion=deleteTask('all'),oldForm=dialog.form;
  assert.equal(await reinstate(),'cancel');
  dialog.close('delete');
  dialog.dispatchClose();
  assert.equal(await deletion,false);
  const restored=reinstate();
  dialog.form.onsubmit&&dialog.submit('delete',oldForm);
  assert.equal(dialog.open,true);
  dialog.submit('restore');
  dialog.submit('restore');
  assert.equal(dialog.queued,1);
  dialog.dispatchClose();
  assert.equal(await restored,'restore');
});

test('a dialog close failure cannot leave an armed deletion',async()=>{
  const {dialog,deleteTask}=fixture(),close=dialog.close;
  const decision=deleteTask('all');
  dialog.close=()=>{throw Error('fictional native failure');};
  dialog.submit('delete');
  dialog.close=close;
  dialog.close();
  dialog.dispatchClose();
  assert.equal(await decision,false);
});
