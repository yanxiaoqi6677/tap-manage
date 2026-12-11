// 利用条码条纹找出标签的长轴，再用彩色块所在的一侧决定阅读方向。
const glyphMatch = require('./glyph-match');
const photoRecognizer = require('./photo-recognizer');
const labelDetect = require('./label-detect');

const SLOPES = [-0.24, -0.20, -0.16, -0.13, -0.10, -0.075, -0.05, -0.025, 0,
    0.025, 0.05, 0.075, 0.10, 0.13, 0.16, 0.20, 0.24];
const MAX_LINES = 5;

function pixelSignals(pixels) {
    const { width, height, data } = pixels;
    const stripes = new Uint8Array(width * height);
    const color = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < stripes.length; i++, p += 4) {
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const high = Math.max(r, g, b), low = Math.min(r, g, b);
        const chroma = high - low;
        const light = (r + g + b) / 3;
        if (chroma < 48 && (light > 145 || light < 117)) stripes[i] = light > 145 ? 2 : 1;
        if (chroma >= 40 && high >= 105) color[i] = chroma;
    }
    return { stripes, color };
}

function barcodeLines(pixels, signals, horizontal) {
    const { width, height } = pixels;
    const length = horizontal ? width : height;
    const span = horizontal ? height : width;
    const stride = Math.max(3, Math.floor(span / 170));
    const gap = Math.max(23, length * 0.026);
    const at = horizontal ? (along, across) => across * width + along : (along, across) => along * width + across;
    const lines = [];

    for (const slope of SLOPES) {
        for (let anchor = 0; anchor < span; anchor += stride) {
            let previous = 0, first = -1, last = -1, edges = 0;
            function recordLine() {
                const size = last - first;
                if (edges < 33 || size < length * 0.12 || size > length * 0.86 || edges * 16 < size) return;
                const offset = Math.round(size * 0.086);
                let minus = 0, plus = 0, count = 0;
                for (let a = first + 8; a < last - 7; a += 8) {
                    const b = Math.round(anchor + (a - length / 2) * slope);
                    if (b - offset < 0 || b + offset >= span) continue;
                    minus += signals.color[at(a, b - offset)];
                    plus += signals.color[at(a, b + offset)];
                    count++;
                }
                if (!count || Math.abs(minus - plus) < count * 20) return;
                const strength = Math.max(minus, plus) / count;
                if (strength < 35) return;
                const side = minus > plus ? -1 : 1;
                const score = edges * (0.65 + Math.min(100, strength) / 200);
                lines.push({ horizontal, anchor, slope, first, last, side, score });
            }

            for (let a = 0; a < length; a += 2) {
                const b = Math.round(anchor + (a - length / 2) * slope);
                if (b < 0 || b >= span) continue;
                const value = signals.stripes[at(a, b)];
                if (!value) continue;
                if (previous && value !== previous) {
                    if (a - last > gap) {
                        recordLine();
                        first = a;
                        edges = 0;
                    }
                    if (first < 0) first = a;
                    edges++;
                    last = a;
                }
                previous = value;
            }
            recordLine();
        }
    }
    return lines;
}

// 条纹也可能经过下方的 R 标签。用连续彩色区域确定实际数字区的起止位置。
function colorSpan(pixels, signals, line) {
    const length = line.horizontal ? pixels.width : pixels.height;
    const span = line.horizontal ? pixels.height : pixels.width;
    const size = line.last - line.first;
    const start = Math.max(0, line.first - Math.round(size * 0.07));
    const end = Math.min(length, line.last + size * 0.055);
    const near = Math.round(size * 0.048);
    const far = Math.round(size * 0.10);
    const minColor = Math.max(3, Math.floor(size * 0.008));
    const step = 3;
    let first = -1, last = -1, bestStart = -1, bestEnd = -1, count = 0, bestCount = 0;
    for (let a = start; a < end; a += step) {
        const base = Math.round(line.anchor + (a - length / 2) * line.slope);
        let colored = 0;
        for (let off = near; off <= far; off += 2) {
            const b = base + off * line.side;
            if (b < 0 || b >= span) continue;
            const i = line.horizontal ? b * pixels.width + a : a * pixels.width + b;
            if (signals.color[i]) colored++;
        }
        if (colored < minColor) continue;
        if (a - last > size * 0.07) {
            first = a;
            count = 0;
        }
        if (first < 0) first = a;
        last = a;
        count++;
        if (count > bestCount) {
            bestStart = first;
            bestEnd = last;
            bestCount = count;
        }
    }
    const usable = bestEnd - bestStart;
    if (usable < size * 0.61 || usable > size * 1.08 || bestCount * step < usable * 0.66) return null;
    return { first: bestStart, last: bestEnd };
}

