const assert=require('assert'),fs=require('fs'),path=require('path');
global.wx={getStorageSync:()=>'',setStorageSync:()=>{},removeStorageSync:()=>{},
  getSystemInfoSync:()=>({}),getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}})};
const real=require('../miniprogram/utils/color-recognizer');
const file=require.resolve('../miniprogram/utils/color-recognizer.js');
let cur=null;
const stub=Object.assign({},real,{loadPixels:async()=>({data:cur.rgba,width:cur.meta.width,height:cur.meta.height})});
require.cache[file]={id:file,filename:file,loaded:true,exports:stub};
const photo=require('../miniprogram/utils/photo-recognizer');
const rec=require('../miniprogram/utils/recognizer');

(async()=>{
  const dir=path.join(__dirname,'fixtures');
  cur={meta:JSON.parse(fs.readFileSync(path.join(dir,'cabinet20.json'),'utf8')),
       rgba:new Uint8Array(fs.readFileSync(path.join(dir,'cabinet20.rgba')))};
  const g=await photo.recognizePhoto('x',{});
  const colors=g.labels.map(l=>l.colors);
  console.log('检出',g.labels.length,'条；首条颜色',colors[0]&&colors[0].join(''));
  assert.strictEqual(colors.length,19);

  // 模拟实测结果：首位 1 被模型读成 7（这字体里 1 和 7 极像），其余位正确
  const truth=['100636','100637','100639','100640','100641','100642','100643','100645','100646','100647',
               '100648','100649','100651','100652','100653','100654','100655','100656','100660'];
  const read=truth.map((no,i)=>({no:'7'+no.slice(1),filled:6,colors:colors[i],source:'sheet'}));
  const d=rec.buildFromGlyph(read,g);
  const fixed=d.items.map(x=>x.no);
  const bad=fixed.filter(x=>x[0]!=='1');
  console.log('纠正后首位非 1 的条数:',bad.length);
  console.log('前 5 条:',fixed.slice(0,5).join(' '));
  assert.strictEqual(bad.length,0,'首位应全部纠正为 1');
  console.log('标注为「按颜色已改」的条数:',d.items.filter(x=>x.corrected).length);
  assert.strictEqual(d.items.filter(x=>x.corrected).length,19);

  // 反向检查：如果颜色是绿色（2/7 都可能），不能强行改
  const greenRead=[{no:'100072',filled:6,colors:['黄','红','红','红','绿','绿'],source:'sheet'}];
  const gd=rec.buildFromGlyph(greenRead,g);
  console.log('绿色末两位:',gd.items[0].no,'suspect=',gd.items[0].suspect);
  assert.strictEqual(gd.items[0].no,'100072','绿色候选不唯一时不该改');
  console.log('\n全部通过');
})().catch(e=>{console.error('FAIL',e.message);process.exit(1);});
