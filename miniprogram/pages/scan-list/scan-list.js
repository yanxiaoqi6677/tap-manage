const { unique, chooseImage, recognizeImageDetailed, extractNumbers, normalizeError, confirmRecognized, hasColorMapping, recognizeFlowByColor } = require('../../utils/recognizer');
const { writeLocalFile, saveDocument } = require('../../utils/document');
const draft = require('../../utils/draft');
const sessionApi = require('../../utils/session');
const recLog = require('../../utils/recognize-log');

Page({
    data: {
        numbers: [],
        lastRecognized: [],
        lastDiff: null,          // 本次识别差异详情：识别数/新增数/重复原因
        manualInput: '',
        recognizing: false,
        exporting: false,
        accurateMode: false,     // 高精度补扫模式（识别漏项时手动开启）
        showDownload: false,
        ownerName: '',
        draftSavedAt: 0,
        // 共享协作
        shareSession: null,      // { id, code, title }
        shareMembers: [],
        showShareModal: false,
        shareCodeInput: '',
        shareTitleInput: '',
        shareBusy: false,
        syncing: false,
        lastSyncAt: 0,
    },

    _syncTimer: null,

    noop() {},

    onLoad() {
        // 恢复本地暂存草稿
        const d = draft.loadDraft();
        this.setData({
            numbers: d.numbers || [],
            manualInput: d.manualInput || '',
            draftSavedAt: d.savedAt || 0,
        });
        // 恢复上次共享会话
        const share = draft.loadShare();
        if (share) this.setData({ shareSession: share });
    },

    onShow() {
        this._saveDraft();
        // 若在共享会话中，进入即同步一次并开启轮询
        if (this.data.shareSession) {
            this.syncFromCloud();
            this._startPolling();
        }
    },

    onHide() {
        this._stopPolling();
        this._saveDraft();
    },

    onUnload() {
        this._stopPolling();
        this._saveDraft();
    },

    _saveDraft() {
        draft.saveDraft(this.data.numbers, this.data.manualInput);
        this.setData({ draftSavedAt: Date.now() });
    },

    // 新增编号统一入口：本地去重 + 保存草稿 + 同步到共享会话
    _mergeNumbers(found) {
        const before = this.data.numbers;
        const merged = unique(before.concat(found));
        const added = merged.filter(function (n) { return before.indexOf(n) === -1; });
        this.setData({ numbers: merged });
        this._saveDraft();
        if (this.data.shareSession && added.length > 0) {
            this._pushToCloud(added);
        }
        return { added: added, merged: merged };
    },

    // ---------- 识别 ----------
    async onCamera() {
        await this.doRecognize(['camera']);
    },
    async onAlbum() {
        await this.doRecognize(['album']);
    },
    onAccurateToggle(e) {
        this.setData({ accurateMode: e.detail.value });
    },

    // 长按「添加编号」标题 → 查看最近几次识别的诊断摘要（定位到几盘 / 走了哪条通道 / 耗时）
    onShowLog() {
        if (typeof wx.vibrateShort === 'function') wx.vibrateShort({ type: 'light' });
        const text = recLog.summary();
        wx.showModal({
            title: '识别诊断',
            content: text,
            confirmText: '复制',
            cancelText: '关闭',
            success: function (res) {
                if (res.confirm) {
                    wx.setClipboardData({ data: recLog.recent().length ? JSON.stringify(recLog.recent()) : text });
                }
            },
        });
    },

    async doRecognize(sourceType) {
        if (this.data.recognizing) return;
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            wx.showToast({ title: '请先登录', icon: 'none' });
            return;
        }
        this.setData({ recognizing: true, lastRecognized: [], lastDiff: null });
        // 优先颜色判读：已标定且成功时直接合并结果，跳过大模型流程
        if (hasColorMapping()) {
            const colorRes = await recognizeFlowByColor(sourceType, null);
            if (colorRes.usedColor && colorRes.found.length) {
                const existing = this.data.numbers;
                const addedNos = colorRes.found.filter(function (no) { return existing.indexOf(no) < 0; });
                const mergeResult = this._mergeNumbers(colorRes.found);
                this.setData({
                    recognizing: false,
                    lastRecognized: colorRes.found,
                    lastDiff: {
                        seen: colorRes.found.length,
                        recognized: colorRes.found.length,
                        added: addedNos.length,
                        inList: colorRes.found.filter(function (no) { return existing.indexOf(no) >= 0; }),
                        batchDup: [],
                        missing: 0,
                        accurate: false,
                        byColor: true,
                    },
                });
                wx.showToast({ title: '颜色识别 ' + colorRes.found.length + ' 个，新增 ' + mergeResult.added.length + ' 个', icon: 'success' });
                return;
            }
            if (colorRes.canceled) {
                this.setData({ recognizing: false });
                return;
            }
        }
        wx.showLoading({ title: this.data.accurateMode ? '精细识别中…' : '识别中…', mask: true });
        try {
            const filePath = await chooseImage(sourceType);
            let result = await recognizeImageDetailed(filePath, { accurate: this.data.accurateMode });
            wx.hideLoading();
            if (result.numbers.length === 0) {
                wx.showModal({
                    title: '没读出编号',
                    content: '已定位到 ' + (result.seen || 0) + ' 盘标签，但字没看清。\n' +
                        '建议：让磁带占满画面、标签正对镜头、避开反光，再拍一张。\n' +
                        '也可以在「设置」里开启精细识别（更慢但更准）。',
                    showCancel: false,
                    confirmText: '知道了',
                });
                this.setData({ recognizing: false });
                return;
            }
            // 核对：发现读错可换一个旋转方向重扫
            if (!await confirmRecognized(result.numbers, result)) {
                wx.showLoading({ title: '换方向识别中…', mask: true });
                try {
                    const otherDir = result.rotatedBy === -90 ? 90 : -90;
                    result = await recognizeImageDetailed(filePath, { accurate: this.data.accurateMode, rotate: otherDir });
                    wx.hideLoading();
                    if (result.numbers.length === 0) {
                        wx.showToast({ title: '该方向未识别到，请用首次结果', icon: 'none' });
                        this.setData({ recognizing: false });
                        return;
                    }
                } catch (e) {
                    wx.hideLoading();
                    wx.showToast({ title: '重扫失败，请用首次结果', icon: 'none' });
                }
            }

            // 精确计算差异：本次识别数 / 真正新增 / 照片内重复 / 清单中已有
            const existing = this.data.numbers;
            const inList = [];
            for (let i = 0; i < result.numbers.length; i++) {
                const no = result.numbers[i];
                if (existing.indexOf(no) >= 0) inList.push(no);
            }
            const addedNos = result.numbers.filter(function (no) { return existing.indexOf(no) < 0; });
            const mergeResult = this._mergeNumbers(result.numbers);

            const review = (result.items || []).filter(function (x) {
                return x.confident === false || x.suspect;
            });
            this.setData({
                recognizing: false,
                lastRecognized: result.numbers,
                lastDiff: {
                    seen: result.seen,
                    recognized: result.numbers.length,
                    added: addedNos.length,
                    inList: inList,
                    batchDup: result.duplicates || [],
                    missing: Math.max(0, (result.seen || result.numbers.length) - result.numbers.length),
                    accurate: result.accurate,
                    needReview: review.length,
                    source: result.source || 'ocr',
                },
            });

            // 逐盘给出「为什么需核对」：能说清原因的就说清，别只丢一个「不确定」。
            if (review.length > 0) {
                const lines = review.slice(0, 6).map(function (x) {
                    const why = x.note || '';
                    if (!x.no) {
                        const got = x.raw ? '（读到 ' + x.raw + '）' : '';
                        return '未读全' + got + (why ? '：' + why : '');
                    }
                    if (why) return x.no + '：' + why;
                    if (x.inferred) return x.no + ' 由相邻编号递推，请核对';
                    if (x.unsure > 0) return x.no + ' 有 ' + x.unsure + ' 位颜色相近';
                    return x.no + ' 与前后编号不连续';
                });
                // localOnly：模型没读出来，结果是本地兜底给的「可核对候选」，
                // 必须让用户知道这批编号不是读字形确认过的
                const head = result.localOnly ? '以下为本地兜底结果，请逐盘核对\n' : '';
                wx.showModal({
                    title: '有 ' + review.length + ' 盘需核对',
                    content: head + lines.join('\n') + (review.length > 6 ? '\n…' : '') +
                        '\n\n编号已加入清单，请对照磁带核对，长按清单项可改。',
                    showCancel: false,
                    confirmText: '知道了',
                });
            }

            if (result.seen > result.numbers.length) {
                wx.showModal({
                    title: '识别 ' + result.numbers.length + ' 个，照片约 ' + result.seen + ' 个标签',
                    content: '可能有 ' + (result.seen - result.numbers.length) + ' 个标签未识别。可开启「精细识别」后对同一张照片重新拍照，或手动补充编号。',
                    confirmText: '知道了',
                    showCancel: false,
                });
            } else {
                wx.showToast({
                    title: '识别 ' + result.numbers.length + ' 个，新增 ' + mergeResult.added.length + ' 个',
                    icon: 'success',
                });
            }
        } catch (error) {
            wx.hideLoading();
            this.setData({ recognizing: false });
            const issue = normalizeError(error, 'recognize');
            if (issue.code === 'CANCEL') return;
            wx.showToast({ title: issue.message, icon: 'none' });
        }
    },

    onManualInput(event) {
        this.setData({ manualInput: event.detail.value });
        this._saveDraft();
    },

    addManual() {
        const found = extractNumbers(this.data.manualInput);
        if (found.length === 0) {
            wx.showToast({ title: '未找到 6 位编号', icon: 'none' });
            return;
        }
        const result = this._mergeNumbers(found);
        this.setData({ manualInput: '' });
        wx.showToast({ title: '新增 ' + result.added.length + ' 个编号', icon: 'success' });
    },

    removeItem(event) {
        const index = event.currentTarget.dataset.index;
        const no = this.data.numbers[index];
        const numbers = this.data.numbers.slice();
        numbers.splice(index, 1);
        this.setData({ numbers: numbers });
        this._saveDraft();
        if (this.data.shareSession && no) {
            sessionApi.removeItem(this.data.shareSession.id, no);
        }
    },

    clearAll() {
        wx.showModal({
            title: '确认清空',
            content: '将清空当前清单中的所有编号，确定继续？',
            success: (res) => {
                if (res.confirm) {
                    this.setData({ numbers: [], lastRecognized: [], lastDiff: null });
                    this._saveDraft();
                    if (this.data.shareSession) {
                        const sessionId = this.data.shareSession.id;
                        sessionApi.listItems(sessionId).then((r) => {
                            if (r.data) {
                                r.data.forEach((item) => sessionApi.removeItem(sessionId, item.tapeNo));
                            }
                        });
                    }
                }
            },
        });
    },

    // ---------- 多人协作 ----------
    openShareModal() {
        this.setData({ showShareModal: true, shareCodeInput: '', shareTitleInput: '' });
    },
    closeShareModal() {
        this.setData({ showShareModal: false });
    },
    onShareCodeInput(e) {
        this.setData({ shareCodeInput: e.detail.value.toUpperCase() });
    },
    onShareTitleInput(e) {
        this.setData({ shareTitleInput: e.detail.value });
    },

    async onCreateSession() {
        if (this.data.shareBusy) return;
        this.setData({ shareBusy: true });
        wx.showLoading({ title: '创建中…', mask: true });
        try {
            const owner = getApp().globalData.userInfo || {};
            const ownerName = owner.name || '';
            const res = await sessionApi.createSession(this.data.shareTitleInput || '共享扫描清单', ownerName);
            wx.hideLoading();
            this.setData({ shareBusy: false });
            if (res.error || !res.data) {
                wx.showToast({ title: '创建失败', icon: 'none' });
                return;
            }
            const session = res.data;
            draft.saveShare(session);
            this.setData({ shareSession: session, showShareModal: false });
            if (this.data.numbers.length > 0) {
                await sessionApi.addItems(session.id, this.data.numbers, ownerName);
                sessionApi.touchSession(session.id);
            }
            this._startPolling();
            wx.showModal({
                title: '共享清单已创建',
                content: '口令：' + session.code + '\n把口令发给同事，同事在「扫描编号·生成清单」页点「多人协作」→「加入共享清单」输入口令即可一起扫描。',
                showCancel: false,
            });
        } catch (error) {
            wx.hideLoading();
            this.setData({ shareBusy: false });
            wx.showToast({ title: '创建失败，请重试', icon: 'none' });
        }
    },

    async onJoinSession() {
        if (this.data.shareBusy) return;
        const code = this.data.shareCodeInput.trim();
        if (!code) {
            wx.showToast({ title: '请输入口令', icon: 'none' });
            return;
        }
        this.setData({ shareBusy: true });
        wx.showLoading({ title: '加入中…', mask: true });
        try {
            const res = await sessionApi.findSession(code);
            if (res.error) throw res.error;
            if (!res.data) {
                wx.hideLoading();
                this.setData({ shareBusy: false });
                wx.showToast({ title: '口令无效，请核对', icon: 'none' });
                return;
            }
            const session = res.data;
            draft.saveShare(session);
            this.setData({ shareSession: session, showShareModal: false });
            await this.syncFromCloud();
            this._startPolling();
            wx.hideLoading();
            this.setData({ shareBusy: false });
            wx.showToast({ title: '已加入共享清单', icon: 'success' });
        } catch (error) {
            wx.hideLoading();
            this.setData({ shareBusy: false });
            wx.showToast({ title: '加入失败，请重试', icon: 'none' });
        }
    },

    onLeaveSession() {
        wx.showModal({
            title: '退出共享清单',
            content: '退出后本机不再同步该共享清单，当前已同步的编号会保留在本地。确定退出？',
            success: (res) => {
                if (res.confirm) {
                    this._stopPolling();
                    draft.saveShare(null);
                    this.setData({ shareSession: null, shareMembers: [] });
                    wx.showToast({ title: '已退出共享', icon: 'success' });
                }
            },
        });
    },

    copyShareCode() {
        if (!this.data.shareSession) return;
        wx.setClipboardData({
            data: this.data.shareSession.code,
            success: () => wx.showToast({ title: '口令已复制', icon: 'success' }),
        });
    },

    _startPolling() {
        this._stopPolling();
        const that = this;
        this._syncTimer = setInterval(function () {
            that.syncFromCloud(true);
        }, 5000);
    },
    _stopPolling() {
        if (this._syncTimer) {
            clearInterval(this._syncTimer);
            this._syncTimer = null;
        }
    },

    async syncFromCloud(silent) {
        if (!this.data.shareSession || this.data.syncing) return;
        this.setData({ syncing: true });
        try {
            const res = await sessionApi.listItems(this.data.shareSession.id);
            if (res.error) throw res.error;
            const cloudNos = (res.data || []).map(function (item) { return item.tapeNo; });
            const members = [];
            for (let i = 0; i < (res.data || []).length; i++) {
                const c = res.data[i].contributor;
                if (c && members.indexOf(c) === -1) members.push(c);
            }
            const local = this.data.numbers;
            const merged = unique(local.concat(cloudNos));
            const addedCount = merged.length - local.length;
            this.setData({
                numbers: merged,
                shareMembers: members,
                lastSyncAt: Date.now(),
                syncing: false,
            });
            this._saveDraft();
            if (!silent && addedCount > 0) {
                wx.showToast({ title: '同步新增 ' + addedCount + ' 个编号', icon: 'success' });
            }
        } catch (error) {
            this.setData({ syncing: false });
            if (!silent) wx.showToast({ title: '同步失败', icon: 'none' });
        }
    },

    async _pushToCloud(numbers) {
        if (!this.data.shareSession || numbers.length === 0) return;
        const owner = getApp().globalData.userInfo || {};
        try {
            await sessionApi.addItems(this.data.shareSession.id, numbers, owner.name || '');
            sessionApi.touchSession(this.data.shareSession.id);
            this.setData({ lastSyncAt: Date.now() });
        } catch (error) {
            wx.showToast({ title: '共享同步失败，稍后重试', icon: 'none' });
        }
    },

    // ---------- 导出 ----------
    openDownload() {
        if (this.data.numbers.length === 0) {
            wx.showToast({ title: '请先添加编号', icon: 'none' });
            return;
        }
        this.setData({ showDownload: true, ownerName: (getApp().globalData.userInfo || {}).name || '' });
    },
    onDownloadClose() {
        this.setData({ showDownload: false });
    },

    async exportDocument() {
        if (this.data.exporting) return;
        this.setData({ exporting: true });
        wx.showLoading({ title: '正在生成文档…', mask: true });
        try {
            const owner = getApp().globalData.userInfo || {};
            const ownerName = owner.name || '';
            const file = await writeLocalFile(this.data.numbers, ownerName);
            const saved = await saveDocument(this.data.numbers, ownerName);
            wx.hideLoading();
            this.setData({ exporting: false });
            if (saved.error) {
                wx.showToast({ title: '文档已生成，但云端记录失败', icon: 'none' });
            }
            wx.openDocument({
                filePath: file.filePath,
                fileType: 'csv',
                showMenu: true,
                fail: () => {
                    wx.showModal({
                        title: '文档已生成',
                        content: '文件路径：' + file.filePath,
                        showCancel: false,
                    });
                },
            });
        } catch (error) {
            wx.hideLoading();
            this.setData({ exporting: false });
            wx.showToast({ title: '生成文档失败', icon: 'none' });
        }
    },
});
