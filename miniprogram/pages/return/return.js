const { unique, recognizeAuto, extractNumbers } = require('../../utils/recognizer');
const {
    listAllTapes, indexByTapeNo, updateMany, formatTime, dateString, timeString, toIsoLocal,
    isOverdue, overdueDays, formatLocation,
} = require('../../utils/store');

function locationText(item) {
    return formatLocation(item);
}

Page({
    data: {
        pending: [],
        manualInput: '',
        recognizing: false,
        submitting: false,
        details: [],
        returnDate: '',
        returnTime: '',
        handler: '',
        remark: '',
    },

    onLoad(options) {
        const now = new Date();
        this.setData({ returnDate: dateString(now), returnTime: timeString(now) });
        if (options && options.tapeNo) {
            this.updatePending([options.tapeNo]);
        }
    },

    updatePending(pending) {
        this.setData({ pending }, () => this.loadDetails());
    },

    async loadDetails() {
        const pending = this.data.pending;
        if (!pending.length) {
            this.setData({ details: [] });
            return;
        }
        // 一次拉全表 + 本地匹配，替代逐条查询
        const all = await listAllTapes();
        if (all.error) {
            wx.showToast({ title: '读取台账失败：' + (all.error.message || '请重试'), icon: 'none' });
            return;
        }
        const index = indexByTapeNo(all.data);
        const details = [];
        for (let i = 0; i < pending.length; i++) {
            const no = pending[i];
            if (index.duplicates.indexOf(no) !== -1) {
                details.push({ tapeNo: no, status: '编号重复' });
                continue;
            }
            const item = index.map[no];
            if (!item) {
                details.push({ tapeNo: no, status: '未登记' });
                continue;
            }
            details.push({
                tapeNo: no,
                status: item.status,
                borrowed: item.status === '借阅中' && !item.returnTime,
                borrower: item.borrower || '',
                borrowHandler: item.borrowHandler || '',
                borrowTimeText: formatTime(item.borrowTime),
                dueTimeText: formatTime(item.dueTime),
                overdue: isOverdue(item),
                overdueDays: overdueDays(item),
                location: locationText(item),
            });
        }
        this.setData({ details });
    },

    async onCamera() { await this.doRecognize(['camera']); },
    async onAlbum() { await this.doRecognize(['album']); },

    async doRecognize(sourceType) {
        if (this.data.recognizing) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        this.setData({ recognizing: true });
        await recognizeAuto(sourceType, (found) => {
            this.updatePending(unique(this.data.pending.concat(found)));
            wx.showToast({ title: '识别到 ' + found.length + ' 个编号', icon: 'success' });
        });
        this.setData({ recognizing: false });
    },

    onManualInput(e) { this.setData({ manualInput: e.detail.value }); },
    addManual() {
        const found = extractNumbers(this.data.manualInput);
        if (found.length === 0) {
            wx.showToast({ title: '未找到 6 位编号', icon: 'none' });
            return;
        }
        this.updatePending(unique(this.data.pending.concat(found)));
        this.setData({ manualInput: '' });
        wx.showToast({ title: '添加 ' + found.length + ' 个编号', icon: 'success' });
    },
    removePending(e) {
        const pending = this.data.pending.slice();
        pending.splice(e.currentTarget.dataset.index, 1);
        this.updatePending(pending);
    },
    onReturnDateChange(e) { this.setData({ returnDate: e.detail.value }); },
    onReturnTimeChange(e) { this.setData({ returnTime: e.detail.value }); },
    onHandlerInput(e) { this.setData({ handler: e.detail.value }); },
    onRemarkInput(e) { this.setData({ remark: e.detail.value }); },

    async onSubmit() {
        if (this.data.submitting) return;
        const d = this.data;
        if (!d.pending.length) {
            wx.showToast({ title: '请先添加磁带编号', icon: 'none' });
            return;
        }
        const returnIso = toIsoLocal(d.returnDate, d.returnTime);
        if (!returnIso || isNaN(new Date(returnIso).getTime())) {
            wx.showToast({ title: '请选择实际归还时间', icon: 'none' });
            return;
        }

        this.setData({ submitting: true });
        wx.showLoading({ title: '正在登记归还…', mask: true });
        let ok = 0;
        const skipped = [];
        try {
            // 与详情展示共用批量思路：提交时再拉一次全表，确保状态是最新的
            const all = await listAllTapes();
            if (all.error) throw new Error(all.error.message || '读取台账失败');
            const index = indexByTapeNo(all.data);
            const ids = [];
            for (let i = 0; i < d.pending.length; i++) {
                const no = d.pending[i];
                const rec = index.map[no];
                if (!rec || index.duplicates.indexOf(no) !== -1) {
                    skipped.push(no + '（未登记或编号重复）');
                    continue;
                }
                if (rec.status !== '借阅中' || rec.returnTime) {
                    skipped.push(no + '（非借阅中）');
                    continue;
                }
                ids.push(rec.id);
            }
            if (ids.length > 0) {
                const res = await updateMany(ids, {
                    status: '在柜',
                    returnTime: returnIso,
                    returnHandler: d.handler.trim(),
                    returnRemark: d.remark.trim(),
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
            wx.showToast({ title: '归还失败：' + (error.message || '请重试'), icon: 'none' });
            return;
        }
        wx.hideLoading();
        this.setData({ submitting: false });
        wx.showModal({
            title: '归还登记完成',
            content: '成功归还 ' + ok + ' 盘' + (skipped.length ? '\n跳过：' + skipped.join('、') : ''),
            showCancel: false,
            success: () => {
                if (ok > 0) {
                    this.setData({ pending: [], details: [], remark: '' });
                } else {
                    this.loadDetails();
                }
            },
        });
    },
});
