// 颜色判读识别：磁带标签的数字印在彩色小方块上，颜色与数字一一对应。
// 相比让视觉模型逐字猜横躺的七段数字，读颜色更稳定、不受拍摄朝向与模型波动影响。
//
// 工作流程：
//   ① 采样：从图片里找出每盒磁带的 6 个色块，取各色块中心区域的平均颜色。
//   ② 签名：RGB 转 HSV，按「色相桶 + 饱和度档 + 明度档」生成稳定 colorKey（不受明暗反光影响）。
//   ③ 标定：用户拍一盒清晰的并输入已知编号，系统学习 colorKey → 数字的映射。
//   ④ 判读：识别时采样色块、查映射表还原 6 位编号；未知颜色标 '?' 提示补标定。
//
// 映射表存本地 Storage，可按需要同步云端（由调用方决定）。

const STORAGE_KEY = 'tape_color_map_v1';
const STORAGE_META_KEY = 'tape_color_map_meta_v1';

// ---------- 颜色基础算法 ----------

// RGB(0-255) 转 HSV：h 角度[0,360)、s 饱和度[0,1]、v 明度[0,1]
function rgbToHsv(r, g, b) {
    r = r / 255; g = g / 255; b = b / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const d = mx - mn;
    let h = 0;
    if (d !== 0) {
        if (mx === r) h = 60 * (((g - b) / d) % 6);
        else if (mx === g) h = 60 * ((b - r) / d + 2);
        else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    const s = mx === 0 ? 0 : d / mx;
    return { h: h, s: s, v: mx };
}

// 颜色类别：人眼可区分的粗分类，比细色相桶更能抵抗光照漂移。
// 实测同一颜色在不同光照下色相会跨 2-3 个 15° 桶，但始终落在同一颜色类别里。
const COLOR_CLASSES = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '粉'];

// 生成稳定的颜色签名（= 颜色类别）。判读、标定都用这个，保证一致。
function colorClass(r, g, b) {
    const c = rgbToHsv(r, g, b);
    if (c.v < 0.22) return '黑';
    if (c.s < 0.14) return c.v > 0.86 ? '白' : (c.v < 0.5 ? '黑' : '灰');
    const h = c.h;
    // 粉/红边界：实测红标签色相 349~355°，粉标签 317~343°，中间 344~348 是过渡带。
    // 以 346° 为界即可稳定分开，不依赖饱和度（饱和度随光照漂移大）。
    if (h < 12 || h >= 346) return '红';
    if (h < 25) return '橙';
    if (h < 75) return '黄'; // 黄标签实测 52~60°，留余量
    if (h < 165) return '绿';
    if (h < 200) return '青';
    if (h < 260) return '蓝';
    if (h < 300) return '紫';
    return '粉';
}

// 颜色类别对应的 ASCII 样式后缀：WXSS 选择器不允许非 ASCII 字符（发布校验会直接报错），
// 所以样式统一用 color-red / color-orange 这类英文后缀，中文名只用于界面文字。
const COLOR_SLUGS = {
    红: 'red',
    橙: 'orange',
    黄: 'yellow',
    绿: 'green',
    青: 'cyan',
    蓝: 'blue',
    紫: 'purple',
    粉: 'pink',
    灰: 'gray',
    白: 'white',
    黑: 'black',
};

function colorSlug(name) {
    return COLOR_SLUGS[name] || 'gray';
}

// 兼容旧调用：colorKey 即颜色类别
function colorKey(r, g, b) {
    return colorClass(r, g, b);
}

// 可读颜色名（与签名一致）
function colorName(r, g, b) {
    return colorClass(r, g, b);
}

// ---------- 映射表（本地存储） ----------

function loadColorMap() {
    try {
        const raw = wx.getStorageSync(STORAGE_KEY);
        if (!raw) return {};
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
        return {};
    }
}

function saveColorMap(map) {
    try {
        wx.setStorageSync(STORAGE_KEY, JSON.stringify(map || {}));
        wx.setStorageSync(STORAGE_META_KEY, JSON.stringify({ updatedAt: Date.now() }));
        return true;
    } catch (e) {
        return false;
    }
}

