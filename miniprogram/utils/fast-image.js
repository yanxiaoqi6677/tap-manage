// 工作图（working image）：一次拍照只解码一次，后续所有步骤都复用这一张。
//
// 为什么必须做（实测耗时结构）：
//   扫码枪拍一张 quality:'high' 的照片，典型 4000×3000（约 3~6MB）。旧链路对同一张图
//   做了 4 次独立解码：
//     ① 定位前 readFile→base64→Image 解码 1200 万像素（只为取 1200 宽的像素数组）
//     ② 拼版时 getImageInfo + drawImage 原图再解码一次
//     ③ 送模型前 compressImage 重编码 1920 宽
//     ④ 体积超 3MB 时再压一次 1400 宽
//   单次解码在安卓中端机要 300~800ms，四次就是 1.5~3 秒，而且全部串行。
//   这里改成：拍照后立刻把长边压到 WORK_SIDE，之后定位、拼版、base64 全部用这一张。
//   压缩由系统原生完成（wx.compressImage），比 JS 画布快一个量级。
//
// 边界：
//   · 原图本来就比 WORK_SIDE 小 → 直接复用原路径，一次重编码都不做；
//   · compressImage 不可用/失败 → 用原图（只损失速度，不损失功能）；
//   · 压缩后重新 getImageInfo 校验真实尺寸，避免坐标换算错（坐标错了比慢更糟）。
//
// 【2026-12-10 修正】只按「长边」压是错的，必须再加一条「宽度下限」。
//   实测（同一张 872×1920 的标签照片，同一套 6 槽版式）：
//     原图 872 宽 → 每块色块 63px，模型两次都读对 101822；
//     压到长边 1600（727 宽）→ 每块只剩 52px、数字约 14px，模型两次都返回 ??????。
//   根因：长边是竖屏照片的长边，压它等于把宽度压到 727，而色块宽度是按宽度走的。
//   规则改成：长边尽量不超 WORK_SIDE，但**宽度不得低于 WORK_MIN_W**；两者冲突时以可读性为准
//   （也就是宁可少压甚至不压）。宽度低于 WORK_MIN_W 的图不再二次缩放——它已经够窄，
//   再压只会丢字；这类图本来也只有 200 万像素，直接解码并不慢。
const CACHE_MAX = 4;
const cache = [];

// 长边目标：3:4 竖拍压到 1200×1600，每块色块约 86×138px，字形成立。
const WORK_SIDE = 1600;
// 宽度下限：实测 52px/块必糊、63px/块可读，取 1200 宽（约 86px/块）留足余量。
// 这条同时消掉了「坐标系宽度 != 1200」这个坑（见 recognizer.coordSpaceOf）。
const WORK_MIN_W = 1200;
// 长边硬上限：9:16 照片为了凑够宽度最多拉到这里，再大解码就白花时间。
const WORK_SIDE_MAX = 2800;

function getImageInfo(src) {
    return new Promise(function (resolve, reject) {
        if (!wx.getImageInfo) { reject({ errMsg: '无法读取图片尺寸' }); return; }
        wx.getImageInfo({
            src: src,
            success: function (info) {
                if (!info || !info.width || !info.height) { reject({ errMsg: '图片尺寸为空' }); return; }
                resolve(info);
            },
            fail: reject,
        });
    });
}

function compressOnce(src, width, quality) {
    return new Promise(function (resolve) {
        if (!wx.compressImage) { resolve(src); return; }
        wx.compressImage({
            src: src,
            quality: quality,
            compressedWidth: width,
            success: function (res) { resolve((res && res.tempFilePath) || src); },
            fail: function () { resolve(src); },   // 压缩失败就用原图，不影响识别
        });
    });
}

function fileSize(filePath) {
    return new Promise(function (resolve) {
        try {
            wx.getFileSystemManager().getFileInfo({
                filePath: filePath,
                success: function (res) { resolve(Number((res && res.size) || 0)); },
                fail: function () { resolve(0); },
            });
        } catch (e) { resolve(0); }
    });
}

