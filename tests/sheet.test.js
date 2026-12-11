const assert=require('assert');
const draws=[]; let canvasSize=null;
global.wx={
  getStorageSync:()=>'',setStorageSync:()=>{},removeStorageSync:()=>{},
  getSystemInfoSync:()=>({}),getAccountInfoSync:()=>({miniProgram:{envVersion:'develop'}}),
  getImageInfo:({src,success})=>setTimeout(()=>success({path:src,width:1920,height:872}),0),
  createOffscreenCanvas:({width,height})=>{canvasSize={width,height};return{
    createImage:()=>{const im={};Object.defineProperty(im,'src',{set(v){setTimeout(()=>{if(im.onload)im.onload();},0);},get(){return '';}});return im;},
    getContext:()=>({fillRect(){},set fillStyle(v){},drawImage(...a){draws.push(a);},save(){},restore(){},translate(){},rotate(){},
      getImageData:(x,y,w,h)=>{const d=new Uint8ClampedArray(w*h*4);for(let i=0;i<w*h;i++){const v=(i*37)%256;d[i*4]=v;d[i*4+1]=v;d[i*4+2]=v;d[i*4+3]=255;}return{data:d,width:w,height:h};}}),
    width,height};},
  canvasToTempFilePath:({canvas,success})=>setTimeout(()=>success({tempFilePath:'/tmp/sheet.jpg'}),0),
};
const rec=require('../miniprogram/utils/recognizer');

function mkItems(n,{x0=20,y0=40,w=18,h=200,step=52}={}){
  const out=[];for(let i=0;i<n;i++)out.push({index:i,x0:x0+i*step,y0,x1:x0+i*step+w,y1:y0+h,filled:6});return out;
}

(async()=>{
  // 1) 19 条 + pitch 29.2（coordWidth 1200，原图 1920 → k=1.6）
  const r=await rec.buildTagSheet('/p.jpg',mkItems(5),{coordWidth:1200,pitch:29.2});
  console.log('5 条一批 →',canvasSize,'count',r.count);
  assert.strictEqual(draws.length,5);
  const [,sx,sy,sw,sh,dx,dy,dw,dh]=draws[0];
  const k=1920/1200, P=29.2*k;
  console.log('  首条裁切 sw x sh =',sw.toFixed(0),'x',sh.toFixed(0),'｜ 6*pitch =',(6*P).toFixed(0));
  assert.ok(Math.abs(sh-(6*P+2*P*0.35))<1.5,'裁切长度应为 6 槽 + 两端 0.35 槽');
  assert.ok(sx>=0&&sy>=0,'裁切起点不能为负');
  console.log('  首条目标尺寸',dw,'x',dh,'（长边应≈1080）');
  assert.ok(Math.abs(Math.max(dw,dh)-1080)<=2,'长边应缩放到 6*180px');
  // 版式接近方形
  const ratio=canvasSize.width/canvasSize.height;
  console.log('  版式比例',ratio.toFixed(2));
  assert.ok(ratio>0.45&&ratio<2.2,'版式不应过于细长');

  // 2) 单条也要能拼（不能因为 n=1 崩）
  draws.length=0;
  const r2=await rec.buildTagSheet('/p.jpg',mkItems(1),{coordWidth:1200,pitch:29.2});
  assert.strictEqual(r2.count,1);

  // 3) pitch 缺失时退回按框裁切
  draws.length=0;
  await rec.buildTagSheet('/p.jpg',mkItems(2),{coordWidth:1200,pitch:0});
  assert.strictEqual(draws.length,2);

  console.log('\n全部通过');
})().catch(e=>{console.error('FAIL',e.message);process.exit(1);});
