const {
    unique,
    recognizeAuto,
    expandRange,
    expandRangesInText,
    chooseImage,
    chooseImages,
    recognizeBatch,
    checkSequence,
    normalizeError,
    rotateImage,
    recognizeRowStrips,
} = require('../../utils/recognizer');
const colorRec = require('../../utils/color-recognizer');
const colorVerify = require('../../utils/color-verify');
const photoRec = require('../../utils/photo-recognizer');
const { createMany, listAllTapes, indexByTapeNo, updateMany } = require('../../utils/store');

// 柜位：1-10 号柜、16-22 号柜（与 Excel 台账一致）
const CABINETS = [];
for (let i = 1; i <= 10; i++) CABINETS.push(i + '号柜');
for (let i = 16; i <= 22; i++) CABINETS.push(i + '号柜');
// 一次最多补齐的连续编号数量，避免误输入超大区间
const RANGE_LIMIT = 1000;

Page({
    data: {
        pending: [],
        manualInput: '',
        rangeStart: '',
        rangeEnd: '',
        recognizing: false,
        submitting: false,
        // 单盒连拍：一盒一张拍，批量识别后统一加入待登记
        batch: [],
        batchBusy: false,
        batchCount: 0,
        // 整排切格核对
        rowPhoto: '',
        rowSlots: [],
        rowStart: '',
        rowBusy: false,
        cabinets: CABINETS,
        cabinetIndex: -1,
        cabinet: '',
        // 架位=柜内第几层架子；上下层=每层架子上磁带的叠放层
        shelfLayers: ['最下层', '中间层', '最上层'],
        shelfIndex: -1,
        shelfLayer: '',
        depthLayers: ['里层', '中层', '外层'],
        depthIndex: -1,
        depthLayer: '',
        heightLayers: ['上层', '中层', '下层'],
        heightIndex: -1,
        heightLayer: '',
        sideOrders: ['左', '中', '右'],
        sideIndex: -1,
        sideOrder: '',
        statuses: ['在柜', '借阅中', '遗失', '报废'],
        statusIndex: 0,
        status: '在柜',
        remark: '',
    },

    async onCamera() {
        await this.doRecognize(['camera']);
    },
    async onAlbum() {
        await this.doRecognize(['album']);
    },

    async doRecognize(sourceType) {
        if (this.data.recognizing) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        this.setData({ recognizing: true });
        await recognizeAuto(sourceType, (found) => {
            const merged = unique(this.data.pending.concat(found));
            const added = merged.length - this.data.pending.length;
            this.setData({ pending: merged });
            wx.showToast({ title: '识别到 ' + found.length + ' 个，新增 ' + added + ' 个', icon: 'success' });
        });
        this.setData({ recognizing: false });
    },

    // ---------- 单盒连拍：一盒一张，自动累加 ----------
    // 连续拍照：拍一张识别一张，镜头留在大图界面继续拍，取消即结束
    async onBatchCamera() {
        if (this.data.batchBusy || this.data.recognizing) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        this.setData({ batchBusy: true });
        let shot = 0;
        try {
            while (true) {
                let path = null;
                try {
                    path = await chooseImage(['camera']);
                } catch (error) {
                    const normalized = normalizeError(error, 'camera');
                    if (normalized.code !== 'CANCEL') wx.showToast({ title: normalized.message, icon: 'none' });
                    break;
                }
                let item = null;
                try {
                    const list = await recognizeBatch([path]);
                    item = list[0];
                } catch (error) {
                    const normalized = normalizeError(error, 'recognize');
                    if (normalized.code === 'CANCEL' || normalized.code === 'PERMISSION') break;
                    item = { path: path, no: '', note: normalized.message, warn: true };
                }
                await this.applyColorVerify(item);
                shot += 1;
                item.key = 'b' + Date.now() + '_' + shot;
                const batch = checkSequence(this.data.batch.concat([item]));
                this.setData({ batch: batch, batchCount: batch.length });
                wx.showToast({
                    title: '第 ' + shot + ' 盘：' + (item.no || '未识别') + (item.warn ? ' 请核对' : ''),
                    icon: 'none',
                    duration: 1200,
                });
                await new Promise(function (resolve) { setTimeout(resolve, 500); });
            }
        } finally {
            this.setData({ batchBusy: false });
            const count = this.data.batch.length;
            if (count > 0) {
                const warn = this.data.batch.filter(function (i) { return i.warn; }).length;
                wx.showModal({
                    title: '连拍结束',
                    content: '本次共拍到 ' + count + ' 盘' + (warn ? '，其中 ' + warn + ' 盘需要核对' : '') + '。\n点“全部加入待登记”即可一起提交。',
                    showCancel: false,
                    confirmText: '知道了',
                });
            }
        }
    },

    // 相册多选：一次最多 9 张，按选择顺序逐张识别
    async onBatchAlbum() {
        if (this.data.batchBusy || this.data.recognizing) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        let paths = [];
        try {
            paths = await chooseImages(9, ['album']);
        } catch (error) {
            const normalized = normalizeError(error, 'album');
            if (normalized.code !== 'CANCEL') wx.showToast({ title: normalized.message, icon: 'none' });
            return;
        }
        if (!paths.length) return;
        this.setData({ batchBusy: true });
        wx.showLoading({ title: '识别 1/' + paths.length, mask: true });
        try {
            const items = await recognizeBatch(paths, function (current, total) {
                wx.showLoading({ title: '识别 ' + current + '/' + total, mask: true });
            });
            // 逐张做颜色校验（顺带学习调色板）
            for (let i = 0; i < items.length; i++) {
                wx.showLoading({ title: '颜色校验 ' + (i + 1) + '/' + items.length, mask: true });
                await this.applyColorVerify(items[i]);
            }
            wx.hideLoading();
            const stamp = Date.now();
            items.forEach(function (item, i) { item.key = 'a' + stamp + '_' + i; });
            const batch = checkSequence(this.data.batch.concat(items));
            this.setData({ batch: batch, batchCount: batch.length, batchBusy: false });
            const warn = items.filter(function (i) { return i.warn; }).length;
            wx.showToast({
                title: '识别 ' + items.length + ' 张' + (warn ? '，' + warn + ' 张需核对' : ''),
                icon: 'none',
            });
        } catch (error) {
            wx.hideLoading();
            this.setData({ batchBusy: false });
            const normalized = normalizeError(error, 'batch');
            if (normalized.code !== 'CANCEL') wx.showToast({ title: normalized.message, icon: 'none' });
        }
    },

    // ---------- 颜色校验（与视觉模型交叉） ----------
    // 同一张照片里再读一遍 6 个色块，与模型读数逐位比对：
    // 一致 → 高置信；颜色明确但与读数不同 → 按颜色纠正；颜色本身模糊（如 2/7 都偏绿）→ 标黄。
    async applyColorVerify(item) {
        if (!item || !item.path || item.localGlyph) return item;
        let sample = null;
        try {
            sample = await colorRec.sampleImageBlocks(item.path, { targetWidth: 900 });
            if (!sample.boxes.length) {
                const rotated = await rotateImage(item.path, 90, 900);
                sample = await colorRec.sampleImageBlocks(rotated, { targetWidth: 900 });
            }
        } catch (e) {
            return item;
        }
        if (!sample || !sample.boxes.length) return item;

        // 一盒一张时应只有一盒；若拍到多盒，取最靠画面中间的那盒
        const mid = sample.width / 2;
        let best = sample.boxes[0];
        let bestDist = Infinity;
        for (let i = 0; i < sample.boxes.length; i++) {
            const c = (sample.boxes[i].x0 + sample.boxes[i].x1) / 2;
            const d = Math.abs(c - mid);
            if (d < bestDist) { bestDist = d; best = sample.boxes[i]; }
        }
        const blocks = best.blocks;

        if (!item.no) {
            // 模型没读出来时，若调色板已学全 10 个数字，可由颜色直接补出
            const decoded = colorVerify.decodeByColor(blocks);
            if (decoded.confident) {
                item.no = decoded.number;
                item.verifyNote = '模型未读出，已由颜色补出';
                item.warn = false;
                colorVerify.learnFromNumber(decoded.number, blocks);
            }
            return item;
        }

        const res = colorVerify.verifyNumber(item.no, blocks, { learn: true });
        item.no = res.number;
        item.verifyNote = colorVerify.describeVerify(res);
        if (res.conflicts > 0 || res.corrections.length > 0) item.warn = true;
        return item;
    },

    // ---------- 方式 C：整排切格核对 ----------
    async onRowCamera() {
        await this.pickRow(['camera']);
    },
    async onRowAlbum() {
        await this.pickRow(['album']);
    },

    async pickRow(sourceType) {
        if (this.data.rowBusy) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        let path = null;
        try {
            path = await chooseImage(sourceType);
        } catch (error) {
            const normalized = normalizeError(error, 'camera');
            if (normalized.code !== 'CANCEL') wx.showToast({ title: normalized.message, icon: 'none' });
            return;
        }
        await this.buildRow(path);
    },

    // 拍照后本地切格：每格一个位置，空位按格距推算自动补出
    async buildRow(path) {
        this.setData({ rowBusy: true });
        wx.showLoading({ title: '切格中…', mask: true });
        let sample = null;
        let samplePath = path;
        let coordWidth = 1200;
        try {
            sample = await colorRec.sampleRowSlots(path, { targetWidth: coordWidth });
            if (!sample.slots.length) {
                const rotated = await rotateImage(path, 90, 1200);
                samplePath = rotated;
                sample = await colorRec.sampleRowSlots(rotated, { targetWidth: coordWidth });
            }
        } catch (e) {
            sample = null;
        }
        wx.hideLoading();
        if (!sample || !sample.slots.length) {
            this.setData({ rowBusy: false });
            wx.showToast({ title: '没找到磁带，请整排正对平拍', icon: 'none' });
            return;
        }
        this.rowRaw = sample.slots;
        this.rowSamplePath = samplePath;
        this.rowCoordWidth = coordWidth;
        const slots = sample.slots.map(function (s, i) {
            return { key: 'r' + i, empty: !!s.empty, no: '', note: s.empty ? '空位' : '', warn: false };
        });
        this.setData({ rowPhoto: path, rowSlots: slots });

        // 关键改进：不把整张整排图直接丢给模型（它读不出 20px/位的字）。
        // 先本地定位每一盘标签 + 读色块；判不出时才把标签切成横条放大后送模型。
        const count = slots.filter(function (s) { return !s.empty; }).length;
        wx.showLoading({ title: '识别 ' + count + ' 盘…', mask: true });
        let recognized = null;
        // 首选读字形通道：把每条标签按 6 槽裁出来、等比放大、拼版，让模型直接读方块上印的数字。
        // 颜色解码降为兜底——色块颜色不编码数字（同色块上印过不同数字），按颜色推数字读错是常态。
        // 坐标系基准取「采样时那张图的真实像素宽度」，不能写死 1200：
        // 竖屏照片宽度常常小于 1200（loadPixels 不会放大），写死会让拼版裁切整体偏移。
        const realCoordW = (sample && sample.width) || coordWidth;
        try {
            recognized = await recognizeRowStrips(samplePath, sample.slots, {
                coordWidth: realCoordW,
                // 注意：sample.pitch 是「磁带的间距」，不是「一个色块的槽宽」，
                // 传进去会被当成槽宽用，裁切长度差一倍以上，读出来全是错的。这里不传。
                onProgress: function (i, n) {
                    if (n > 1) wx.showLoading({ title: '识别 ' + (i + 1) + '/' + n, mask: true });
                },
            });
        } catch (e) {
            recognized = null;
        }
        // 不再退回「颜色→数字」：色块颜色不编码数字，按颜色推出来的号看着像真的、实际全错
        // （实测把 104376 读成 501001）。读不出就明说读不出，让人手填或重拍。
        wx.hideLoading();
        this.setData({ rowBusy: false });

        if (recognized && recognized.items.length) {
            const list = this.data.rowSlots.map(function (s, i) {
                const hit = recognized.items.find(function (x) { return x.index === i; });
                if (!hit || s.empty) return s;
                return Object.assign({}, s, {
                    no: hit.no,
                    note: hit.no ? '模型识别' : '未识别，请手填',
                    warn: !hit.no,
                });
            });
            this.setData({ rowSlots: list });
            this.verifyRow();
            const missed = recognized.missed || 0;
            wx.showToast({
                title: missed ? ('识别 ' + (count - missed) + '/' + count + '，其余手填') : ('已识别 ' + count + ' 盘'),
                icon: 'none',
            });
            // 已填起始号时，用起始号递增结果反向校验识别结果
            if (/^\d{6}$/.test((this.data.rowStart || '').trim())) this.checkRowAgainstStart();
            return;
        }

        // 识别不可用时，退回"填起始号自动递增"的老路子
        wx.showToast({ title: '切出 ' + slots.length + ' 格' + (this.data.rowStart ? '，已按起始号填充' : ''), icon: 'none' });
        if (/^\d{6}$/.test((this.data.rowStart || '').trim())) this.fillRowByStart();
    },

    // 用起始号递推结果校验模型识别：逐格比对，不一致的标黄（不覆盖识别值）
    checkRowAgainstStart() {
        const start = (this.data.rowStart || '').trim();
        if (!/^\d{6}$/.test(start)) return;
        const base = parseInt(start, 10);
        const slots = this.data.rowSlots.map(function (s, i) {
            if (s.empty || !/^\d{6}$/.test(s.no || '')) return s;
            const expect = ('000000' + (base + i)).slice(-6);
            if (s.no === expect) {
                const extra = s.note && s.note !== '模型识别' ? s.note + '｜' : '';
                return Object.assign({}, s, { note: extra + '与递推一致', warn: false });
            }
            return Object.assign({}, s, {
                note: '应为 ' + expect + '（与起始号不符）',
                warn: true,
            });
        });
        this.setData({ rowSlots: slots });
    },

    onRowStartInput(event) {
        this.setData({ rowStart: event.detail.value });
    },

    // 按起始编号逐格递增填充；空位保留位置但不登记编号
    fillRowByStart() {
        const start = (this.data.rowStart || '').trim();
        if (!/^\d{6}$/.test(start)) {
            wx.showToast({ title: '请填写 6 位起始编号', icon: 'none' });
            return;
        }
        const base = parseInt(start, 10);
        const slots = this.data.rowSlots.map(function (s, i) {
            return Object.assign({}, s, {
                no: s.empty ? '' : ('000000' + (base + i)).slice(-6),
                note: s.empty ? '空位' : '',
                warn: false,
            });
        });
        this.setData({ rowSlots: slots });
        this.verifyRow();
        this.checkRowEmpty();
    },

    editRowNo(event) {
        const index = event.currentTarget.dataset.index;
        const item = this.data.rowSlots[index];
        if (!item) return;
        wx.showModal({
            title: '第 ' + (index + 1) + ' 格编号',
            editable: true,
            placeholderText: '输入 6 位编号',
            content: item.no || '',
            success: (res) => {
                if (!res.confirm) return;
                const value = String(res.content || '').trim();
                if (!/^\d{6}$/.test(value)) {
                    wx.showToast({ title: '请输入 6 位数字编号', icon: 'none' });
                    return;
                }
                const slots = this.data.rowSlots.slice();
                slots[index] = Object.assign({}, item, { empty: false, no: value, warn: false, note: '' });
                this.setData({ rowSlots: slots });
                this.verifyRow();
            },
        });
    },

    toggleRowEmpty(event) {
        const index = event.currentTarget.dataset.index;
        const slots = this.data.rowSlots.slice();
        const item = slots[index];
        if (!item) return;
        slots[index] = Object.assign({}, item, {
            empty: !item.empty,
            no: item.empty ? item.no : '',
            note: item.empty ? '' : '空位',
            warn: false,
        });
        this.setData({ rowSlots: slots });
        if (!slots[index].empty && !slots[index].no) this.verifyRow();
    },

    // 逐格与颜色比对：颜色明确但不符的自动改，模糊的标黄
    verifyRow() {
        const raw = this.rowRaw || [];
        const slots = this.data.rowSlots.map(function (s, i) {
            const blocks = raw[i] && raw[i].blocks;
            if (s.empty) return Object.assign({}, s, { note: '空位', warn: false });
            if (!/^\d{6}$/.test(s.no) || !blocks || !blocks.length) return Object.assign({}, s, { warn: false });
            const res = colorVerify.verifyNumber(s.no, blocks, { learn: true });
            const changed = res.number !== s.no;
            return Object.assign({}, s, {
                no: res.number,
                note: colorVerify.describeVerify(res) + (changed ? '｜已按颜色改正' : ''),
                warn: res.conflicts > 0 || res.corrections.length > 0,
            });
        });
        this.setData({ rowSlots: slots });
    },

    // 空位格子如果有色块，提示可能不是空位
    checkRowEmpty() {
        const raw = this.rowRaw || [];
        let bad = 0;
        const slots = this.data.rowSlots.map(function (s, i) {
            if (!s.empty) return s;
            const blocks = raw[i] && raw[i].blocks;
            if (blocks && blocks.length) {
                bad++;
                return Object.assign({}, s, { note: '这格有色块，可能不是空位', warn: true });
            }
            return Object.assign({}, s, { note: '空位', warn: false });
        });
        if (bad) this.setData({ rowSlots: slots });
        return bad;
    },

    clearRow() {
        wx.showModal({
            title: '确认清空',
            content: '将清空整排核对结果，确定继续？',
            success: (res) => {
                if (res.confirm) {
                    this.rowRaw = [];
                    this.setData({ rowPhoto: '', rowSlots: [] });
                }
            },
        });
    },

    previewRowPhoto() {
        if (!this.data.rowPhoto) return;
        wx.previewImage({ urls: [this.data.rowPhoto] });
    },

    async rowToPending() {
        const items = this.data.rowSlots || [];
        if (!items.length) {
            wx.showToast({ title: '还没有整排结果', icon: 'none' });
            return;
        }
        const nos = items.map(function (i) { return i.no; }).filter(function (no) { return /^\d{6}$/.test(no); });
        if (!nos.length) {
            wx.showToast({ title: '请先填起始编号', icon: 'none' });
            return;
        }
        const warnCount = items.filter(function (i) { return i.warn; }).length;
        if (warnCount > 0) {
            const goOn = await new Promise(function (resolve) {
                wx.showModal({
                    title: '还有 ' + warnCount + ' 格待核对',
                    content: '标黄的格子颜色与编号不符，可能是起始号填错或该格是空位。\n仍要加入待登记吗？',
                    confirmText: '仍然加入',
                    cancelText: '先去核对',
                    success: function (res) { resolve(!!res.confirm); },
                    fail: function () { resolve(false); },
                });
            });
            if (!goOn) return;
        }
        const before = this.data.pending.length;
        const merged = unique(this.data.pending.concat(nos));
        const added = merged.length - before;
        this.rowRaw = [];
        this.setData({ pending: merged, rowPhoto: '', rowSlots: [] });
        wx.showToast({
            title: '加入 ' + added + ' 个' + (nos.length - added > 0 ? '，重复 ' + (nos.length - added) : ''),
            icon: 'none',
        });
    },

    // 点击某一盘可手工改正/补填编号
    editBatchNo(event) {
        const index = event.currentTarget.dataset.index;
        const item = this.data.batch[index];
        if (!item) return;
        wx.showModal({
            title: '第 ' + (index + 1) + ' 盘编号',
            editable: true,
            placeholderText: '输入 6 位编号',
            content: item.no || '',
            success: (res) => {
                if (!res.confirm) return;
                const value = String(res.content || '').trim();
                if (!/^\d{6}$/.test(value)) {
                    wx.showToast({ title: '请输入 6 位数字编号', icon: 'none' });
                    return;
                }
                const batch = this.data.batch.slice();
                batch[index] = Object.assign({}, item, { no: value, warn: false, error: '', confidence: 'manual', note: '手工填写' });
                this.setData({ batch: checkSequence(batch), batchCount: batch.length });
            },
        });
    },

    removeBatchItem(event) {
        const index = event.currentTarget.dataset.index;
        const batch = this.data.batch.slice();
        batch.splice(index, 1);
        this.setData({ batch: checkSequence(batch), batchCount: batch.length });
    },

    clearBatch() {
        wx.showModal({
            title: '确认清空',
            content: '将清空本次连拍结果，确定继续？',
            success: (res) => {
                if (res.confirm) this.setData({ batch: [], batchCount: 0 });
            },
        });
    },

    // 把连拍识别到的编号全部并入待登记列表（自动去重）
    // 有标黄的盘时先确认一次：颜色/顺序校验没过的编号，宁可拦住也不悄悄写入台账
    async batchToPending() {
        const items = this.data.batch;
        if (!items.length) {
            wx.showToast({ title: '还没有连拍结果', icon: 'none' });
            return;
        }
        const nos = items.map(function (i) { return i.no; }).filter(function (no) { return /^\d{6}$/.test(no); });
        const missing = items.length - nos.length;
        if (!nos.length) {
            wx.showToast({ title: '没有可用编号，请手工补填', icon: 'none' });
            return;
        }
        const warnCount = items.filter(function (i) { return i.warn; }).length;
        if (warnCount > 0) {
            const goOn = await new Promise(function (resolve) {
                wx.showModal({
                    title: '还有 ' + warnCount + ' 盘待核对',
                    content: '这些盘的颜色或顺序校验没通过，号码可能不准。建议先点开逐盘确认。\n仍要加入待登记吗？',
                    confirmText: '仍然加入',
                    cancelText: '先去核对',
                    success: function (res) { resolve(!!res.confirm); },
                    fail: function () { resolve(false); },
                });
            });
            if (!goOn) return;
        }
        const before = this.data.pending.length;
        const merged = unique(this.data.pending.concat(nos));
        const added = merged.length - before;
        this.setData({ pending: merged, batch: [], batchCount: 0 });
        wx.showToast({
            title: '加入 ' + added + ' 个' + (nos.length - added > 0 ? '，重复 ' + (nos.length - added) : '') + (missing > 0 ? '，漏 ' + missing : ''),
            icon: 'none',
        });
    },

    onManualInput(event) {
        this.setData({ manualInput: event.detail.value });
    },

    addManual() {
        // 原有逐个输入继续可用，同时支持在输入框里直接写 100100-100110 这样的连续区间
        const found = expandRangesInText(this.data.manualInput, RANGE_LIMIT);
        if (found.length === 0) {
            wx.showToast({ title: '未找到 6 位编号', icon: 'none' });
            return;
        }
        const before = this.data.pending.length;
        const merged = unique(this.data.pending.concat(found));
        const added = merged.length - before;
        this.setData({ pending: merged, manualInput: '' });
        wx.showToast({ title: '添加 ' + added + ' 个编号' + (added < found.length ? '，重复 ' + (found.length - added) : ''), icon: 'success' });
    },

    onRangeStartInput(event) {
        this.setData({ rangeStart: event.detail.value });
    },

    onRangeEndInput(event) {
        this.setData({ rangeEnd: event.detail.value });
    },

    // 输入开始/结束编码，自动补齐中间所有 6 位编号（含首尾）
    addRange() {
        const start = (this.data.rangeStart || '').trim();
        const end = (this.data.rangeEnd || '').trim();
        if (!/^\d{6}$/.test(start) || !/^\d{6}$/.test(end)) {
            wx.showToast({ title: '请填写 6 位开始和结束编码', icon: 'none' });
            return;
        }
        if (parseInt(start, 10) > parseInt(end, 10)) {
            wx.showToast({ title: '开始编码不能大于结束编码', icon: 'none' });
            return;
        }
        const seq = expandRange(start, end, RANGE_LIMIT);
        if (!seq) {
            wx.showModal({
                title: '区间过大',
                content: '一次最多补齐 ' + RANGE_LIMIT + ' 个连续编号，请分段添加。',
                showCancel: false,
            });
            return;
        }
        const before = this.data.pending.length;
        const merged = unique(this.data.pending.concat(seq));
        const added = merged.length - before;
        this.setData({ pending: merged, rangeStart: '', rangeEnd: '' });
        wx.showToast({ title: '补齐 ' + added + ' 个编号' + (added < seq.length ? '，重复 ' + (seq.length - added) : ''), icon: 'success' });
    },

    removePending(event) {
        const index = event.currentTarget.dataset.index;
        const pending = this.data.pending.slice();
        pending.splice(index, 1);
        this.setData({ pending: pending });
    },

    clearPending() {
        wx.showModal({
            title: '确认清空',
            content: '将清空待登记的所有编号，确定继续？',
            success: (res) => {
                if (res.confirm) this.setData({ pending: [] });
            },
        });
    },

    onCabinetChange(e) {
        const i = e.detail.value;
        this.setData({ cabinetIndex: i, cabinet: this.data.cabinets[i] });
    },
    onShelfChange(e) {
        const i = e.detail.value;
        this.setData({ shelfIndex: i, shelfLayer: this.data.shelfLayers[i] });
    },
    onDepthChange(e) {
        const i = e.detail.value;
        this.setData({ depthIndex: i, depthLayer: this.data.depthLayers[i] });
    },
    onHeightChange(e) {
        const i = e.detail.value;
        this.setData({ heightIndex: i, heightLayer: this.data.heightLayers[i] });
    },
    onSideChange(e) {
        const i = e.detail.value;
        this.setData({ sideIndex: i, sideOrder: this.data.sideOrders[i] });
    },
    onStatusChange(e) {
        const i = e.detail.value;
        this.setData({ statusIndex: i, status: this.data.statuses[i] });
    },
    onRemarkInput(e) {
        this.setData({ remark: e.detail.value });
    },

    async onSubmit() {
        if (this.data.submitting) return;
        const { cabinet, shelfLayer, depthLayer, heightLayer, sideOrder, status, remark, pending } = this.data;
        // 仅“在柜”需要位置；借阅中/遗失/报废不登记位置，并清空旧位置避免残留
        const inCabinet = status === '在柜';
        if (inCabinet && (!cabinet || !shelfLayer || !heightLayer)) {
            wx.showToast({ title: '请选择柜位、架位和上下层', icon: 'none' });
            return;
        }

        // 磁带编号唯一：一次拉取全表到本地索引，替代逐条网络查询（100 盘从约 40 秒降到 1 秒内）
        wx.showLoading({ title: '检查编号…', mask: true });
        const all = await listAllTapes();
        wx.hideLoading();
        if (all.error) {
            wx.showToast({ title: '读取台账失败：' + (all.error.message || '请重试'), icon: 'none' });
            return;
        }
        const index = indexByTapeNo(all.data);
        const duplicatedNos = pending.filter(function (no) { return index.duplicates.indexOf(no) !== -1; });
        if (duplicatedNos.length > 0) {
            wx.showModal({
                title: '编号异常',
                content: '以下编号在云端存在重复记录，请先清空台账后重新登记：' + duplicatedNos.join('、'),
                showCancel: false,
            });
            return;
        }

        const existingIds = [];
        const newRows = [];
        const ownerName = (getApp().globalData.userInfo || {}).name || '';
        const patch = {
            cabinet: inCabinet ? cabinet : '',
            shelfLayer: inCabinet ? shelfLayer : '',
            depthLayer: inCabinet ? depthLayer : '',
            heightLayer: inCabinet ? heightLayer : '',
            sideOrder: inCabinet ? sideOrder : '',
            status: status,
            remark: remark,
            ownerName: ownerName,
        };
        for (let i = 0; i < pending.length; i++) {
            const no = pending[i];
            const existing = index.map[no];
            if (existing) existingIds.push(existing.id);
            else newRows.push(Object.assign({ tapeNo: no }, patch));
        }
        const existingCount = existingIds.length;
        if (existingCount > 0) {
            const goOn = await new Promise(function (resolve) {
                wx.showModal({
                    title: '编号已存在',
                    content: '其中 ' + existingCount + ' 盘已在台账中，将按新填写的位置更新原记录（不会重复建行），是否继续？',
                    success: function (res) { resolve(res.confirm); },
                });
            });
            if (!goOn) return;
        }

        this.setData({ submitting: true });
        wx.showLoading({ title: '正在写入台账…', mask: true });
        let updatedCount = 0;
        let failedCount = 0;
        let writeError = null;
        if (existingCount > 0) {
            const updateRes = await updateMany(existingIds, patch);
            updatedCount = updateRes.updated;
            failedCount = updateRes.failedIds.length;
            writeError = updateRes.error;
        }
        let result = { error: writeError };
        if (newRows.length > 0) result = await createMany(newRows);
        wx.hideLoading();
        this.setData({ submitting: false });
        if (result.error) {
            wx.showToast({ title: '写入失败：' + (result.error.message || '请重试'), icon: 'none' });
            return;
        }
        wx.showToast({
            title: '新增 ' + newRows.length + ' 盘，更新 ' + updatedCount + ' 盘' + (failedCount ? '，失败 ' + failedCount + ' 盘' : ''),
            icon: 'success',
        });
        this.setData({
            pending: [],
            remark: '',
            cabinet: '',
            cabinetIndex: -1,
            shelfLayer: '',
            shelfIndex: -1,
            depthLayer: '',
            depthIndex: -1,
            heightLayer: '',
            heightIndex: -1,
            sideOrder: '',
            sideIndex: -1,
        });
    },
});
