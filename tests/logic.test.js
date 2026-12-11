// 解析与门控单测：锁死「模型返回 7~12 位时不能整条丢掉」这个曾经的致命行为
const assert = require('assert');
global.wx = { getStorageSync: function () { return ''; }, setStorageSync: function () {}, removeStorageSync: function () {} };
const rec = require('../miniprogram/utils/recognizer');

function eq(actual, expected, label) {
    try {
        assert.deepStrictEqual(actual, expected);
        console.log('PASS', label);
    } catch (e) {
        console.log('FAIL', label, 'actual=', JSON.stringify(actual), 'expected=', JSON.stringify(expected));
        process.exitCode = 1;
    }
}

// 1) 两盘粘连（12 位）要拆回两个
eq(rec.normalizeDigitRuns(['100636100637']).numbers, ['100636', '100637'], '12位拆分');
// 2) 条码前缀（9 位）取尾 6 位
eq(rec.normalizeDigitRuns(['010978810']).numbers, ['978810'], '9位取尾6');
// 3) 正常 6 位原样保留
eq(rec.normalizeDigitRuns(['100636', '100637']).numbers, ['100636', '100637'], '6位原样');
// 4) 脏字符先清掉
eq(rec.normalizeDigitRuns(['NO.100636']).numbers, ['100636'], '清非数字');
// 5) 抢救要留痕
eq(rec.normalizeDigitRuns(['010978810']).repaired.length, 1, '抢救留痕');

// 6) 颜色解码不再作为编号来源：没有任何字形读数时，结果必须为空，不能拿颜色推的号顶上
eq(rec.buildFromGlyph([], { labels: [{ span: null, colors: ['黄', '红', '橙', '蓝', '青', '橙'] }] }).numbers.length, 0, '无字形读数则无编号');
// 7) 编号不连续不算错（柜内编号本来就不连续）
const gapRead = [{ no: '104376', filled: 6 }, { no: '104405', filled: 6 }];
eq(rec.buildFromGlyph(gapRead, null).needReview, 0, '不连续不标可疑');

// 9) 序列校验：倒退/重复标 warn
const seq = rec.checkSequence([
    { no: '100636' }, { no: '100638' }, { no: '100637' }, { no: '100637' },
]);
eq(seq[2].warn, true, '倒退标黄');
eq(seq[3].warn, true, '重复标黄');
console.log('logic tests done');
