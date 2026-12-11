// 回归：5 盘手持特写（编号不连续）。这张图曾经只识别到 1 盘、颜色全错。
const assert=require('assert'),fs=require('fs'),path=require('path');
global.wx={getStorageSync:()=>'',setStorageSync:()=>{},removeStorageSync:()=>{},
  getSystemInfoSync:()=>({}),getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}})};
const det=require('../miniprogram/utils/label-detect');
const meta=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/handheld5.json'),'utf8'));
const rgba=new Uint8Array(fs.readFileSync(path.join(__dirname,'fixtures/handheld5.rgba')));
const W=meta.width,H=meta.height;

const f=det.detectLabels(rgba,W,H,{});
assert.strictEqual(f.labels.length,5,'应定位到 5 条标签，实际 '+f.labels.length);

const G=det.estimatePitch(rgba,W,H,f.labels);
console.log('pitch',G.toFixed(1));
assert.ok(Math.abs(G-78)<6,'节距应约 78px，实际 '+G.toFixed(1));

const colors=[];
f.labels.forEach(function(L,i){
  const s=det.sampleByPitch(rgba,W,H,L,G);
  colors.push(s.slots.map(function(x){return x?x.key:'-';}).join(''));
  assert.strictEqual(s.filled,6,'第 '+(i+1)+' 条应采到 6 个槽，实际 '+s.filled);
  assert.ok(s.span && s.span.y1-s.span.y0>6*G*0.85,'第 '+(i+1)+' 条 span 应覆盖 6 个色块');
});
console.log('colors',colors.join(' | '));
// 真值颜色（人工核对）：黄红橙蓝青橙 / 黄红橙蓝青青 / 黄红橙蓝青(粉) / 黄红橙橙红绿 / 黄红橙橙红蓝(紫)
const expect=['黄红橙蓝青橙','黄红橙蓝青青','黄红橙蓝青','黄红橙橙红绿','黄红橙橙红'];
expect.forEach(function(e,i){
  assert.ok(colors[i].indexOf(e)===0,'第 '+(i+1)+' 条颜色应为 '+e+'…，实际 '+colors[i]);
});
console.log('全部通过');
