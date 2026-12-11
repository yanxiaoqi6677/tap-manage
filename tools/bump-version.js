// 发布前跑一次：更新 utils/version.js 里的构建时间（可选递增版本号）。
//
//   node tools/bump-version.js            只更新时间
//   node tools/bump-version.js --patch    2.4.0 → 2.4.1
//   node tools/bump-version.js --minor    2.4.1 → 2.5.0
//   node tools/bump-version.js --engine recog-c3
//
// 之所以要脚本：手写时间戳很容易和实际发布时间对不上，
// 一旦对不上，「版本号」就不再有校准作用了。
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'miniprogram', 'utils', 'version.js');

function pad(n) {
    return (n < 10 ? '0' : '') + n;
}

function stamp(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function id(d) {
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
        pad(d.getHours()) + pad(d.getMinutes());
}

const args = process.argv.slice(2);
let src = fs.readFileSync(FILE, 'utf8');
const now = new Date();

// 版本号递增
if (args.indexOf('--patch') >= 0 || args.indexOf('--minor') >= 0) {
    src = src.replace(/VERSION:\s*'(\d+)\.(\d+)\.(\d+)'/g, function (all, a, b, c) {
        let major = +a, minor = +b, patch = +c;
        if (args.indexOf('--minor') >= 0) { minor++; patch = 0; }
        else { patch++; }
        return "VERSION: '" + major + '.' + minor + '.' + patch + "'";
    });
}

// 识别引擎标记
const ei = args.indexOf('--engine');
if (ei >= 0 && args[ei + 1]) {
    const tag = args[ei + 1];
    src = src.replace(/ENGINE:\s*'[^']*'/g, "ENGINE: '" + tag + "'");
}

// 构建时间始终刷新
src = src.replace(/BUILD:\s*'[^']*'/g, "BUILD: '" + stamp(now) + "'");
src = src.replace(/BUILD_ID:\s*'[^']*'/g, "BUILD_ID: '" + id(now) + "'");

fs.writeFileSync(FILE, src);
const m = src.match(/VERSION:\s*'([^']*)'[\s\S]*?BUILD:\s*'([^']*)'[\s\S]*?ENGINE:\s*'([^']*)'/);
console.log('已更新 → 版本 ' + m[1] + ' | 构建 ' + m[2] + ' | 引擎 ' + m[3]);
