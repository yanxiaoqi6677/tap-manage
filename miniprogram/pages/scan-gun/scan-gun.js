// 扫码枪式连续扫描：摄像头常开，把一盘磁带标签放进取景框，自动识别，响一下即进入下一盘。
//
// 为什么单独做一个页面，而不是继续改拍整排/整柜：
//   整柜照里标签被遮挡、透视、分辨率不足的问题在物理上无解（实测 5 盘里有 2 盘只露 4 块）。
//   用户真正要的是「一次对准一个、扫完就下一个」，画面里只有一盘时读字成功率最高。
//
// 三种出号路径，任何一种成立就能扫到（早期版本只有第一种，阈值一偏就完全扫不出）：
//   ① 自动：闸门连过 2 帧 → takePhoto → 读字。
//   ② 兜底：画面里**有标签**但闸门某项不达标，持续对准约 1.6 秒 → 也拍一张高清图去读。
//            （本地 240 宽的判据分不清 30%/40%，但它分得清「有盘/没盘」，所以让它只当引信）
//   ③ 手动：点「扫这一张」= 扫码枪扳机，任何时候立刻拍一张。真机排障全靠它——
//            按下能出号 = 闸门问题；按下提示「字没看清」= 识别问题。
const scanGate = require('../../utils/scan-gate');
const draft = require('../../utils/draft');

const CHECK_INTERVAL = 160;      // 两次闸门之间的最小间隔（ms）
const NEED_STABLE = 2;           // 连续多少帧合格才自动拍（防手抖切在块缝上）
const FALLBACK_FRAMES = 10;       // 有标签但不达标，累计多少帧后兜底拍（约 1.6s）
const FALLBACK_MAX = 3;           // 兜底自动拍最多连续几次，之后只认手动
const COOLDOWN = 700;            // 出一盘后的冷却
const FRAME_WATCH = 2600;        // 注册监听后多久一帧都没来 → 判定取景没启动
// 一次按下，内部最多再补拍几帧（合计 1 + AUTO_RETRY 次）。
// 作用是把「用户扫三次才成一次」变成「按一次，机器自己扫三次再投票」：
// 用户只需要举稳，不用反复点；三次里有任意一次读全就直接出号。
const AUTO_RETRY = 1;
const RETRY_GAP = 240;           // 补拍前的间隔，给摄像头重新对焦
const SCAN_DEADLINE = 18000;     // 一次按下（含全部补拍）的总时限，超了就明确失败
// 识别硬截止：recognizer 内部预算 12s，这里再兜 2s。
// 意义不是「多等」，而是「一定会有结论」——旧版本没有任何时限，
// 请求一旦挂住，busy 会永久为 true，页面从此再也不扫，只能退出重进。
const RECOG_HARD_TIMEOUT = 14000;

// 给 Promise 加绝对截止时间（会清掉定时器，避免每次拍照留一个 14s 定时器）
function deadline(promise, ms) {
    return new Promise(function (resolve, reject) {
        let done = false;
        const timer = setTimeout(function () {
            if (done) return;
            done = true;
            const err = new Error('deadline');
            err.code = 'TIMEOUT';
            err.message = '识别超时';
            reject(err);
        }, ms);
        promise.then(function (v) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(v);
        }, function (e) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reject(e);
        });
    });
}