// 取得映射表及标定进度：map 为 colorKey -> 数字
function getColorMapInfo() {
    const map = loadColorMap();
    const digits = {};
    Object.keys(map).forEach(function (k) {
        const d = String(map[k]);
        if (!digits[d]) digits[d] = 0;
        digits[d]++;
    });
    const learned = Object.keys(digits).filter(function (d) { return /^\d$/.test(d); }).sort();
    return { map: map, learnedDigits: learned, learnedCount: learned.length, sampleCount: Object.keys(map).length };
}

// ---------- 图片采样 ----------

// 把图片画到离屏画布并缩小，返回像素数据。缩小可加速遍历且不影响颜色判读。
//
// 为什么这么绕：微信里「相机/相册拿到的临时文件路径」直接塞给 Image.src 经常加载不出来
// （安卓尤其明显，onerror 直接触发），一旦这里失败，整图识别就一路回退到模型 OCR，
// 界面表现就是「所有照片都识别不到」。所以：
//   ① 优先把文件读成 base64 data URL 再 load（各端最稳）；
//   ② 不行就直接 ctx.drawImage(路径)（canvas 2D 支持本地路径）；
//   ③ 两种都拿到像素后再验一次「是不是全透明/全黑」，是就换下一种，绝不把空像素往下传。
function imageMimeOf(filePath) {
    const p = String(filePath || '').toLowerCase().split('?')[0];
    if (/\.png$/.test(p)) return 'image/png';
    if (/\.webp$/.test(p)) return 'image/webp';
    if (/\.gif$/.test(p)) return 'image/gif';
    if (/\.bmp$/.test(p)) return 'image/bmp';
    return 'image/jpeg';
}

function readBase64(filePath) {
    return new Promise(function (resolve, reject) {
        const fs = wx.getFileSystemManager();
        if (!fs || typeof fs.readFile !== 'function') {
            reject({ errMsg: '无法读取图片文件' });
            return;
        }
        fs.readFile({
            filePath: filePath,
            encoding: 'base64',
            success: function (res) { resolve('data:' + imageMimeOf(filePath) + ';base64,' + res.data); },
            fail: reject,
        });
    });
}

// 像素有效性：全透明（png 的 alpha=0）或整幅纯黑基本等于「没画上去」
function pixelsUsable(data) {
    if (!data || !data.length) return false;
    let opaque = 0;
    let nonzero = 0;
    const n = data.length / 4;
    const step = Math.max(1, Math.floor(n / 20000));
    for (let i = 0; i < n; i += step) {
        const p = i * 4;
        if (data[p + 3] > 8) opaque++;
        if (data[p] + data[p + 1] + data[p + 2] > 24) nonzero++;
    }
    const sampled = Math.ceil(n / step);
    return opaque > sampled * 0.5 && nonzero > sampled * 0.02;
}

// 把已加载的图片对象画进指定尺寸的画布并取像素
function drawAndRead(img, W, H) {
    const canvas = wx.createOffscreenCanvas({ type: '2d', width: W, height: H });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    if (!pixelsUsable(data)) throw { errMsg: 'EMPTY_PIXELS' };
    return { data: data, width: W, height: H };
}

