// 标签定位回归测试：用真实照片像素验证「能找出几盘、色块是否解析完整」
const fs = require('fs');
const path = require('path');
const det = require('../miniprogram/utils/label-detect');

const dir = path.join(__dirname, 'fixtures');
const names = fs.readdirSync(dir).filter(function (f) { return /\.rgba$/.test(f); })
    .map(function (f) { return f.replace(/\.rgba$/, ''); });

names.forEach(function (name) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
    const rgba = new Uint8Array(fs.readFileSync(path.join(dir, name + '.rgba')));
    const t0 = Date.now();
    const res = det.detectLabels(rgba, meta.width, meta.height);
    const pitch = det.estimatePitch(rgba, meta.width, meta.height, res.labels);
    const samples = res.labels.map(function (l) {
        const ext = det.extendLabel(rgba, meta.width, meta.height, l, pitch);
        return det.sampleLabel(rgba, meta.width, meta.height, ext, pitch);
    });
    const complete = samples.filter(function (s) { return s.filled >= 6; }).length;
    console.log(name, meta.width + 'x' + meta.height,
        '| labels=' + res.labels.length, 'rows=' + res.rows,
        'pitch=' + pitch.toFixed(1), 'complete=' + complete,
        '| ' + (Date.now() - t0) + 'ms');
    samples.forEach(function (s, i) {
        console.log('   #' + String(i).padStart(2, '0'),
            s.slots.map(function (x) { return x ? x.key : '?'; }).join(' '), 'filled=' + s.filled);
    });
});
