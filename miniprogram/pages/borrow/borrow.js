const { unique, recognizeAuto, extractNumbers } = require('../../utils/recognizer');
const { listAllTapes, indexByTapeNo, updateMany, dateString, timeString, toIsoLocal } = require('../../utils/store');
const { chooseExcelFile, readFileBuffer, parseNumbers } = require('../../utils/excel');

const DAY = 86400000;

Page({
    data: {
        pending: [],
        manualInput: '',
        recognizing: false,
        submitting: false,
        borrower: '',
        borrowDate: '',
        borrowTime: '',
        dueDate: '',
        dueTime: '',
        quickDays: [7, 14, 30],
        quickIndex: 0,
        purpose: '',
        handler: '',
        remark: '',
        // 文件导入
        parsingFile: false,
        fileName: '',
        fileColumns: [],
        selectedCol: 0,
    },

    onLoad() {
        this.initTimes();
    },

    initTimes() {
        const now = new Date();
        const due = new Date(now.getTime() + 7 * DAY);
        this.setData({
            borrowDate: dateString(now),
            borrowTime: timeString(now),
            dueDate: dateString(due),
            dueTime: timeString(now),
        });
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
            this.setData({ pending: unique(this.data.pending.concat(found)) });
            wx.showToast({ title: '识别到 ' + found.length + ' 个编号', icon: 'success' });
        });
        this.setData({ recognizing: false });
    },

    onManualInput(e) {
        this.setData({ manualInput: e.detail.value });
    },
    addManual() {
        const found = extractNumbers(this.data.manualInput);
        if (found.length === 0) {
            wx.showToast({ title: '未找到 6 位编号', icon: 'none' });
            return;
        }
        this.setData({ pending: unique(this.data.pending.concat(found)), manualInput: '' });
        wx.showToast({ title: '添加 ' + found.length + ' 个编号', icon: 'success' });
    },
    removePending(e) {
        const pending = this.data.pending.slice();
        pending.splice(e.currentTarget.dataset.index, 1);
        this.setData({ pending });
    },

    // 从微信聊天选择 Excel/CSV 文件，自动识别含 6 位编号的列
    async onChooseFile() {
        if (this.data.parsingFile) return;
        this.setData({ parsingFile: true, fileName: '', fileColumns: [], selectedCol: 0 });
        wx.showLoading({ title: '解析文件…', mask: true });
        try {
            const file = await chooseExcelFile();
            const buffer = await readFileBuffer(file.path);
            const parsed = parseNumbers(buffer);
            wx.hideLoading();
            this.setData({ parsingFile: false });
            if (!parsed.columns || parsed.columns.length === 0) {
                wx.showModal({
                    title: '未找到编号',
                    content: '文件中未识别到 6 位磁带编号。请确认文件中某一列存放了磁带编号（6 位数字）。',
                    showCancel: false,
                });
                return;
            }
            let best = 0;
            for (let i = 1; i < parsed.columns.length; i++) {
                if (parsed.columns[i].numbers.length > parsed.columns[best].numbers.length) best = i;
            }
            this.setData({
                fileName: file.name || '已选文件',
                fileColumns: parsed.columns,
                selectedCol: best,
            });
            wx.showToast({ title: '找到 ' + parsed.columns[best].numbers.length + ' 个编号', icon: 'success' });
        } catch (error) {
            wx.hideLoading();
            this.setData({ parsingFile: false });
            const msg = error && error.errMsg ? error.errMsg : '文件解析失败';
            if (String(msg).indexOf('cancel') === -1) {
                wx.showToast({ title: msg, icon: 'none' });
            }
        }
    },

    onSelectCol(e) {
        this.setData({ selectedCol: Number(e.currentTarget.dataset.index) });
    },

    // 把选中列的编号导入待借清单（自动去重）
    onImportFile() {
        const col = this.data.fileColumns[this.data.selectedCol];
        if (!col) return;
        const before = this.data.pending.length;
        const merged = unique(this.data.pending.concat(col.numbers));
        const added = merged.length - before;
        const dup = col.numbers.length - added;
        this.setData({ pending: merged });
        let title = '导入 ' + added + ' 个编号';
        if (dup > 0) title += '，跳过重复 ' + dup;
        wx.showToast({ title, icon: 'success' });
    },

    onBorrowerInput(e) { this.setData({ borrower: e.detail.value }); },
    onPurposeInput(e) { this.setData({ purpose: e.detail.value }); },
    onHandlerInput(e) { this.setData({ handler: e.detail.value }); },
    onRemarkInput(e) { this.setData({ remark: e.detail.value }); },
    onBorrowDateChange(e) { this.setData({ borrowDate: e.detail.value }); },
    onBorrowTimeChange(e) { this.setData({ borrowTime: e.detail.value }); },
    onDueDateChange(e) { this.setData({ dueDate: e.detail.value, quickIndex: -1 }); },
    onDueTimeChange(e) { this.setData({ dueTime: e.detail.value }); },

    onQuickDays(e) {
        const days = Number(e.currentTarget.dataset.days);
        const base = this.data.borrowDate ? new Date(this.data.borrowDate + 'T00:00:00') : new Date();
        const due = new Date(base.getTime() + days * DAY);
        const y = due.getFullYear();
        const m = due.getMonth() + 1;
        const d = due.getDate();
        this.setData({
            dueDate: y + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d),
            quickIndex: Number(e.currentTarget.dataset.index),
        });
    },

    async onSubmit() {
        if (this.data.submitting) return;
        const d = this.data;
        if (!d.pending.length) {
            wx.showToast({ title: '请先添加磁带编号', icon: 'none' });
            return;
        }
        if (!d.borrower.trim()) {
            wx.showToast({ title: '请填写借阅人', icon: 'none' });
            return;
        }
        if (!d.borrowDate || !d.dueDate) {
            wx.showToast({ title: '请选择借阅与应归还日期', icon: 'none' });
            return;
        }
        const borrowIso = toIsoLocal(d.borrowDate, d.borrowTime);
        const dueIso = toIsoLocal(d.dueDate, d.dueTime);
        if (new Date(dueIso).getTime() <= new Date(borrowIso).getTime()) {
            wx.showToast({ title: '应归还时间须晚于借阅时间', icon: 'none' });
            return;
        }

        this.setData({ submitting: true });
        wx.showLoading({ title: '正在登记借出…', mask: true });
        let ok = 0;
        const skipped = [];
        try {
            // 一次拉全表 + 本地匹配，避免逐条查询造成的网络等待
            const all = await listAllTapes();
            if (all.error) throw new Error(all.error.message || '读取台账失败');
            const index = indexByTapeNo(all.data);
            const ids = [];
            for (let i = 0; i < d.pending.length; i++) {
                const no = d.pending[i];
                if (index.duplicates.indexOf(no) !== -1) {
                    skipped.push(no + '（编号重复）');
                    continue;
                }
                const rec = index.map[no];
                if (!rec) {
                    skipped.push(no + '（未登记）');
                    continue;
                }
                if (rec.status === '借阅中') {
                    skipped.push(no + '（已借出）');
                    continue;
                }
                ids.push(rec.id);
            }
            if (ids.length > 0) {
                const res = await updateMany(ids, {
                    status: '借阅中',
                    borrowTime: borrowIso,
                    dueTime: dueIso,
                    borrower: d.borrower.trim(),
                    borrowPurpose: d.purpose.trim(),
                    borrowHandler: d.handler.trim(),
                    returnTime: null,
                    returnHandler: null,
                    returnRemark: null,
                });
                ok = res.updated;
                for (let i = 0; i < res.failedIds.length; i++) {
                    const failedId = res.failedIds[i];
                    const hit = all.data.find(function (r) { return String(r.id) === String(failedId); });
                    skipped.push((hit ? hit.tapeNo : failedId) + '（写入失败）');
                }
                if (res.error && ok === 0 && res.failedIds.length === 0) {
                    throw new Error(res.error.message || '写入失败');
                }
            }
        } catch (error) {
            wx.hideLoading();
            this.setData({ submitting: false });
            wx.showToast({ title: '登记失败：' + (error.message || '请重试'), icon: 'none' });
            return;
        }
        wx.hideLoading();
        this.setData({ submitting: false });
        const content = '成功借出 ' + ok + ' 盘' + (skipped.length ? '\n跳过：' + skipped.join('、') : '');
        wx.showModal({
            title: '借出登记完成',
            content,
            showCancel: false,
            success: () => {
                if (ok > 0) this.setData({ pending: [], remark: '' });
            },
        });
    },
});