function loadPixels(imagePath, targetWidth, options) {
    return new Promise(function (resolve, reject) {
        if (typeof wx.createOffscreenCanvas !== 'function') {
            reject({ errMsg: '当前微信版本不支持颜色判读，请升级微信' });
            return;
        }
        const limit = targetWidth || 600;
        let settled = false;
        function ok(v) { if (!settled) { settled = true; resolve(v); } }
        function fail(e) { if (!settled) { settled = true; reject(e); } }

        // 尺寸：先问 getImageInfo；拿不到就用图片自带的宽高
        function sizeOf(infoW, infoH) {
            const sw = infoW || 0, sh = infoH || 0;
            if (!sw || !sh) return null;
            const scale = Math.min(1, limit / sw);
            return { W: Math.max(1, Math.round(sw * scale)), H: Math.max(1, Math.round(sh * scale)) };
        }

        // 路线②：ctx.drawImage(本地路径)。canvas 2D 支持直接画本地文件。
        function viaPath(info) {
            const size = sizeOf(info && info.width, info && info.height);
            if (!size) { fail({ errMsg: '无法读取图片尺寸' }); return; }
            try {
                const canvas = wx.createOffscreenCanvas({ type: '2d', width: size.W, height: size.H });
                const ctx = canvas.getContext('2d');
                ctx.drawImage((info && info.path) || imagePath, 0, 0, size.W, size.H);
                const data = ctx.getImageData(0, 0, size.W, size.H).data;
                if (!pixelsUsable(data)) { fail({ errMsg: 'EMPTY_PIXELS' }); return; }
                ok({ data: data, width: size.W, height: size.H });
            } catch (e) {
                fail(e);
            }
        }

        function tryPath() {
            wx.getImageInfo({
                src: imagePath,
                success: function (info) { viaPath(info); },
                fail: function (e) { fail(e); },
            });
        }

        const probe = wx.createOffscreenCanvas({ type: '2d', width: 2, height: 2 });
        if (!probe || typeof probe.createImage !== 'function') {
            tryPath();
            return;
        }

        function drawFromImage(src, onFailure, timeoutMs) {
            let img;
            try { img = probe.createImage(); } catch (e) { onFailure(); return; }
            let timer;
            let done = false;
            function finish() {
                if (done) return false;
                done = true;
                clearTimeout(timer);
                img.onload = null;
                img.onerror = null;
                return true;
            }
            function fallback() {
                if (finish()) onFailure();
            }
            img.onload = function () {
                if (!finish()) return;
                try {
                    const size = sizeOf(img.width, img.height);
                    if (!size) { onFailure(); return; }
                    ok(drawAndRead(img, size.W, size.H));
                } catch (e) {
                    onFailure();
                }
            };
            img.onerror = fallback;
            if (timeoutMs) timer = setTimeout(fallback, timeoutMs);
            try { img.src = src; } catch (e) { fallback(); }
        }

        function tryBase64() {
            readBase64(imagePath).then(function (dataUrl) {
                drawFromImage(dataUrl, tryPath);
            }).catch(tryPath);
        }

        // 单盘先解码本地文件，省下整张照片的 Base64 读写。旧版或迟迟不回调时继续走原有路径。
        if (options && options.preferLocalPath) drawFromImage(imagePath, tryBase64, 180);
        else tryBase64();
    });
}

// 判断像素是否为色块（高饱和且不太暗）
function isBlockPixel(r, g, b) {
    const c = rgbToHsv(r, g, b);
    return c.s > 0.16 && c.v > 0.3;
}

