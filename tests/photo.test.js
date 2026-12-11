// 整图识别回归测试：用真实照片像素跑「定位→读色→序列求解」，检查解码结果是否合理
const fs = require('fs');
const path = require('path');

global.wx = {
    getStorageSync: function () { return ''; },
    setStorageSync: function () {},
    removeStorageSync: function () {},
};

const dir = path.join(__dirname, 'fixtures');
const names = fs.readdirSync(dir).filter(function (f) { return /\.rgba$/.test(f); })
    .map(function (f) { return f.replace(/\.rgba$/, ''); });

const realColor = require('../miniprogram/utils/color-recognizer');
const file = path.join(__dirname, '..', 'miniprogram', 'utils', 'color-recognizer.js');
let current = null;
const stub = Object.assign({}, realColor, {
    loadPixels: async function () {
        return { data: current.rgba, width: current.meta.width, height: current.meta.height };
    },
});
require.cache[require.resolve(file)] = { id: file, filename: file, loaded: true, exports: stub };
const photo = require('../miniprogram/utils/photo-recognizer');

(async function () {
    for (const name of names) {
        current = {
            meta: JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8')),
            rgba: new Uint8Array(fs.readFileSync(path.join(dir, name + '.rgba'))),
        };
        const t0 = Date.now();
        const res = await photo.recognizePhoto('fixture://' + name, {});
        console.log('\n=== ' + name, res.width + 'x' + res.height,
            'labels=' + res.total, 'rows=' + res.rows, 'certain=' + res.certain,
            'pitch=' + (res.pitch || 0).toFixed(1), 'cost-check ' + (Date.now() - t0) + 'ms');
        res.labels.forEach(function (l, i) {
            console.log('  #' + String(i).padStart(2, '0'),
                (l.no || '------'), 'unsure=' + l.unsure, 'filled=' + l.filled,
                l.colors.join(''));
        });
    }
})();
