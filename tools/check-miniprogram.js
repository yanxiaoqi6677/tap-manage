// 小程序发布前自检：把「只有 Node 能跑」的代码拦在本地，不要等到发布校验才报错。
//
//   node tools/check-miniprogram.js
//
// 检查项：
//   ① JS 语法（node --check 等价，按文件 vm 预编译）
//   ② JSON 可解析
//   ③ require 解析：相对路径必须存在；不允许 Node 内置模块（fs/path/...）
//      这是踩过的坑：utils/fast-image.js 残留一句 require('fs')，
//      发布校验直接失败「Couldn't resolve the Js file "fs"」。
//   ④ WXSS 选择器不能出现非 ASCII 字符
//   ⑤ app.json 里每个 page 的四件套是否齐全
//   ⑥ 包体大小（不含 node_modules、.workbuddy）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', 'miniprogram');
const SKIP_DIRS = ['node_modules', '.workbuddy', '.git', 'miniprogram_npm'];
const NODE_BUILTINS = [
    'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls', 'zlib', 'stream',
    'util', 'url', 'querystring', 'child_process', 'cluster', 'dgram', 'dns',
    'events', 'buffer', 'assert', 'readline', 'repl', 'tty', 'vm', 'worker_threads',
    'perf_hooks', 'string_decoder', 'timers', 'process', 'module',
];

let errors = 0;
let warns = 0;
const err = (msg) => { errors++; console.log('  [错误] ' + msg); };
const warn = (msg) => { warns++; console.log('  [提示] ' + msg); };

function walk(dir, out) {
    for (const name of fs.readdirSync(dir)) {
        if (SKIP_DIRS.indexOf(name) >= 0) continue;
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p, out);
        else out.push(p);
    }
    return out;
}

const files = walk(ROOT, []);
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

console.log('小程序根：' + ROOT);
console.log('扫描文件：' + files.length + ' 个\n');

// ① JS 语法 + ③ require 解析
console.log('① JS 语法 / require 解析');
const jsFiles = files.filter((p) => p.endsWith('.js'));
let reqCount = 0;
for (const p of jsFiles) {
    const src = fs.readFileSync(p, 'utf8');
    try {
        new vm.Script(src, { filename: p });
    } catch (e) {
        err(rel(p) + ' 语法错误：' + e.message);
        continue;
    }
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
        const id = m[1];
        reqCount++;
        if (id.startsWith('.')) {
            // 可选配置：cloud.config.js 由使用者从模板复制而来，不入库、允许缺失。
            // 源码里用 try/catch require 包裹，缺文件时回退占位符（见 utils/cloud.js）。
            if (id === './cloud.config') continue;
            let target = path.resolve(path.dirname(p), id);
            if (!fs.existsSync(target)) {
                if (fs.existsSync(target + '.js')) target += '.js';
                else if (fs.existsSync(path.join(target, 'index.js'))) target = path.join(target, 'index.js');
                else { err(rel(p) + ' 引用了不存在的文件：' + id); continue; }
            }
            continue;
        }
        const head = id.split('/')[0].replace(/^@[^/]+\/[^/]+$/, id.split('/').slice(0, 2).join('/'));
        const bare = id.charAt(0) === '@' ? id.split('/').slice(0, 2).join('/') : id.split('/')[0];
        if (NODE_BUILTINS.indexOf(bare) >= 0 || NODE_BUILTINS.indexOf(head) >= 0) {
            err(rel(p) + ' 引用了 Node 内置模块 \'' + id + '\'（小程序不能解析，需删除或改为 wx API）');
        }
    }
}
console.log('  JS ' + jsFiles.length + ' 个，require ' + reqCount + ' 处');

// ② JSON
console.log('② JSON 可解析');
const jsonFiles = files.filter((p) => p.endsWith('.json'));
for (const p of jsonFiles) {
    try {
        JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        err(rel(p) + ' JSON 非法：' + e.message);
    }
}
console.log('  JSON ' + jsonFiles.length + ' 个');

// ④ WXSS 非 ASCII 选择器
console.log('③ WXSS 选择器字符');
for (const p of files.filter((f) => f.endsWith('.wxss'))) {
    fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach((line, i) => {
        const t = line.trim();
        if (!/\{/.test(t)) return;
        const sel = t.split('{')[0];
        if (/[^\x00-\x7F]/.test(sel)) err(rel(p) + ':' + (i + 1) + ' 选择器含非 ASCII：' + t);
    });
}

// ⑤ 页面四件套
console.log('④ app.json 页面完整性');
let app = {};
try {
    app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
} catch (e) {
    err('app.json 读取失败');
}
for (const page of app.pages || []) {
    for (const ext of ['.js', '.json', '.wxml', '.wxss']) {
        const p = path.join(ROOT, page + ext);
        if (!fs.existsSync(p)) {
            if (ext === '.wxss' || ext === '.json') warn(page + ext + ' 缺失（可选）');
            else err(page + ext + ' 缺失');
        }
    }
}
console.log('  页面 ' + (app.pages || []).length + ' 个');

// ⑥ 包体
console.log('⑤ 包体大小');
let bytes = 0;
for (const p of files) bytes += fs.statSync(p).size;
const mb = bytes / 1024 / 1024;
const pkg = fs.existsSync(path.join(ROOT, 'node_modules'))
    ? '（另有 node_modules，发布时由 npm 构建按 miniprogram_dist 取用）' : '';
console.log('  源码合计 ' + mb.toFixed(2) + ' MB ' + pkg);
if (mb > 2) err('主包源码已超 2MB，发布会被拒：' + mb.toFixed(2) + ' MB');
else if (mb > 1.6) warn('主包接近 2MB 上限：' + mb.toFixed(2) + ' MB');

console.log('\n结果：错误 ' + errors + ' 处，提示 ' + warns + ' 处');
if (errors > 0) {
    console.log('发布前必须清掉所有错误。');
    process.exit(1);
}
console.log('自检通过，可以发布。');