// 从图片中采样每盒磁带的 6 个色块颜色。
// 假设：磁带竖直排列，每盒是一条竖向色带，6 个色块沿竖向自上而下等距排列；多盒沿横向排列。
// 若横向/竖向相反，可先用 rotateImage 旋转后再采样。
async function sampleImageBlocks(imagePath, options) {
    const opts = options || {};
    const pic = await loadPixels(imagePath, opts.targetWidth || 600);
    const data = pic.data;
    const W = pic.width;
    const H = pic.height;

    // 1) 按列统计彩色像素，找出每盒磁带的 x 区间
    const colCount = new Array(W).fill(0);
    for (let x = 0; x < W; x++) {
        let count = 0;
        for (let y = 0; y < H; y += 2) {
            const i = (y * W + x) * 4;
            if (isBlockPixel(data[i], data[i + 1], data[i + 2])) count++;
        }
        colCount[x] = count;
    }
    // 列区间：连续「彩色像素数达阈值」的段
    const minColHits = Math.max(8, Math.floor(H * 0.04));
    const gaps = [];
    let start = -1;
    for (let x = 0; x < W; x++) {
        if (colCount[x] >= minColHits && start < 0) start = x;
        else if (colCount[x] < minColHits && start >= 0) {
            if (x - start >= 6) gaps.push([start, x]);
            start = -1;
        }
    }
    if (start >= 0 && W - start >= 6) gaps.push([start, W]);

    // 合并过近的区间（同一盒可能被反光断成两段）
    const merged = [];
    for (let i = 0; i < gaps.length; i++) {
        if (merged.length && gaps[i][0] - merged[merged.length - 1][1] < 10) {
            merged[merged.length - 1][1] = gaps[i][1];
        } else {
            merged.push([gaps[i][0], gaps[i][1]]);
        }
    }

    const boxes = [];
    for (let bi = 0; bi < merged.length; bi++) {
        const x0 = merged[bi][0];
        const x1 = merged[bi][1];
        const xc = Math.floor((x0 + x1) / 2);
        // 2) 在该盒的 x 中心列上，找竖向彩色像素的总范围
        let y0 = -1, y1 = -1;
        for (let y = 0; y < H; y++) {
            const i = (y * W + xc) * 4;
            if (isBlockPixel(data[i], data[i + 1], data[i + 2])) {
                if (y0 < 0) y0 = y;
                y1 = y;
            }
        }
        if (y0 < 0 || y1 - y0 < 20) continue;

        // 3) 6 等分竖向范围，每块取中心区域平均色
        const seg = (y1 - y0) / 6;
        const blocks = [];
        for (let k = 0; k < 6; k++) {
            const ya = Math.max(0, Math.floor(y0 + k * seg));
            const yb = Math.min(H, Math.floor(y0 + (k + 1) * seg));
            const yc = Math.floor((ya + yb) / 2);
            let rs = 0, gs = 0, bs = 0, n = 0;
            const ry = Math.max(1, Math.min(6, Math.floor((yb - ya) / 3)));
            const rx = Math.max(2, Math.min(6, Math.floor((x1 - x0) / 3)));
            for (let yy = Math.max(ya, yc - ry); yy < Math.min(yb, yc + ry); yy++) {
                for (let xx = Math.max(x0, xc - rx); xx < Math.min(x1, xc + rx); xx++) {
                    const i = (yy * W + xx) * 4;
                    const r = data[i], g = data[i + 1], b = data[i + 2];
                    if (isBlockPixel(r, g, b)) {
                        rs += r; gs += g; bs += b; n++;
                    }
                }
            }
            if (n === 0) {
                blocks.push({ key: 'unknown', rgb: [0, 0, 0], name: '未采样', conf: 0 });
                continue;
            }
            const rgb = [Math.round(rs / n), Math.round(gs / n), Math.round(bs / n)];
            blocks.push({
                key: colorKey(rgb[0], rgb[1], rgb[2]),
                rgb: rgb,
                name: colorName(rgb[0], rgb[1], rgb[2]),
                conf: Math.min(1, n / 12),
            });
        }
        boxes.push({ x0: x0, x1: x1, y0: y0, y1: y1, blocks: blocks });
    }
    return { boxes: boxes, width: W, height: H };
}

// ---------- 标定 ----------

// 用已知编号标定颜色映射。
// imagePath: 一盒或多盒清晰的照片；knownNumbers: 与采样到的盒子顺序一一对应的 6 位编号数组。
// 返回 { learned: 新增学习的映射数, conflicts: 冲突列表, boxes: 采样详情, ok: 是否成功 }
async function calibrate(imagePath, knownNumbers) {
    const sample = await sampleImageBlocks(imagePath);
    const boxes = sample.boxes;
    if (!boxes.length) return { ok: false, learned: 0, conflicts: [], boxes: boxes, message: '未找到色块，请拍清楚一盒磁带' };

    const numbers = (knownNumbers || []).filter(function (n) { return /^\d{6}$/.test(String(n)); });
    if (!numbers.length) return { ok: false, learned: 0, conflicts: [], boxes: boxes, message: '请输入 6 位已知编号' };

    const map = loadColorMap();
    const conflicts = [];
    let learned = 0;
    const count = Math.min(boxes.length, numbers.length);
    for (let bi = 0; bi < count; bi++) {
        const blocks = boxes[bi].blocks;
        const no = String(numbers[bi]);
        for (let k = 0; k < 6; k++) {
            const key = blocks[k].key;
            if (!key || key === 'unknown' || key === 'dark') continue;
            const digit = no.charAt(k);
            const prev = map[key];
            if (prev !== undefined && prev !== digit) {
                conflicts.push({ color: key, was: prev, now: digit, name: blocks[k].name });
            } else if (prev === undefined) {
                map[key] = digit;
                learned++;
            }
        }
    }
    if (learned > 0) saveColorMap(map);
    const info = getColorMapInfo();
    return {
        ok: true,
        learned: learned,
        conflicts: conflicts,
        boxes: boxes,
        learnedDigits: info.learnedDigits,
        message: '已学习 ' + learned + ' 个颜色对应' + (conflicts.length ? '，' + conflicts.length + ' 处冲突需核对' : ''),
    };
}