function findAlignmentLines(pixels) {
    if (!pixels || !pixels.data || !pixels.width || !pixels.height) return [];
    const signals = pixelSignals(pixels);
    const lines = barcodeLines(pixels, signals, false).concat(barcodeLines(pixels, signals, true));
    lines.sort((a, b) => b.score - a.score);
    const selected = [];
    for (const line of lines) {
        if (line.score < lines[0].score * 0.75) break;
        if (selected.some(item => line.horizontal === item.horizontal && line.side === item.side &&
            Math.abs(line.anchor - item.anchor) < 9 && Math.abs(line.slope - item.slope) < 0.018)) continue;
        selected.push({ ...line, color: colorSpan(pixels, signals, line) });
        if (selected.length === MAX_LINES) break;
    }
    return selected;
}

// 直接从已经解码的像素裁出竖直标签，避免旋转整图或再做 JPEG 编解码。
function straightenLabel(pixels, line, tight) {
    const range = tight ? line.color : line;
    if (!range) return null;
    const length = line.horizontal ? pixels.width : pixels.height;
    const size = range.last - range.first;
    const stripeSize = line.last - line.first;
    const padding = Math.round(size * 0.072);
    const left = Math.round(stripeSize * (tight ? 0.112 : 0.14));
    const right = Math.round(size * (tight ? 0.027 : 0.068));
    const width = left + right, height = size + 2 * padding;
    const data = new Uint8Array(width * height * 4);
    const direction = line.horizontal ? line.side : -line.side;
    for (let y = 0; y < height; y++) {
        const a = direction === 1 ? range.first - padding + y : range.last + padding - y;
        const base = line.anchor + (a - length / 2) * line.slope;
        for (let x = 0; x < width; x++) {
            const b = Math.round(base + (left - x) * line.side);
            const sx = line.horizontal ? a : b, sy = line.horizontal ? b : a;
            const dst = (y * width + x) * 4;
            data[dst + 3] = 255;
            if (sx < 0 || sx >= pixels.width || sy < 0 || sy >= pixels.height) continue;
            const src = (sy * pixels.width + sx) * 4;
            data[dst] = pixels.data[src];
            data[dst + 1] = pixels.data[src + 1];
            data[dst + 2] = pixels.data[src + 2];
        }
    }

    // 仅提供给完整色带的复核。框的右沿落在数字一侧，避开黑白条纹。
    const strip = tight ? {
        x0: Math.round(stripeSize * 0.009), x1: Math.round(stripeSize * 0.077),
        y0: padding, y1: height - padding,
    } : null;
    return { pixels: { data, width, height }, strip };
}

function readAlignedLabel(pixels, acceptsColor) {
    const lines = findAlignmentLines(pixels);
    const narrow = [];
    const reads = new Map();

    function read(picture, label, line) {
        const result = glyphMatch.readTag(picture, { ...(label.span || label.box), pitch: label.pitch }, label.rgbs);
        if (!result || !result.ok || !acceptsColor(result.no, label.colors)) return;
        reads.set(result.no, { result, colors: label.colors, horizontal: line.horizontal, skew: line.slope });
    }

    function locateAndRead(picture, line) {
        const grid = photoRecognizer.analyzePixels(picture);
        const complete = grid.labels.filter(label => label.filled === 6);
        if (complete.length === 1) read(picture, complete[0], line);
    }

    for (const line of lines) {
        const crop = straightenLabel(pixels, line, true);
        if (crop) {
            narrow.push({ ...crop, line });
            locateAndRead(crop.pixels, line);
        }
    }
    if (!reads.size && lines.length) {
        const crop = straightenLabel(pixels, lines[0], false);
        locateAndRead(crop.pixels, lines[0]);
    }
    if (!reads.size) {
        // 条纹与色带均完整，但标签检测器没有找到独立色条时，按色带分成六槽复核。
        for (const { pixels: picture, strip, line } of narrow) {
            const { data, width, height } = picture;
            const sampled = labelDetect.sampleByPitch(data, width, height, strip, (strip.y1 - strip.y0) / 6);
            if (sampled.filled !== 6) continue;
            read(picture, {
                span: sampled.span || strip, pitch: sampled.pitch,
                colors: sampled.slots.map(slot => slot.key),
                rgbs: sampled.slots.map(slot => slot.rgb),
            }, line);
        }
    }
    // 不同校正结果有分歧时由原有兜底处理。
    return { value: reads.size === 1 ? reads.values().next().value : null, ambiguous: reads.size > 1 };
}

module.exports = { findAlignmentLines, straightenLabel, readAlignedLabel };
