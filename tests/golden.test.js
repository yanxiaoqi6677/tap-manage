// 金标准端到端回归（gate 必须通过这一条才允许说「修好了」）。
//
// 它与其它测试的区别只有一点，但正是之前全部翻车的原因：
//   **模型替身会看拼版图**——图里没字，它就回 ??????，和真模型一样。
//   之前的替身无条件回 101822，所以「拼版白图」「裁到标签外」「压缩过头」这三类
//   真机必败的故障，在测试里永远不可能变红。
//
// 所以本文件断言三层：
//   L1 产物：拼版图必须真的含字（整图墨水 / 对比度 / 6 槽逐槽墨水），并打印实测值
//   L2 结果：链路最终必须出 101822（含反读纠正）
//   L3 可证伪：故意造白图 / 无 createImage，断言它们**必须失败或走兜底**
//       —— 没有 L3 的测试是「永远能过」的测试，等于没有
const harness = require('./lib/harness');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
    if (cond) { pass++; console.log('  PASS ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}

const env = harness.install({ fixture: 'one101822', workW: 872, workH: 1920 });
const recognizer = env.requireRecognizer();

async function run(name, apply, check) {
    console.log('\n== ' + name + ' ==');
    env.reset();
    apply(env);
    let detail = null;
    try {
        detail = await recognizer.recognizeImageDetailed('work.jpg', { fast: true });
    } catch (e) {
        const msg = String(e && (e.message || e.errMsg));
        console.log('  抛错：' + msg);
        check({ thrown: msg }, null);
        return;
    }
    const it = (detail.items || [])[0] || {};
    const nums = detail.numbers || [];
    const s = env.sheets[env.sheets.length - 1];
    const m = s ? env.measure(s.buf, s.w, s.h) : null;
    console.log('  拼版：' + (s ? (s.w + 'x' + s.h) : 'none') + (m
        ? '  墨水 ' + (m.darkFrac * 100).toFixed(2) + '%  对比 ' + m.sd.toFixed(1) +
          '  逐槽 ' + m.bins.map(function (v) { return (v * 100).toFixed(1); }).join('/') + '%'
        : ''));
    console.log('  模型调用 ' + env.calls + ' 次，出号 ' + JSON.stringify(nums) + '，source=' + (detail.source || '-'));
    check(detail, it);
}

let goodSheet = null;   // ①的真实拼版图，留给 ⑤ 做「判据能不能翻脸」的证伪

(async function () {
    // ① 正常一盘：产物必须有字，结果必须正确
    await run('真像素 → 拼版 → 出号', function () { }, function (detail, it) {
        if (!detail || detail.thrown) { ok(false, '不应抛错', String(detail && detail.thrown)); return; }
        const s = env.sheets[env.sheets.length - 1];
        goodSheet = s || null;
        ok(!!s, '确实生成了拼版图', s ? s.w + 'x' + s.h : 'none');
        const m = s ? env.measure(s.buf, s.w, s.h) : null;
        ok(!!m && m.darkFrac >= 0.008, 'L1 拼版图里有墨迹（不是白图）', m ? (m.darkFrac * 100).toFixed(2) + '%' : '-');
        ok(!!m && m.sd >= 18, 'L1 拼版图有对比度（不是糊成一团）', m ? m.sd.toFixed(1) : '-');
        ok(!!m && m.bins.filter(function (v) { return v < 0.004; }).length === 0,
            'L1 六个槽位每一槽都有字', m ? m.bins.map(function (v) { return (v * 100).toFixed(1); }).join('/') : '-');
        const nums = (detail && detail.numbers) || [];
        ok(nums.length === 1 && nums[0] === '101822', 'L2 最终出号 101822', JSON.stringify(nums));
        // L4 性能契约：定位一次解码即可，拼版复用它，不许再读一遍文件、再解码一遍整图。
        ok(env.decodes === 1, 'L4 整图只解码 1 次（拼版复用像素）', 'decodes=' + env.decodes);
        ok(env.calls === 1, 'L4 成功路径只发 1 轮模型', 'calls=' + env.calls);
    });

    // ② 模型反着读（就是用户遇到的 228101）：颜色证据必须把它倒回来
    await run('模型反读 228101', function (e) { e.answer = '228101 黄黄?黄红黄'; }, function (detail, it) {
        const nums = (detail && detail.numbers) || [];
        ok(nums.length === 1 && nums[0] === '101822', 'L2 反读被倒回 101822', JSON.stringify(nums));
        ok(it && it.flipped === true, '标记为已倒回', String(it && it.flipped));
        ok(env.calls === 1, 'L4 反读纠正不再多花一轮模型', 'calls=' + env.calls);
    });

    // ③ 可证伪：白图不能被当成"读过了"的证据
    await run('白图（drawImage 静默不画）', function (e) { e.blank = true; }, function (detail) {
        const nums = (detail && detail.numbers) || [];
        const src = String((detail && detail.source) || '');
        // 白图不允许作为读字证据：必须被判 BLANK 并转走整图兜底
        ok(src !== 'glyph', 'L3 白图没有被当成读字结果', 'source=' + src);
        // 兜底通道可能读出来（照片本身是好的），但绝不能给出一个错号
        ok(env.calls <= 1, 'L4 拼版失败时不再叠加多轮模型', 'calls=' + env.calls);
        ok(nums.length === 0 || (nums.length === 1 && nums[0] === '101822'),
            'L3 任何情况下都不给错号', JSON.stringify(nums));
    });

    // ④ 可证伪：拼版彻底不可用时，必须靠整图兜底出号（这是「最初版本能识别」的那条通道）
    await run('无 createImage → 整图兜底', function (e) { e.noCreateImage = true; }, function (detail) {
        const nums = (detail && detail.numbers) || [];
        ok(env.calls >= 1, 'L3 确实发了模型请求（兜底通道）', 'calls=' + env.calls);
        ok(nums.indexOf('101822') >= 0, 'L3 兜底仍能出号', JSON.stringify(nums));
    });

    // ⑤ 判据本身要能被证伪：把真拼版里的墨迹抹掉，可读性判据必须翻脸
    const s0 = goodSheet;
    if (s0) {
        const m0 = env.measure(s0.buf, s0.w, s0.h);
        ok(env.readable(m0) === true, 'L3 真拼版判定为可读', 'sd=' + m0.sd.toFixed(1));
        const erased = new Uint8ClampedArray(s0.buf);
        for (let i = 0; i < erased.length; i += 4) {
            if (0.299 * erased[i] + 0.587 * erased[i + 1] + 0.114 * erased[i + 2] < 95) {
                erased[i] = 255; erased[i + 1] = 255; erased[i + 2] = 255;
            }
        }
        const me = env.measure(erased, s0.w, s0.h);
        ok(env.readable(me) === false, 'L3 抹掉墨迹后判定为不可读（判据不是恒真）',
            'dark=' + (me.darkFrac * 100).toFixed(2) + '% sd=' + me.sd.toFixed(1));
    } else {
        ok(false, 'L3 需要一张真拼版来做证伪检查', 'none');
    }

    // ⑤ 替身本身会不会看错：给一张纯白数组，readable 必须是 false
    const blankBuf = new Uint8ClampedArray(600 * 200 * 4).fill(255);
    const bm = env.measure(blankBuf, 600, 200);
    ok(env.readable(bm) === false, 'L3 可读性判据认得白图', 'sd=' + bm.sd.toFixed(1));

    console.log('\n' + (fail === 0 ? '全部通过' : '失败 ' + fail + ' 项') + '  (' + pass + ' pass / ' + fail + ' fail)');
    process.exit(fail === 0 ? 0 : 1);
})();