// ---------- 判读 ----------

// 查映射：精确匹配颜色类别即可（颜色类别本身已对光照鲁棒）。
function lookupKey(map, key) {
    if (map[key] !== undefined) return { digit: map[key], exact: true };
    return null;
}

// 按颜色判读编号。
// 返回 { numbers: 完整识别的编号[], partial: 含未知位的编号[], details: 每盒明细, learnedCount: 已学习数字数 }
async function recognizeByColor(imagePath, options) {
    const opts = options || {};
    const map = opts.map || loadColorMap();
    const sample = await sampleImageBlocks(imagePath, opts);
    const boxes = sample.boxes;
    const numbers = [];
    const partial = [];
    const details = [];
    for (let bi = 0; bi < boxes.length; bi++) {
        let no = '';
        const keys = [];
        let fuzzy = false;
        for (let k = 0; k < 6; k++) {
            const blk = boxes[bi].blocks[k];
            const hit = lookupKey(map, blk.key);
            keys.push(blk.key);
            if (hit) {
                no += hit.digit;
                if (!hit.exact) fuzzy = true;
            } else {
                no += '?';
            }
        }
        const detail = { no: no, keys: keys, colors: boxes[bi].blocks.map(function (b) { return b.name; }), complete: no.indexOf('?') < 0, fuzzy: fuzzy };
        details.push(detail);
        if (detail.complete) numbers.push(no);
        else partial.push(no);
    }
    const info = getColorMapInfo();
    return {
        numbers: uniqueNumbers(numbers),
        partial: partial,
        details: details,
        learnedCount: info.learnedCount,
        boxCount: boxes.length,
    };
}

function uniqueNumbers(list) {
    const seen = {};
    const out = [];
    for (let i = 0; i < list.length; i++) {
        if (!seen[list[i]]) { seen[list[i]] = true; out.push(list[i]); }
    }
    return out;
}

// 清空映射表（重新标定）
function resetColorMap() {
    try {
        wx.removeStorageSync(STORAGE_KEY);
        wx.removeStorageSync(STORAGE_META_KEY);
        return true;
    } catch (e) {
        return false;
    }
}

// ---------- 整排切格 ----------

// 把一整排磁带切成「格」：每格 = 一个位置（可能有磁带，也可能是空位）。
// 空位靠间距推算：列间距约为一个格距，超过 1.5 倍就说明中间漏了一个位置。
// 返回 { slots:[{empty, x, x0, x1, blocks}], pitch, width, height }
async function sampleRowSlots(imagePath, options) {
    const sample = await sampleImageBlocks(imagePath, options);
    const boxes = sample.boxes;
    if (!boxes.length) {
        return { slots: [], pitch: 0, width: sample.width, height: sample.height };
    }
    const centers = boxes.map(function (b) { return (b.x0 + b.x1) / 2; });
    const diffs = [];
    for (let i = 1; i < centers.length; i++) diffs.push(centers[i] - centers[i - 1]);
    diffs.sort(function (a, b) { return a - b; });
    const pitch = diffs.length ? diffs[Math.floor((diffs.length - 1) / 2)] : 60;

    const slots = [];
    for (let i = 0; i < boxes.length; i++) {
        if (i > 0 && pitch > 0) {
            const gap = centers[i] - centers[i - 1];
            const missing = Math.round(gap / pitch) - 1;
            for (let k = 0; k < missing; k++) {
                slots.push({
                    empty: true,
                    x: centers[i - 1] + (gap * (k + 1)) / (missing + 1),
                    blocks: [],
                });
            }
        }
        slots.push({
            empty: false,
            x: centers[i],
            x0: boxes[i].x0,
            x1: boxes[i].x1,
            y0: boxes[i].y0,
            y1: boxes[i].y1,
            blocks: boxes[i].blocks,
        });
    }
    return { slots: slots, pitch: pitch, width: sample.width, height: sample.height };
}

module.exports = {
    loadPixels,
    rgbToHsv,
    colorKey,
    colorName,
    colorClass,
    colorSlug,
    loadColorMap,
    saveColorMap,
    getColorMapInfo,
    sampleImageBlocks,
    sampleRowSlots,
    calibrate,
    recognizeByColor,
    resetColorMap,
};