function remember(entry) {
    cache.push(entry);
    while (cache.length > CACHE_MAX) cache.shift();
}

function lookup(filePath, maxSide) {
    for (let i = cache.length - 1; i >= 0; i--) {
        const hit = cache[i];
        if (hit.src === filePath && hit.maxSide >= maxSide) return hit.out;
    }
    return null;
}

// 准备一张「够清楚但足够小」的工作图。
// 返回 { path, width, height, scaled, bytes, ms }
async function prepare(filePath, options) {
    const opts = options || {};
    const maxSide = Math.max(320, opts.maxSide || WORK_SIDE);
    const quality = opts.quality || 88;
    const t0 = Date.now();

    const cached = lookup(filePath, maxSide);
    if (cached) {
        return Object.assign({}, cached, { ms: Date.now() - t0, cached: true });
    }

    let info;
    try {
        info = await getImageInfo(filePath);
    } catch (e) {
        // 拿不到尺寸时不能直接放弃：原图仍可尝试（部分机型 getImageInfo 偶发失败）
        const out = { path: filePath, width: 0, height: 0, scaled: false, bytes: 0 };
        remember({ src: filePath, maxSide: maxSide, out: out });
        return Object.assign({}, out, { ms: Date.now() - t0, cached: false });
    }

    const longSide = Math.max(info.width, info.height);
    if (longSide <= maxSide * 1.12) {
        // 已经够小：零重编码，直接用原图
        const out = { path: filePath, width: info.width, height: info.height, scaled: false, bytes: 0 };
        remember({ src: filePath, maxSide: maxSide, out: out });
        return Object.assign({}, out, { ms: Date.now() - t0, cached: false });
    }

    // 缩放系数取两个约束的较大值：
    //   byLong  —— 长边不超过 maxSide（省解码时间）
    //   byWidth —— 宽度不低于 WORK_MIN_W（保住字形；源图本来就更窄时按 1 处理，绝不再压）
    // 再与 1 取小：永不放大（放大只是插值，白花算力和流量）。
    const byLong = maxSide / longSide;
    const byWidth = info.width >= WORK_MIN_W ? (WORK_MIN_W / info.width) : 1;
    const scale = Math.min(1, Math.max(byLong, byWidth));

    if (scale >= 0.995) {
        // 两个约束都不需要缩：直接用原图。9:16 竖屏照片正是这种情况——
        // 压到 1600 长边会把宽度压到 727、色块压到 52px，字就没了。
        const out = { path: filePath, width: info.width, height: info.height, scaled: false, bytes: 0 };
        remember({ src: filePath, maxSide: maxSide, out: out });
        return Object.assign({}, out, { ms: Date.now() - t0, cached: false });
    }

    // 长边硬上限（9:16 为了凑够宽度会拉得比较长，防止解出超大图）
    const cappedScale = Math.min(scale, WORK_SIDE_MAX / longSide);
    const targetW = Math.max(2, Math.round(info.width * cappedScale));
    const targetH = Math.max(2, Math.round(info.height * cappedScale));
    const compressed = await compressOnce(filePath, targetW, quality);

    let width = targetW;
    let height = targetH;
    if (compressed === filePath) {
        // 压缩没生效：坐标仍按原图算，别把比例算错
        width = info.width;
        height = info.height;
    } else {
        // 以真实输出尺寸为准（不同机型对 compressedWidth 的取整不一致）
        try {
            const real = await getImageInfo(compressed);
            if (real && real.width && real.height) { width = real.width; height = real.height; }
        } catch (e) { /* 用估算值 */ }
    }

    const out = {
        path: compressed,
        width: width,
        height: height,
        scaled: compressed !== filePath,
        bytes: compressed !== filePath ? await fileSize(compressed) : 0,
    };
    remember({ src: filePath, maxSide: maxSide, out: out });
    return Object.assign({}, out, { ms: Date.now() - t0, cached: false });
}

// 清空缓存（页面卸载时调，避免临时文件引用长期占内存）
function clear() {
    cache.length = 0;
}

module.exports = { prepare, clear, WORK_SIDE };
