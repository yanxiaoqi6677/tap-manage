const assert = require('node:assert/strict');
const { findAlignmentLines, straightenLabel } = require('../miniprogram/utils/single-label-alignment');
const { alignedFrame } = require('../miniprogram/utils/scan-gate');

function makeLabel(horizontal, reversed, slope, withStripes) {
    const size = 420;
    const data = new Uint8Array(size * size * 4);
    const colors = [[234, 212, 35], [242, 100, 129], [235, 153, 51],
        [89, 170, 206], [205, 85, 189], [86, 190, 144]];
    for (let a = 58; a < 358; a++) {
        const slot = Math.floor((a - 58) / 50);
        const across = Math.round(size / 2 + (a - size / 2) * slope);
        for (let d = -36; d <= 10; d++) {
            const b = across + d;
            const x = horizontal ? (reversed ? a : size - 1 - a) : (reversed ? size - 1 - b : b);
            const y = horizontal ? (reversed ? size - 1 - b : b) : (reversed ? size - 1 - a : a);
            const p = (y * size + x) * 4;
            if (d >= -36 && d <= -14 && (a - 58) % 50 > 2) {
                data.set(colors[slot], p);
            } else if (d >= -8 && withStripes && Math.floor(a / 5) % 2) {
                data.fill(245, p, p + 3);
            }
            data[p + 3] = 255;
        }
    }
    return { width: size, height: size, data };
}

for (const [horizontal, reversed, slope] of [
    [false, false, 0.10], [false, true, -0.075], [true, false, -0.05], [true, true, 0.075],
]) {
    const frame = makeLabel(horizontal, reversed, slope, true);
    const candidates = findAlignmentLines(frame);
    assert.ok(candidates.length > 0);
    const expectedSlope = horizontal ? -slope : slope;
    const distance = candidate => Math.abs(candidate.anchor - frame.width / 2) +
        Math.abs(candidate.slope - expectedSlope) * frame.height;
    const line = candidates.filter(candidate => candidate.color)
        .sort((a, b) => distance(a) - distance(b))[0];
    assert.ok(line, '应保留与实际倾角匹配的校正候选');
    assert.ok(Math.abs(line.slope - expectedSlope) < 0.06);
    assert.equal(line.horizontal, horizontal);
    assert.equal(line.side, reversed ? 1 : -1);
    assert.equal(alignedFrame(frame).code, 'ALIGN');
    const { pixels, strip } = straightenLabel(frame, line, true);
    const digitX = Math.round((strip.x0 + strip.x1) / 2);
    const firstY = Math.round(strip.y0 + (strip.y1 - strip.y0) / 12);
    const lastY = Math.round(strip.y1 - (strip.y1 - strip.y0) / 12);
    const first = (firstY * pixels.width + digitX) * 4;
    const last = (lastY * pixels.width + digitX) * 4;
    assert.ok(pixels.data[first] > pixels.data[first + 2], '黄色首槽应保留在上端');
    assert.ok(pixels.data[last] < pixels.data[last + 2], '绿色末槽应保留在下端');
}

const withoutStripes = makeLabel(false, false, 0.10, false);
assert.deepEqual(findAlignmentLines(withoutStripes), []);
assert.equal(alignedFrame(withoutStripes), null);
console.log('单盘方向与倾斜校正回归通过');
