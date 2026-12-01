import {createDom} from './dom.js';
import {NOTIFICATIONS_ENABLED} from './features.js';
import {readBackupFile,counts} from './backup.js';

export function createBackupUI({store,onChange,notify}){
  const {h,replace}=createDom(document);
  const dialog=document.createElement('dialog');dialog.id='backup-panel';dialog.setAttribute('aria-labelledby','backup-title');document.body.append(dialog);
  let artifact=null,quarantine=null,quarantineSaved=false,preview=null,validatedSource=null,message='',busy=false,generation=0;
  const button=(label,action,disabled=false)=>{const node=h('button',{type:'button',disabled},label);node.onclick=action;return node;};
  const hint=text=>h('p',{class:'hint'},text);
  const describe=data=>{const c=counts(data);return `予定 ${c.events}件・タスク ${c.tasks}件・全完了履歴 ${c.history}件`;};
  const safeError=cause=>cause?.code||cause?.reason?cause.message:'処理できませんでした。ファイル・保存設定を確認してください';
  async function work(action){
    if(busy)return;busy=true;draw();
    try{await action();}catch(cause){message=safeError(cause);}finally{busy=false;onChange();draw();}
  }
  function download(file){
    const url=URL.createObjectURL(file),anchor=document.createElement('a');
    anchor.href=url;anchor.download=file.name;document.body.append(anchor);
    try{anchor.click();}finally{anchor.remove();const timer=setTimeout(()=>URL.revokeObjectURL(url),60000);timer.unref?.();}
    message='ダウンロードを開始しました。ファイルの保存を確認してから、保存確認ボタンを押してください';draw();
  }
  function checkQuarantine(item,isQuarantine){
    if(!isQuarantine)return true;
    try{const verification=store.verifyQuarantine(item);if(quarantine===item)quarantine=Object.freeze({...item,...verification});return true;}
    catch(cause){message=safeError(cause);onChange();draw();return false;}
  }
  function fileActions(item,isQuarantine=false){
    const expiredCurrent=isQuarantine&&item.source==='current'&&item.targetId!==store.quarantineInfo().id;
    let shareable=false;try{shareable=!!navigator.canShare?.({files:[item.file]});}catch{/* Download stays available. */}
    return h('section',{class:'file-actions'},hint(item.file.name),
      item.purpose==='migration'&&hint('移行前v'+(item.sourceVersion||1)+'の保持原本から作成したバックアップです。取得時点：'+item.capturedAt+'。現在のv'+(store.state?.version||'新')+'データではありません。'),
      item.purpose==='ended-migration'&&hint('終了した移行試行の候補です。現在のデータのバックアップ確認には使いません。'),
      item.purpose==='migration-candidate'&&hint('利用開始を確認できていない候補の控えです。現在のバックアップ確認には使いません。'),
      isQuarantine&&hint((item.source==='current'?(expiredCurrent?'以前に準備したスナップショット（現在ではありません。保存操作は停止します）':item.kind==='corrupt'?'退避直前に照合した現在の破損スナップショット':'退避直前に照合した現在の未検証原文'):'過去の復旧直前の保持対象（現在の破損データではありません）')+`：${item.targetId}、取得 ${item.capturedAt}、照合 ${item.checkedAt}`),
      isQuarantine&&hint(item.source==='retained'?(item.currentMatch===null?'保存先を読めず現在との一致は確認できません。保持した取得時点の内容だけを出力します。':item.currentMatch?'準備時点では保存先と同じ内容でしたが、過去の保持対象として出力します。':'準備時点の保存先とは異なります。現在データとは別の保持対象です。'):'保存直前にも照合します。一致しない場合は保存を止めます。照合後の別画面の変更までは保証しません。'),
      button('共有して「ファイル」に保存',()=>{
        if(!checkQuarantine(item,isQuarantine))return;
        // No asynchronous preparation before this call: preserve user activation.
        let promise;try{promise=navigator.share({files:[item.file]});}catch{message='共有を開始できません。ダウンロードを利用してください';draw();return;}
        promise.then(()=>{message='共有先への受け渡しが終わりました。実際の保存を確認してください';draw();},cause=>{message=cause?.name==='AbortError'?'共有を中断しました。保存確認日時は更新していません':'共有できませんでした。ダウンロードを利用してください';draw();});
      },!shareable||busy),
      button('ダウンロードで保存',()=>{if(checkQuarantine(item,isQuarantine))download(item.file);},busy),
      button(isQuarantine?'この退避ファイルを保存できました':'このJSONファイルを保存できました',()=>work(async()=>{
        if(!checkQuarantine(item,isQuarantine))return;
        if(isQuarantine){quarantineSaved=true;message='この退避ファイルの保存確認を受け付けました';}
        else if(['migration','ended-migration'].includes(item.purpose)){message='退避ファイルの保存確認を受け付けました';}
        else{
          const result=await store.confirmBackup(item);
          if(!result.ok)message=result.message;
          else if(item.purpose==='migration-source'&&result.current)message='移行元ファイルの保存確認を受け付けました';
          else if(store.upgradeV4&&!result.current)message='ファイル準備後に保存先が変わったため、現在のバックアップ確認は更新していません';
          else message='このファイルの保存確認日時を記録しました。準備後の変更は含まれません';
        }
      }),busy),
      hint('共有キャンセルやダウンロード開始だけでは、保存確認日時を更新しません。保存先はご自身で確認してください。'));
  }
  function draw(){
    const writableStatus=store.canRestore;
    const emergency=writableStatus&&store.status!=='ready';
    const protectedOutcome=!!store.protection,current=store.quarantineInfo(),retained=store.retainedQuarantineInfo();
    const uncheckedRaw=['unclassified','unsupported'].includes(current.observation);
    const receipt=store.backupStatus();
    const migration=store.migrationStatus();
    const migrationV3=store.migrationStatus(true);
    const migrationV4=store.migrationStatus(4);
    const endedCandidates=store.endedMigrationCandidates();
    const chooser=h('input',{type:'file',accept:'.json,application/json',id:'backup-file',disabled:busy,'aria-label':'復元するJSONファイル'});
    chooser.onchange=()=>{
      const file=chooser.files?.[0];if(!file)return;
      const request=++generation,base=store.token();preview=null;validatedSource=null;message='検証しています';
      work(async()=>{
        const source=await readBackupFile(file);
        if(request!==generation||!dialog.open)return;
        validatedSource=source;
        if(!store.canRestore){message='JSONの検証に成功しましたが、現在の保存領域を確認できないため置き換えを停止しています';return;}
        preview=store.preview(source,base);message='検証に成功しました。置き換え内容を確認してください';
      });
    };
    const panels=[h('div',{class:'sheet-heading'},h('h2',{id:'backup-title'},'バックアップ・復元'),button('閉じる',()=>dialog.close(),busy)),
      hint('初回利用時は旧版のタブとホーム画面版をすべて閉じ、新版を開き直してください。旧版は同じロックに参加しません。'),
      hint(NOTIFICATIONS_ENABLED?'通知設定を含むv2のデータ・バックアップは旧版では読めません。旧v1への全置換では通知設定も失われます。復元や解除でApple側のリマインダーは変更されません。':'基本機能先行版は通知を送受信しません。既存v2/v3の通知情報付き項目は閲覧・バックアップのみ可能です。通知情報を自動削除しません。'),
      hint('v1〜v4のバックアップに対応します。通知連携情報を含むバックアップの復元時は依頼を保留化します。古いバックアップへの全置換では、その後の変更や、本体にある通知情報も残りません。'),
      store.state?.version===4&&hint('別領域の解除待ち情報はこのJSONに含まれません。移行・復元後は再照合が必要なため、解除依頼の送信を停止しています。'),
      h('section',{},h('h3',{},'v4移行前の保護原本'),migrationV4.unavailable?hint('v4移行前の保持領域を確認できません。'):migrationV4.entries.map(entry=>button('v4移行前原本 '+(entry.index+1)+' のJSONを準備',()=>work(async()=>{artifact=await store.migrationBackup(entry.index,4);message='v4移行前のJSONを準備しました。';}),busy))),
      endedCandidates.length?h('section',{},h('h3',{},'終了した移行候補'),endedCandidates.map(index=>button('候補 '+(index+1)+' のJSONを準備',()=>work(async()=>{artifact=await store.endedMigrationBackup(index);message='保持していた移行候補のJSONを準備しました';}),busy))):null,
      h('section',{},h('h3',{},'v3移行前の保護原本'),migrationV3.unavailable?hint('v3移行前の保持領域を確認できません。削除・初期化しません。'):migrationV3.entries.map(entry=>button('v3移行前原本 '+(entry.index+1)+' のJSONを準備',()=>work(async()=>{artifact=await store.migrationBackup(entry.index,true);message='v3移行前のJSONを準備しました。現在データとは別です';}),busy))),
      h('section',{},h('h3',{},'移行前v1の保護'),hint('移行前に通常のJSONも「ファイル」等へ保存してください。内部退避はサイトデータ削除では失われます。保持は最大3原本・合計400万文字で、自動削除しません。'),
        migration.unavailable?hint('移行前の保持領域を確認できません。既存の退避内容は削除しません。'):migration.entries.length?migration.entries.map(entry=>button('移行前v1原本 '+(entry.index+1)+' のJSONを準備',()=>work(async()=>{artifact=await store.migrationBackup(entry.index);message='移行前v1のJSONを準備しました。現在の設定・履歴とは別の過去のデータです';}),busy)):hint('移行前v1の保持原本はまだありません。')),
      hint('予定・タスクと90日より前を含む全完了履歴を扱います。JSONは平文です。アプリから外部送信しませんが、iCloud等の保存先では同期される場合があります。'),
      hint(receipt.kind==='confirmed'?'前回の明示的な保存確認：'+new Date(receipt.at).toLocaleString('ja-JP',{hour12:false}):receipt.kind==='unknown'?'保存確認記録がないか、確認できません。バックアップ済みとは判定していません。':'バックアップの保存確認はまだありません。'),
      h('p',{role:'status',class:'backup-status'},'保存状態：'+({ready:'正常',corrupt:'破損・検証エラー',missing:'保存キーがありません',unavailable:'保存領域を読み取れません',unverified:'書き込み後の確認が未完了',unsupported:'未対応の保存形式です。原文を退避し、対応する版を使用してください',unclassified:'容量上限を超えているため保存形式を確認できません。書き込みを停止しています','migration-state':'v4の移行状態を確認できないため、書き込みを停止しています','legacy-unavailable':'旧データの形式を確認できないため、移行を停止しています','migration-required':'v4へ移行できていないため書き込みを停止しています。旧形式のJSONを書き出せます'}[store.status]||'確認中')),
      button('保存先の状態だけを再確認',()=>work(async()=>{await store.refresh();message=store.protection?'現在の保存先を観測しましたが、保護停止は解除していません。現在スナップショットと過去の保持対象は別です':'保存先の状態を再確認しました。データは書き込んでいません';}),busy),
      protectedOutcome&&h('section',{class:'recovery-protection',role:'alert'},h('h3',{},'書き込み結果が不確定なため保護停止中です'),h('p',{},'保存先の読み取りやJSON準備に成功しても、復旧成功とは扱いません。この画面では編集・削除・完了・追加の復元を再開しません。'),h('p',{},retained.length?`復旧直前の過去の保持対象は ${retained.length}件です。下の「過去の保持対象」から退避してください。現在の破損スナップショットとは別に保持しています。`:'復旧直前の破損データの保持対象はありません。現在の破損スナップショットが確認できた場合だけ、その退避を準備できます。'),h('p',{},'退避対象はこのページのメモリーだけにあります。再読み込み・ページ終了・ブラウザの強制終了で失われます。先に.bin退避ファイルを保存してください。8MiB超は完全な退避ファイルを作れません。')),
      !store.locks?.request&&h('p',{class:'error'},'Web Locksを利用できないため、通常保存・復元・確認記録の書き込みを停止しています。正常データの閲覧・書き出しは可能です。'),
      button('保存済みデータのJSONを準備',()=>work(async()=>{artifact=await store.backup();message=store.protection?'現在読み取れた保存先のJSONを固定しました。復旧成功の確認ではなく、保護停止と元データの退避対象は維持しています':'保存済みスナップショットを固定しました。以後の変更はこのファイルに含まれません';}),busy||uncheckedRaw),
      hint('未保存の入力・保存に失敗した繰り越しは含みません。自動繰り越し保存が未完了の場合は完了を待ってください。'),
      artifact&&h('section',{},h('h3',{},'準備済みJSON'),hint(describe(artifact.data)),fileActions(artifact)),
      h('section',{},h('h3',{},emergency?'緊急復旧':'JSONから全置換'),h('label',{},'バックアップファイルを選択',chooser),hint('UTF-8・8MiB以下。ファイル選択と検証だけでは現在データを変更しません。'),validatedSource&&hint('検証済みファイル：'+describe(validatedSource.data)))];
    if(store.canMigrate){
      const base=store.token(),confirmed=store.restoreBackupConfirmed({base});
      const closed=h('input',{type:'checkbox',id:'migration-legacy-closed',disabled:busy||!confirmed});
      const migrate=button('旧データをv4専用領域へ移行',()=>work(async()=>{
        const result=await store.migrate({legacyClosed:closed.checked},base);
        message=result.ok?'旧原文を保持し、v4専用領域への移行と読み戻しを確認しました':result.message;
      }),true);
      closed.onchange=()=>{migrate.disabled=busy||!confirmed||!closed.checked||!store.locks?.request;};
      panels.push(h('section',{},h('h3',{},'旧データの移行'),
        hint(confirmed?'最新の移行元JSONの保存を確認済みです。':'上の「保存済みデータのJSONを準備」から移行元を保存し、ファイルの保存を確認してください。'),
        h('label',{class:'backup-check'},closed,' 旧版のタブとホーム画面版を終了しました'),migrate));
    }else if(store.status==='migration-required'){
      panels.push(hint(store.readMode==='pending-legacy'?'中断した移行を再確認するには、旧版を終了してこのページを開き直してください。移行元が変わった場合は処理を停止します。':'以前の退避が見つかりましたが移行状態を確認できません。元データを保持して書き込みを停止しています。'));
    }
    if(store.canEndMigration){
      const base=store.token(),confirmed=h('input',{type:'checkbox',id:'end-migration-ack',disabled:busy});
      const end=button('中断した移行を終了する',()=>work(async()=>{
        const result=await store.endMigration({confirmed:confirmed.checked},base);
        message=result.ok?'中断した候補と照合記録を保持しました。再試行の前に最新の移行元を保存してください':result.message;
      }),true);
      confirmed.onchange=()=>{end.disabled=busy||!confirmed.checked||!store.locks?.request;};
      panels.push(h('section',{},h('h3',{},'中断した移行'),
        h('label',{class:'backup-check'},confirmed,' 中断した試行を終了し、再試行する場合は最新の旧データを確認します'),end));
    }
    if(!writableStatus||emergency){
      panels.push(h('p',{class:'error'},protectedOutcome?'書き込みの成否は不確定です。追加の上書きや元データの自動復元はしません。保持中の退避対象を先に保存してください。':'通常の登録・編集・保存を停止しています。元データは削除・初期化していません。保存領域を読み取れない場合は、ファイル検証後も置き換えを実行できません。'),
        hint(current.available?`${uncheckedRaw?'現在の未検証原文':'現在の破損スナップショット'}：${current.id}、取得 ${current.capturedAt}、UTF-16LE ${current.bytes}バイト。退避直前に保存先と照合します。`:'現在の退避対象を確定できていません。準備できない場合は停止理由を表示します。過去の保持対象とは別です。'),
        button(uncheckedRaw?'現在の原文の退避ファイルを準備':'現在の破損データの退避ファイルを準備',()=>work(async()=>{quarantine=store.quarantine();quarantineSaved=false;message='現在の原文を直前照合しました。この退避ファイルは通常のJSON復元には使用できません';}),busy||store.status==='migration-required'));
    }
    if(retained.length)panels.push(h('section',{class:'retained-targets'},h('h3',{},'過去の保持対象（現在データとは別）'),hint('失敗・確認不能の復旧直前の文字列です。現在の保存先と異なる場合や読めない場合も、取得時点の対象としてのみ退避します。正常に復旧完了したらこの破損状態の保持を終了します。保持容量に達する追加の復旧は、古い対象を捨てずに停止します。'),retained.map(target=>{
      const node=button(`過去の保持対象を退避（${target.id}）`,()=>work(async()=>{quarantine=store.retainedQuarantine(target.id);quarantineSaved=false;message='過去の保持対象を準備しました。現在の破損データとしては扱いません';}),busy);
      node.setAttribute('data-retained-id',target.id);
      return h('div',{},hint(`${target.id}：取得 ${target.capturedAt}、${target.bytes}バイト、${target.reason==='unverified'?'書き込み結果が確認不能':'書き込み失敗'}`),node);
    })));
    if(quarantine)panels.push(fileActions(quarantine,true));
    if(preview){
      const shown=preview,shownQuarantine=quarantine;
      const stale=protectedOutcome||!store.matches(shown.base),plan=shown.plan;
      const backupOK=shown.emergency||store.restoreBackupConfirmed(shown);
      const ack=h('input',{type:'checkbox',id:'replace-ack',disabled:busy||stale||!backupOK});
      const loss=h('input',{type:'checkbox',id:'loss-ack',disabled:busy||stale});
      const quarantineOK=quarantineSaved&&quarantine?.source==='current'&&quarantine.targetId===current.id&&quarantine.raw===preview.base.raw;
      const mustSaveRaw=store.upgradeV4&&typeof preview.base.raw==='string';
      const allowSkip=!mustSaveRaw;
      const skip=h('input',{type:'checkbox',id:'skip-ack',disabled:busy||stale});
      const submit=button(shown.emergency?'このバックアップで復旧する':'現在データを置き換える',()=>work(async()=>{
        if(!dialog.open||preview!==shown)return;
        const result=await store.restore(shown,{replace:ack.checked,emergency:loss.checked,
          quarantine:quarantineOK?'saved':allowSkip&&(skip.checked||store.upgradeV4&&shown.base.raw===null)?'skip':null,artifact:quarantineOK?shownQuarantine:null});
        if(result.ok){preview=null;quarantine=null;quarantineSaved=false;message='保存と読み戻し確認が完了しました';notify('復元と保存後の確認が完了しました');}
        else{if(Object.hasOwn(result,'preview'))preview=result.preview;message=result.message;notify(result.message);}
        if(result.warning)message+='。'+result.warning;
      }),true);
      function enable(){submit.disabled=preview!==shown||busy||stale||!backupOK||!store.locks?.request||!ack.checked||
        (shown.emergency&&(!loss.checked||!quarantineOK&&!(allowSkip&&(skip.checked||store.upgradeV4&&shown.base.raw===null))));}
      ack.onchange=loss.onchange=skip.onchange=enable;
      panels.push(h('section',{class:'restore-preview'},h('h3',{},'置き換え前の最終確認'),
        hint('バックアップ作成日時：'+preview.exportedAt),
        h('p',{},'現在：'+(store.state?describe(store.state):'確認不能')),
        h('p',{},'元バックアップ：'+describe(preview.sourceData)),h('p',{},'復元後の候補：'+describe(plan.candidate)),
        hint('繰り越し基準日：'+plan.day+'（'+preview.context.zone+'）'),
        plan.notificationReview&&hint('復元後は通知連携を照合待ちにします。今回保留にする依頼 '+plan.notificationReview.suspended+'件。'),
        h('p',{},`期限変更 ${plan.changes.length}件・対応範囲内に次回がなく保持するタスク ${plan.retained.length}件`),
        plan.changes.map(change=>h('p',{class:'rollover-change'},change.title,h('br'),`${change.before} → ${change.after}：${change.reason}`,
          change.beforeSlot!==undefined&&h('small',{},` 発生番号 ${change.beforeSlot} → ${change.afterSlot}`))),
        plan.retained.map(item=>h('p',{class:'rollover-change'},item.title,h('br'),`${item.due}：対応範囲内に次回なし。元の期限で保持します。`)),
        h('p',{class:'error'},'予定・タスク・完了履歴をすべて置き換えます。マージはしません。このバックアップ以後の変更と履歴は残りません。履歴は期限削除しませんが、件数・容量上限があります。'),
        stale&&h('p',{class:'error'},'確認中に現在データが変わりました。ファイルを選び直してください。'),
        !preview.emergency&&hint(backupOK?'置き換え前の現在データのファイル保存を確認済みです。':'上の「保存済みデータのJSONを準備」から現在データを保存し、「このJSONファイルを保存できました」を押してください。'),
        h('label',{class:'backup-check'},ack,' 現在データをすべて置き換えることを確認しました'),
        preview.emergency&&h('label',{class:'backup-check'},loss,preview.base.raw===null?' 保存先のデータが欠落していることを確認しました':' 元の破損データが失われる可能性を理解しました'),
        preview.emergency&&!quarantineOK&&mustSaveRaw&&hint('置き換えの前に、現在の原文の退避ファイルを保存し、保存を確認してください。'),
        preview.emergency&&!quarantineOK&&!store.upgradeV4&&h('label',{class:'backup-check'},skip,' 元データの退避を確認できていませんが続行します'),
        preview.emergency&&store.upgradeV4&&!preview.initialRecovery&&preview.base.raw===null&&hint('v4の保存先が欠落しています。旧データは参照せず、選択したバックアップをv4専用領域へ復元します。'),
        preview.emergency&&quarantineOK&&hint('この元データの退避ファイルについて保存確認を受け付けています。'),
        preview.initialRecovery&&hint(preview.base.raw===null?'旧キーの原文が存在しません。選択したJSONを空のv4専用領域へ初期復旧します。':'選択したJSONを空のv4専用領域へ初期復旧し、旧キーの破損原文を保持します。'),
        h('div',{class:'backup-bottom'},button('復元をキャンセル',()=>{if(preview===shown){preview=null;message='キャンセルしました。現在データは変更していません';draw();}},busy),submit)));
    }
    panels.push(h('p',{role:'alert',class:'error'},message),hint('iOS 17以降を検証対象とします。Safariとホーム画面版はそれぞれ実機確認が必要です。閉じている間のOS通知は行いません。'));
    replace(dialog,h('div',{class:'backup-body'},panels));
  }
  dialog.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
  dialog.addEventListener('close',()=>{if(!dialog.open){generation++;preview=null;}});
  return {open(){
    const opening=!dialog.open;
    if(opening){generation++;preview=null;}
    draw();
    if(opening)dialog.showModal();
  },changed(){if(dialog.open)draw();}};
}
