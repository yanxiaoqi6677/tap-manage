// 唯一的放行开关。改完代码只认这一条的结论。
//
//   node tools/gate.js            # 全量：发布自检 + 全部回归 + 金标准端到端
//   node tools/gate.js --quick    # 只跑金标准（改识别链路时先看这一条）
//
// 为什么要有它：
//   之前我每次都说「修好了」，依据是「我刚加的那几条断言绿了」。
//   那些断言只覆盖我改的那一层，且模型替身不会因为图坏了而失败，
//   于是每一轮都能拿到「全绿」，而真机依旧一个字读不出。
//   现在把「产物里有字 + 最终出号正确」写进 gate，并且要求它可被证伪
//   （golden 里有「抹掉墨迹必须判不可读」这类反向用例）。
//
// gate 不通 = 只能说「改了什么、还没验证到哪一步」，不许说修好。
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const quick = process.argv.indexOf('--quick') >= 0;

function run(cmd, args) {
    const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    const out = (r.stdout || '') + (r.stderr || '');
    return { code: r.status, out: out };
}

function lastLine(out, re) {
    const lines = out.split(/\r?\n/).filter(function (l) { return re.test(l); });
    return lines.length ? lines[lines.length - 1].trim() : '';
}

const rows = [];
let failed = 0;

function record(name, pass, note) {
    rows.push({ name: name, pass: pass, note: note || '' });
    if (!pass) failed++;
    console.log((pass ? '  OK   ' : '  FAIL ') + name + (note ? '  ' + note : ''));
}

// ① 发布自检（语法 / JSON / require / 包体）
if (!quick) {
    console.log('① 发布自检');
    const r = run('node', ['tools/check-miniprogram.js']);
    record('check-miniprogram（语法·JSON·require·包体）', r.code === 0,
        lastLine(r.out, /自检|错误/).slice(0, 60));
}

// ② 全部回归 + ③ 金标准
const dir = path.join(ROOT, 'tests');
const files = fs.readdirSync(dir).filter(function (f) { return /\.test\.js$/.test(f); }).sort();
const ordered = ['golden.test.js'].concat(files.filter(function (f) { return f !== 'golden.test.js'; }));

console.log('\n② 回归（含金标准端到端）');
for (const f of ordered) {
    const r = run('node', [path.join('tests', f)]);
    // 各测试的收尾措辞不统一（全部通过 / 17 通过·0 失败 / 通过 11·失败 0），
    // 所以以退出码为准；措辞只用于展示。
    const tally = lastLine(r.out, /全部通过|通过.*失败|失败.*项/);
    const pass = r.code === 0;
    record(f, pass, tally.slice(0, 40));
    if (!pass) {
        // 失败时把关键几行打出来，省得再单独捞一次
        r.out.split(/\r?\n/).filter(function (l) { return /FAIL|抛错|Error/.test(l); })
            .slice(0, 6).forEach(function (l) { console.log('        ' + l.trim()); });
    }
}

// 结论
const total = rows.length;
console.log('\n' + '-'.repeat(56));
console.log('gate：' + (total - failed) + '/' + total + ' 通过');
if (failed) {
    console.log('结论：不通过。只能说「改了 X，未验证」，不许说「修好了」。');
    process.exit(1);
}
console.log('结论：本地证据链完整。但仍有三件事 gate 证明不了（见下），发布说明里必须写明。');
console.log('');
console.log('本 gate 没有证明的事：');
console.log('  · 真机上 canvas / camera 的实际行为（替身只能模拟已知故障模式）');
console.log('  · 模型对「拼版可读性」的真实判断（替身用像素占比代理，非真模型）');
console.log('  · 你的拍摄条件（光线 / 反光 / 距离 / 手抖）');
console.log('  → 这三项只能由真机扫一盘来确认；用户反馈之前，状态一律是「待确认」。');
