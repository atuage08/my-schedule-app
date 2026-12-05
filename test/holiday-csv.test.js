import assert from 'node:assert/strict';
import test from 'node:test';
import {parseHolidayCsv} from '../scripts/generate-holidays.mjs';

const header='国民の祝日・休日月日,国民の祝日・休日名称';
const parse=(...rows)=>parseHolidayCsv(Buffer.from([header,...rows,''].join('\r\n')));

test('holiday CSV preserves civil dates and all official name variants verbatim',()=>{
  assert.deepEqual(parse('2000/2/29,休日','2001/1/1,休日（祝日扱い）'),{
    encoding:'UTF-8',years:['2000','2001'],records:[['2000-02-29','休日'],['2001-01-01','休日（祝日扱い）']]
  });
});

test('holiday CSV rejects invalid dates, normalized duplicates, blank names and malformed rows',()=>{
  for(const row of ['2100/2/29,休日','2027/13/1,休日','2027/3/0,休日','2027/3/22,',
    '2027/3/22,<b>休日</b>','2027/3/22,休日,余分','2027/3/22,休日 ', '']){
    assert.throws(()=>parse('2026/5/6,休日',row),/不正/);
  }
  assert.throws(()=>parse('2027/3/22,休日','2027/03/22,休日'),/重複/);
  assert.throws(()=>parse('2027/3/22,休日','2026/5/6,休日'),/順序/);
  assert.throws(()=>parseHolidayCsv(Buffer.from('date,name\n2027/3/22,休日\n')),/ヘッダー/);
});