Page({
    data: {
        count: 0,
        recent: [],          // [{no, dup, key}]
        hint: '把标签对准框内',
        ok: false,
        busy: false,
        cooling: false,
        flash: 'torch',      // 柜内光线暗，默认开手电补光；按钮可关
        camError: '',
        demo: false,         // 显示「扫这一张」按钮（降级或取景异常时更明显）
        diag: '',            // 诊断行：帧尺寸/条数/长边占比/槽数/颜色数/拦截码
        showDiag: true,
    },

    onLoad() {
        const d = draft.loadDraft();
        this.setData({ count: (d.numbers || []).length });
        this._ctx = null;
        this._running = false;
        this._stable = 0;
        this._seen = 0;
        this._fallbackUsed = 0;
        this._lastCheck = 0;
        this._hint = '';
        this._timer = null;
        this._listener = null;
        this._frameWatch = null;
        this._frames = 0;
        this._watchRetry = 0;
        this._diagAt = 0;
        this._fine = null;
        this._clock = null;
        this._recogToken = 0;
        this._autoTry = 0;        // 本轮已补拍次数
        this._tries = [];         // 本轮各次读到的结果（用于投票）
        this._scanEnd = 0;        // 本轮总截止时间
    },

    onShow() {
        const d = draft.loadDraft();
        this.setData({ count: (d.numbers || []).length });
        this._start();
    },

    onHide() { this._stop(); },
    onUnload() { this._stop(); },

    // ---------- 摄像头 ----------
    onCameraReady() {
        this.setData({ camError: '' });
        // 关键：initdone 之前注册的监听在很多机型上收不到帧，而且不会报错。
        // 所以这里必须强制重注册，否则页面会一直停在初始提示、永远扫不到号。
        this._openFrames(true);
    },

    onCameraError(e) {
        this.setData({
            camError: (e && e.detail && e.detail.errMsg) || '摄像头打不开',
            demo: true,
        });
        this._stop();
    },

    _openFrames(force) {
        try {
            if (!this._ctx) this._ctx = wx.createCameraContext();
            if (typeof this._ctx.onCameraFrame !== 'function') {
                this.setData({ demo: true, hint: '当前微信不支持实时取景，点「扫这一张」' });
                return;
            }
            if (this._running && !force) return;
            this._detach();
            this._running = true;
            this._frames = 0;
            this._listener = this._ctx.onCameraFrame(this.onFrame.bind(this));
            this._armWatch();
        } catch (e) {
            this.setData({ demo: true, hint: '实时取景不可用，点「扫这一张」' });
        }
    },

    _detach() {
        this._running = false;
        if (this._listener && typeof this._listener.stop === 'function') {
            try { this._listener.stop(); } catch (e) { /* ignore */ }
        }
        this._listener = null;
        if (this._frameWatch) { clearTimeout(this._frameWatch); this._frameWatch = null; }
    },

    _armWatch() {
        const that = this;
        if (this._frameWatch) clearTimeout(this._frameWatch);
        this._frameWatch = setTimeout(function () {
            that._frameWatch = null;
            if (that._frames > 0) return;
            // 一帧都没来：显示诊断与手动入口，让用户至少能扫
            that.setData({
                demo: true,
                diag: '取景未启动（没收到帧）',
                hint: '点「扫这一张」直接拍；若一直这样请退出重进',
            });
            // 重注册一次通常能救回来（监听装在了 initdone 之前）；连续两次都不行就别再空转
            if (that._watchRetry < 2) {
                that._watchRetry++;
                that._openFrames(true);
            }
        }, FRAME_WATCH);
    },

    _stop() {
        this._detach();
        this._stopClock();
        this._recogToken++;          // 让在途识别结果作废，不再回写页面
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    },

    // 识别期间显示已用时。旧版本只显示静态的「识别中…」，
    // 用户在 8~20 秒里看不到任何变化，会以为已经卡死，这是「没有后续」的观感来源。
    _startClock() {
        const that = this;
        const t0 = Date.now();
        this._stopClock();
        this._clock = setInterval(function () {
            const s = ((Date.now() - t0) / 1000).toFixed(1);
            that.setData({ hint: '识别中… ' + s + 's' });
        }, 250);
    },

    _stopClock() {
        if (this._clock) { clearInterval(this._clock); this._clock = null; }
    },

    _start() {
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
        this._stopClock();
        this._recogToken++;              // 上一次在途识别结果作废
        this._stable = 0;
        this._seen = 0;
        this._watchRetry = 0;
        this._hintHold = 0;
        // 从后台回来时把 busy/cooling 清掉：否则上次被挂住的识别会让页面永久卡在「识别中」
        this.setData({ busy: false, cooling: false });
        this._setHint('把标签对准框内', false);
        this._openFrames(false);
    },

    _setHint(text, ok) {
        if (this.data.busy || this.data.cooling) {
            if (this.data.ok) this.setData({ ok: false });
            return;
        }
        // 失败原因（超时/字没看清/网络）要在屏幕上留够 3 秒：
        // 冷却只有 600ms，旧实现里这句提示一闪就被「把标签对准框内」盖掉，
        // 用户根本不知道刚才为什么没出号，只会觉得「扫了没反应」。
        if (!ok && Date.now() < (this._hintHold || 0)) return;
        if (text === this._hint && !!ok === !!this.data.ok) return;
        this._hint = text;
        this.setData({ hint: text, ok: !!ok });
    },

    _paintDiag(st, code) {
        const now = Date.now();
        // 刚识别完：先让「耗时分解」这一行留 2.5 秒，不然会被逐帧诊断立刻顶掉。
        // 「10 秒到底花在哪」这个问题，只有这一行能回答。
        if (this._diagHold && now < this._diagHold) return;
        if (now - this._diagAt < 400) return;
        this._diagAt = now;
        const d = this.data.diag;
        // 结构分放第一位：真机上「扫不到」最常见的原因不是槽数或距离，而是
        // 画面里根本没有像标签的东西（背景被当成候选，或标签没进框）。
        // 分低就往「对准标签正面」引导，分高但出不了号才是读字通道的问题。
        const text = '分' + (st.score == null ? '-' : st.score.toFixed(2))
            + ' 字' + (st.glyph == null ? '-' : st.glyph.toFixed(1))
            + ' 条' + (st.n || 0) + '/' + (st.strong || 0)
            + ' 长' + Math.round((st.ratio || 0) * 100) + '%'
            + ' 槽' + (st.filled || 0) + ' 色' + (st.keys || 0)
            + ' ' + (st.w || 0) + '×' + (st.h || 0)
            + ' ' + code;
        if (text !== d) this.setData({ diag: text });
    },

    // ---------- 闸门 ----------
    onFrame(frame) {
        if (!this._running) return;
        this._frames++;

        // 尺寸/格式校验放在最前面：拿不到可用像素时，必须让用户看见原因，不能静默 return
        const norm = scanGate.normalizeFrame(frame);
        if (norm.error) {
            const now = Date.now();
            if (now - this._diagAt > 800) {
                this._diagAt = now;
                this.setData({ diag: '帧异常：' + (norm.message || norm.error), demo: true });
            }
            return;
        }

        if (this.data.busy || this.data.cooling) return;
        const now = Date.now();
        if (now - this._lastCheck < CHECK_INTERVAL) return;
        this._lastCheck = now;

        let small = scanGate.downsample(norm, scanGate.FRAME_TARGET_W);
        let g;
        try {
            g = scanGate.gate(small.data, small.width, small.height);
            // 240 宽说「没看到标签」（NONE）或「不像标签」（NOTAG）时，用 360 再复查一次：
            // 稍远时色块只有十来像素，降采样太狠会把色块抹平、字形也一起抹掉，
            // 结构分被压低。复查更好就用复查结果，避免因分辨率损失而误判成背景。
            if (g.code === 'NONE' || g.code === 'NOTAG') {
                const fine = scanGate.downsample(norm, scanGate.FINE_TARGET_W);
                const g2 = scanGate.gate(fine.data, fine.width, fine.height);
                const s1 = (g.stats && g.stats.score) || 0;
                const s2 = (g2.stats && g2.stats.score) || 0;
                if (g2.code !== 'NONE' && (g2.ok || s2 > s1)) { g = g2; small = fine; }
                if (g.code === 'NONE' || g.code === 'NOTAG') g = scanGate.alignedFrame(fine) || g;
            }
            this._paintDiag(g.stats || { w: small.width, h: small.height }, g.code);
        } catch (e) {
            return;
        }

        // NOTAG（画面里没有像标签的东西）与 NONE 同等处理：不累计、不拍、不请求模型
        if (g.code === 'NONE' || g.code === 'NOTAG') {
            this._stable = 0;
            this._seen = 0;
            this._setHint(g.hint, false);
            return;
        }

        this._seen++;
        if (g.ok) {
            this._stable++;
            if (this._stable < NEED_STABLE) { this._setHint(g.hint, true); return; }
            this._snap(false);
            return;
        }

        // 有标签但没达标：不再死等（这正是「完全扫不到」的来源），计满就兜底拍一张送去读字。
        this._stable = 0;
        if (this._seen >= FALLBACK_FRAMES && this._fallbackUsed < FALLBACK_MAX) {
            this._fallbackUsed++;
            this._snap(true);
            return;
        }
        this._setHint(g.hint, false);
    },

    _snap(byFallback, isRetry) {
        if (this.data.busy) return;
        if (!isRetry) {
            // 新的一轮按下：清零补拍次数与历史，重设计时
            this._autoTry = 0;
            this._tries = [];
            this._scanEnd = Date.now() + SCAN_DEADLINE;
        }
        this._stable = 0;
        this._seen = 0;
        this.setData({ busy: true, ok: false, hint: byFallback ? '试着读一下…' : '识别中…' });
        this._hint = '识别中…';
        const that = this;
        if (!this._ctx) { that.setData({ busy: false }); that.onShot(); return; }
        const captureStarted = Date.now();
        this._ctx.takePhoto({
            quality: 'high',
            success: function (res) { that._recognize(res.tempImagePath, Date.now() - captureStarted); },
            fail: function (e) {
                that._fail('拍照失败：' + ((e && e.errMsg) || '试试点「扫这一张」'));
            },
        });
    },

    // 读不出时的自动补拍。只对「字没看清」有意义：
    // 网络/超时重拍同一画面基本没救，那类失败已经在 catch 分支直接告诉用户了。
    // 补拍不是「多等」，而是「按住不动，机器自己再对一次」——实测扫码枪场景
    // 最容易失败的原因是手抖/对焦抖动，隔 240ms 再拍一帧成功率明显不同。
    _retry() {
        if (this._autoTry >= AUTO_RETRY) return false;
        if (!this._ctx || this.data.camError) return false;
        if (this._scanEnd && Date.now() > this._scanEnd) return false;
        this._autoTry++;
        this._stopClock();
        this.setData({
            busy: false,
            ok: false,
            hint: '没看清，自动重拍 ' + (this._autoTry + 1) + '/' + (AUTO_RETRY + 1),
        });
        this._hint = '';
        const that = this;
        if (this._timer) clearTimeout(this._timer);
        this._timer = setTimeout(function () {
            that._timer = null;
            if (that.data.busy) return;
            that._snap(false, true);
        }, RETRY_GAP);
        return true;
    },

    // 多帧拼合：几次都没读全、但缺的位互补时，能拼出一个完整编号。
    // 只在「所有已读到的位彼此不冲突」时才拼——冲突说明其中有一帧读错了，
    // 拼出来的编号会看着完整其实是错的，那种宁可让用户重扫。
    _mergePartial() {
        const slots = ['', '', '', '', '', ''];
        let conflict = false;
        for (let k = 0; k < this._tries.length; k++) {
            const s = String(this._tries[k].no || '');
            if (!/^[0-9?]{6}$/.test(s)) continue;
            for (let i = 0; i < 6; i++) {
                const c = s.charAt(i);
                if (c === '?') continue;
                if (!slots[i]) slots[i] = c;
                else if (slots[i] !== c) conflict = true;
            }
        }
        if (conflict) return '';
        const merged = slots.join('');
        return /^\d{6}$/.test(merged) ? merged : '';
    },

    // 手动扳机 / 降级入口：直接用系统相机拍一张
    onShot() {
        const that = this;
        // 新的一轮：补拍额度与历史清零（系统相机拍完就直接进入识别，不再自动补拍）
        this._autoTry = AUTO_RETRY;
        this._tries = [];
        this._scanEnd = Date.now() + SCAN_DEADLINE;
        wx.chooseMedia({
            count: 1, mediaType: ['image'], sourceType: ['camera'], camera: 'back',
            success: function (res) {
                that.setData({ busy: true, hint: '识别中…' });
                that._hint = '识别中…';
                that._recognize(res.tempFiles[0].tempFilePath);
            },
            fail: function (err) {
                if (String((err && err.errMsg) || '').indexOf('cancel') >= 0) { that.setData({ busy: false }); return; }
                that._fail('拍照失败');
            },
        });
    },

    // 扳机：摄像头本身可用时用它自己拍（不跳系统相机，节奏最接近扫码枪）
    onTrigger() {
        if (this.data.busy) return;
        this._fallbackUsed = 0;
        if (this._ctx && !this.data.camError) { this._snap(false); return; }
        this.onShot();
    },

    // ---------- 高清确认 ----------
    async _recognize(filePath, captureMs) {
        const token = ++this._recogToken;
        const t0 = Date.now();
        this._startClock();
        let numbers = [];
        let seen = 0;
        let note = '';
        let items = [];
        let timing = null;   // 各阶段耗时（recognizer 回传），用来回答「10 秒花在哪」
        try {
            const api = require('../../utils/recognizer');
            // 本次可用预算 = 本轮剩余时间，且不超过单次硬截止。
            // 传下去之后，「拼版 → 整图兜底」这条链也受它约束，三次补拍不会累加成几十秒。
            const left = this._scanEnd ? (this._scanEnd - Date.now()) : RECOG_HARD_TIMEOUT;
            const budget = Math.max(4000, Math.min(RECOG_HARD_TIMEOUT, left));
            // fast: 优先一次出号；失败时 recognizer 内部按剩余预算补一次整图直送
            //（那是最初版本唯一的通道）。真正的多轮由本页自动补拍 + 互补拼合来做。
            const detail = await deadline(
                api.recognizeImageDetailed(filePath, { fast: true, budgetMs: budget }),
                budget + 1200
            );
            numbers = (detail.numbers || []).slice();
            seen = detail.seen || numbers.length;
            items = detail.items || [];
            timing = detail.timing || null;
            if (!numbers.length) {
                // 顶层 note 优先（快速通道在「高清图里没定位到标签」时会直接给一句可操作的提示）
                if (detail.note) note = detail.note;
                if (items.length) {
                    const it = items[0];
                    const sub = (it && it.note) ? it.note : '';
                    if (it && it.raw) note = '读到 ' + it.raw + (sub ? '，' + sub : '');
                    else if (sub) note = sub;
                }
            }
        } catch (e) {
            if (token !== this._recogToken) return;
            this._stopClock();
            const code = (e && e.code) || '';
            const msg = String((e && (e.message || e.errMsg)) || '');
            if (code === 'TIMEOUT' || /超时/.test(msg)) {
                this._fail('这次太慢，已中断；请重扫一次');
            } else if (/网络|network|NETWORK/.test(msg) || code === 'NETWORK') {
                this._fail('网络不稳，靠近路由器或切 4G 再扫');
            } else {
                this._fail('识别失败：' + (msg || '服务异常，请重扫'));
            }
            return;
        }
        if (token !== this._recogToken) return;
        this._stopClock();
        const ms = Date.now() - t0;
        // 拍照与拍完后的识别分开计时，便于判断整次扫描慢在哪。
        if (timing) {
            const f = function (v) { return ((v || 0) / 1000).toFixed(2); };
            const used = (timing.locate || 0) + (timing.sheet || 0) + (timing.model || 0) +
                (timing.ocr || 0) + (timing.local || 0) + (timing.align || 0);
            const rest = Math.max(0, ms - used);
            this._diagHold = Date.now() + 2500;
            this._diagAt = Date.now();
            this.setData({
                diag: (captureMs === undefined ? '' : '拍照 ' + f(captureMs) + 's · ')
                    + '识别 ' + f(ms) + 's = 准备/其他' + f(rest)
                    + ' + 定位' + f(timing.locate) + ' + 拼版' + f(timing.sheet)
                    + ' + 读字' + f(timing.model) + (timing.ocr ? ' + 整图' + f(timing.ocr) : '')
                    + (timing.align ? ' + 方向校正' + f(timing.align) : '')
                    + (timing.local ? ' + 本地读字' + f(timing.local) : ''),
            });
        }

        if (numbers.length === 0) {
            // 记下这一帧到底读到了什么：全空给空串，缺位保留带 ? 的原始串，
            // 供「多帧互补拼合」使用——这是扫码枪的真实行为，而不是每次从头再来。
            const raw0 = (items && items[0] && items[0].raw) ? String(items[0].raw) : '';
            this._tries.push({ no: raw0 });
            let hint = '字没看清，微调角度或擦一下标签';
            if (seen > numbers.length) hint = '这盘只读出 ' + numbers.length + ' 位，再试一次';
            if (note) hint = note;
            // 还有补拍额度：先自动重拍一帧，别急着让用户再扫一次
            if (this._retry()) return;
            // 额度用完了：若几帧读到的是互补的位（无冲突），拼成完整编号交给用户
            const merged = this._mergePartial();
            if (merged) { this._accept(merged, ms); return; }
            // 有过一个「读到了但没确认」的完整编号：说出来让用户自己核对，
            // 但绝不替他写进清单（这是把错编号挡在台账外的最后一道闸）。
            if (this._weakBest) hint = '读到 ' + this._weakBest + ' 但没确认，请正对标签再扫，或手动输入';
            this._fail(hint + (this._autoTry ? '（已自动重拍 ' + this._autoTry + ' 次）' : ''));
            return;
        }
        // 已经有一帧读到过编号、这次却读到另一个：两帧里至少有一次是错的。
        // 实测同一盘三次得到 101822 / 228101 / 228505，其中 228101 是 101822 的倒序。
        // 这种情况绝不能「随便取一个」写进台账——那等于把错编号当正确结果交付。
        const first = numbers[0];
        const it0 = items[0] || {};
        const prev = this._tries.filter(function (t) {
            return /^\d{6}$/.test(String(t.no || '')) && t.no !== first;
        }).map(function (t) { return t.no; });
        if (prev.length) {
            this._fail('两次读到不同编号：' + prev[0] + ' / ' + first + '，请正对标签再扫');
            return;
        }
        this._tries.push({ no: first });
        this._weakBest = first;
        // 颜色校验没通过（颜色序列对不上 → 可能是反读，或切到了相邻盘的块）：
        // 再补一帧确认，而不是直接把一个没把握的编号写进清单。
        if (it0.colorCheck === 'weak' && this._retry()) return;
        // 字形对账：本地模板很确定、模型却读到别的位 —— 两处独立证据打架，不能猜。
        // 1 位不一致：收下但标明（现场那一秒能看出来）；≥2 位不一致：整条拿不准，补一帧或让用户手动输入。
        // 这一步正是拦住「看起来像 0 其实是 8」这类错号进台账的地方。
        const dis = it0.glyphDissent || [];
        if (dis.length >= 2) {
            if (this._retry()) return;
            this._fail('字形校验不一致（第 ' + dis.map(function (i) { return i + 1; }).join('/')
                + ' 位），读到 ' + first + '，请正对标签再扫或手动输入');
            return;
        }
        // 一次只扫一盘：读到多条说明画面里混进了别的盘，取最长/第一条并明确告知
        if (numbers.length > 1) {
            wx.showToast({ title: '画面里有 ' + numbers.length + ' 条，取第一条', icon: 'none' });
        }
        let extra = '';
        if (it0.flipped) extra = ' · 已按颜色倒回';
        else if (it0.source === 'glyph') extra = ' · 本地字形直读';
        else if (dis.length === 1) extra = ' · 第 ' + (dis[0] + 1) + ' 位待核';
        this._accept(first, ms, extra);
    },

    _fail(hint) {
        this._autoTry = 0;
        this._tries = [];
        this._scanEnd = 0;
        this._weakBest = '';
        this.setData({ busy: false, hint: hint, ok: false });
        this._hint = hint;
        this._hintHold = Date.now() + 3000;
        if (typeof wx.vibrateShort === 'function') wx.vibrateShort({ type: 'light' });
        // 失败冷却 600ms 只是为了避免立刻又拍同一帧；
        // 旧版本这里还会扣掉「兜底额度」，导致连续两次没读出来之后再也不自动拍。
        this._cool(600);
    },

    _cool(ms) {
        const that = this;
        this._stable = 0;
        this.setData({ cooling: true });
        if (this._timer) clearTimeout(this._timer);
        this._timer = setTimeout(function () {
            that._timer = null;
            // 兜底额度每分钟恢复一次，避免用户举着一盘反复失败时被我们刷爆接口
            that.setData({ cooling: false });
            that._setHint('把下一盘标签对准框内', false);
        }, ms);
    },

    _accept(no, ms, extra) {
        if (!/^\d{6}$/.test(no)) { this._fail('读到的不是 6 位编号：' + no); return; }
        this._autoTry = 0;
        this._tries = [];
        this._scanEnd = 0;
        this._weakBest = '';
        const d = draft.loadDraft();
        const list = d.numbers || [];
        const dup = list.indexOf(no) >= 0;
        if (!dup) { list.push(no); draft.saveDraft(list, d.manualInput || ''); }
        const recent = [{ no: no, dup: dup, key: no + '_' + Date.now() }]
            .concat(this.data.recent).slice(0, 8);
        // 把耗时显式告诉用户：一眼能判断「是不是变快了」，出问题时也能量化告诉我
        const spent = (ms ? (' · ' + (ms / 1000).toFixed(1) + 's') : '') + (extra || '');
        const hint = dup ? ('这条已经扫过：' + no + spent) : (no + ' 已加入' + spent);
        this._fallbackUsed = 0;
        this._hintHold = 0;
        this.setData({
            numbers: list, count: list.length, recent: recent,
            busy: false, ok: false, hint: hint,
        });
        this._hint = hint;
        if (typeof wx.vibrateShort === 'function') wx.vibrateShort({ type: 'medium' });
        this._cool(COOLDOWN);
    },

    // ---------- 交互 ----------
    toggleFlash() {
        this.setData({ flash: this.data.flash === 'off' ? 'torch' : 'off' });
    },

    toggleDiag() {
        this.setData({ showDiag: !this.data.showDiag });
    },

    onManual() {
        const that = this;
        wx.showModal({
            title: '手动输入编号',
            editable: true,
            placeholderText: '6 位数字，多个用空格隔开',
            success: function (res) {
                if (!res.confirm) return;
                const found = String(res.content || '').match(/\d{6}/g) || [];
                if (!found.length) { wx.showToast({ title: '没找到 6 位编号', icon: 'none' }); return; }
                const d = draft.loadDraft();
                const list = d.numbers || [];
                let added = 0;
                found.forEach(function (no) {
                    if (list.indexOf(no) < 0) { list.push(no); added++; }
                });
                draft.saveDraft(list, d.manualInput || '');
                that.setData({ count: list.length });
                wx.showToast({ title: '新增 ' + added + ' 个', icon: 'success' });
            },
        });
    },

    onRemoveChip(e) {
        const no = e.currentTarget.dataset.no;
        const key = e.currentTarget.dataset.key;
        const dup = e.currentTarget.dataset.dup;
        if (!no) return;
        const that = this;
        if (dup) {
            this.setData({ recent: this.data.recent.filter(function (x) { return x.key !== key; }) });
            return;
        }
        wx.showModal({
            title: '删掉这条？',
            content: no,
            confirmText: '删掉',
            success: function (res) {
                if (!res.confirm) return;
                const d = draft.loadDraft();
                const list = (d.numbers || []).filter(function (x) { return x !== no; });
                draft.saveDraft(list, d.manualInput || '');
                that.setData({
                    count: list.length,
                    recent: that.data.recent.filter(function (x) { return x.key !== key; }),
                });
                wx.showToast({ title: '已删除', icon: 'success' });
            },
        });
    },

    onDone() {
        const n = this.data.count;
        wx.showModal({
            title: '结束扫描',
            content: n ? ('已扫 ' + n + ' 盘，返回清单页查看并可导出。') : '清单还是空的。可以继续扫，或先手动输入几条。',
            confirmText: '返回清单',
            cancelText: '继续扫',
            success: function (res) { if (res.confirm) wx.navigateBack(); },
        });
    },
});
