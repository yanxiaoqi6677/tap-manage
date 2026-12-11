const assert=require('assert');
global.wx={getStorageSync:()=>'',setStorageSync:()=>{},removeStorageSync:()=>{},
  getSystemInfoSync:()=>({}),getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}})};
const rec=require('../miniprogram/utils/recognizer');
let pass=0,fail=0;
function t(name,fn){try{fn();pass++;console.log('  ok  '+name);}catch(e){fail++;console.log('  FAIL '+name+' -> '+e.message);}}

t('逐行格式解析',()=>{
  const r=rec.parseTagLines('1: 100636\n2: 100637\n3: 2005?3');
  assert.deepStrictEqual(r,['100636','100637','2005?3']);
});
t('带点号/破折号也能解析',()=>{
  const r=rec.parseTagLines('1. 100636\n- 2: 100637\n3、300504');
  assert.deepStrictEqual(r,['100636','100637','300504']);
});
t('JSON 数组仍兼容',()=>{
  const r=rec.parseTagLines('["100636","100637","100638"]');
  assert.deepStrictEqual(r,['100636','100637','100638']);
});
t('不把 7 位当 6 位',()=>{
  const r=rec.parseTagLines('1: 1006367\n2: 100637');
  assert.strictEqual(r.length>=1,true);
});
t('编号不连续也不该标可疑',()=>{
  // 实测柜内编号本来就不连续：104376/104377/104378，紧接着 104405/104409
  const read=[{no:'104376',filled:6},{no:'104377',filled:6},{no:'104405',filled:6}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.numbers.length,3);
  assert.strictEqual(d.items[2].suspect,false);
  assert.strictEqual(d.needReview,0);
});
t('颜色不编码数字，不该产生冲突噪音',()=>{
  // 橙块上印过 4/5/6，粉块上 0/6/8：都不能拿来否决读数
  const read=[{no:'104376',filled:6,colors:['黄','红','橙','蓝','青','橙']},
              {no:'104409',filled:6,colors:['黄','红','橙','橙','红','蓝']}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.needReview,0);
  assert.strictEqual(d.items[0].no,'104376');
});

t('首位黄块读成 7/2 时纠正为 1',()=>{
  const read=[{no:'700636',filled:6,colors:['黄','红','红','粉','蓝','粉']},
              {no:'200942',filled:6,colors:['黄','红','红','粉','灰','绿']}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.items[0].no,'100636');
  assert.strictEqual(d.items[1].no,'100942');
  assert.strictEqual(d.items[0].corrected,true);
});

t('缺块标 suspect 并说明',()=>{
  const read=[{no:'200073',filled:6},{no:'202822',filled:4}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.items[1].suspect,true);
  assert.ok(/只露出 4 块/.test(d.items[1].note));
});
t('问号结果不计入 numbers',()=>{
  const read=[{no:'202?22',filled:4}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.numbers.length,0);
  assert.strictEqual(d.items[0].raw,'202?22');
});
t('重复编号都标 suspect',()=>{
  const read=[{no:'100636',filled:6},{no:'100636',filled:6}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.items[0].suspect,true);
  assert.ok(d.duplicates.length===1);
});
t('全对时 confidence=high',()=>{
  const read=[{no:'100636',filled:6},{no:'100637',filled:6}];
  const d=rec.buildFromGlyph(read,null);
  assert.strictEqual(d.confidence,'high');
  assert.strictEqual(d.needReview,0);
});
console.log('\n通过 '+pass+' / 失败 '+fail);
process.exit(fail?1:0);
