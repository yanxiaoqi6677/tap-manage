const { cloud } = require('../../utils/cloud');
const { tapeTable, isOverdue, dedupeByNo } = require('../../utils/store');
const { isAdmin, resolveLoginPhone, saveLoginPhone, clearLoginPhone } = require('../../utils/admin');
const VER = require('../../utils/version');
const recLog = require('../../utils/recognize-log');

Page({
    data: {
        authState: 'checking',
        userName: '',
        showLogin: false,
        isAdminUser: false,
        version: {
            VERSION: VER.VERSION,
            BUILD: VER.BUILD,
            ENGINE: VER.ENGINE,
        },
        stats: { total: 0, inCabinet: 0, borrowed: 0, overdue: 0 },
    },

    async onShow() {
        await this.restore();
        if (this.data.authState === 'signed-in') {
            await this.loadStats();
        }
    },

    async restore() {
        this.setData({ authState: 'checking' });
        const { data: session, error } = await getApp().ensureSession();
        if (error || !session) {
            getApp().resetSession();
            this.setData({ authState: 'signed-out', userName: '' });
            return;
        }
        const user = session.user || {};
        this.setData({
            authState: 'signed-in',
            userName: user.name || '',
        });
        getApp().globalData.userInfo = user;
        // 判断是否管理员，决定是否显示「一键清空」入口
        const phone = resolveLoginPhone(session);
        const admin = phone ? await isAdmin(phone) : false;
        this.setData({ isAdminUser: admin });
    },

    async loadStats() {
        const { data, error } = await tapeTable.list();
        if (error) {
            return;
        }
        const unique = dedupeByNo(data);
        let inCabinet = 0;
        let borrowed = 0;
        let overdue = 0;
        for (let i = 0; i < unique.length; i++) {
            const item = unique[i];
            if (item.status === '在柜') inCabinet++;
            if (item.status === '借阅中' && !item.returnTime) borrowed++;
            if (isOverdue(item)) overdue++;
        }
        this.setData({
            stats: {
                total: unique.length,
                inCabinet: inCabinet,
                borrowed: borrowed,
                overdue: overdue,
            },
        });
    },

    onShowLogin() {
        this.setData({ showLogin: true });
    },

    onCloseLogin() {
        this.setData({ showLogin: false });
    },

    async onSignedIn(e) {
        if (e && e.detail && e.detail.phone) saveLoginPhone(e.detail.phone);
        getApp().resetSession();
        this.setData({ showLogin: false });
        await this.restore();
        await this.loadStats();
        wx.showToast({ title: '登录成功', icon: 'success' });
    },

    async onSignOut() {
        await cloud.auth.signOut();
        clearLoginPhone();
        getApp().resetSession();
        await this.restore();
        this.setData({ stats: { total: 0, inCabinet: 0, borrowed: 0, overdue: 0 }, isAdminUser: false });
    },

    goScanGun() {
        wx.navigateTo({ url: '/pages/scan-gun/scan-gun' });
    },
    goScanList() {
        wx.navigateTo({ url: '/pages/scan-list/scan-list' });
    },
    goScanLocate() {
        wx.navigateTo({ url: '/pages/scan-locate/scan-locate' });
    },
    goQuery() {
        wx.navigateTo({ url: '/pages/query/query' });
    },
    goBorrow() {
        wx.navigateTo({ url: '/pages/borrow/borrow' });
    },
    goReturn() {
        wx.navigateTo({ url: '/pages/return/return' });
    },
    goOverdue() {
        wx.navigateTo({ url: '/pages/overdue/overdue' });
    },
    goLedger() {
        wx.navigateTo({ url: '/pages/ledger/ledger' });
    },
    goLedgerFilter(e) {
        const filter = e.currentTarget.dataset.filter || 'all';
        wx.navigateTo({ url: '/pages/ledger/ledger?filter=' + filter });
    },
    goClear() {
        wx.navigateTo({ url: '/pages/clear/clear' });
    },
    goDocuments() {
        wx.navigateTo({ url: '/pages/documents/documents' });
    },
    goColorCalibrate() {
        wx.navigateTo({ url: '/pages/color-calibrate/color-calibrate' });
    },

    // 点首页底部的版本条：把「代码版本 / 运行环境 / 识别记录」一次性摊开，
    // 用来回答「到底更新成功没有」——旧版本没有这行字，看到它本身就是证据。
    onVersionTap() {
        const app = getApp();
        const rt = app && app.runtimeInfo ? app.runtimeInfo() : { env: '预览/开发环境', onlineVersion: '' };
        const logs = recLog.recent();
        const last = logs.length ? logs[logs.length - 1] : null;
        const lines = [
            '版本 v' + VER.VERSION + '（构建 ' + VER.BUILD + '）',
            '识别引擎 ' + VER.ENGINE,
            '运行环境 ' + rt.env + (rt.onlineVersion ? '（微信侧 ' + rt.onlineVersion + '）' : ''),
        ];
        if (last) {
            const at = String(last.at || '').slice(5, 16).replace('T', ' ');
            lines.push('识别记录 ' + logs.length + ' 条，最近 ' + at + (last.ok ? ' 成功' : ' 失败'));
        } else {
            lines.push('识别记录 暂无（还没识别过）');
        }
        lines.push('', '如果这行字在你手机上不存在，说明还没更新到这一版。');

        wx.showModal({
            title: '当前版本',
            content: lines.join('\n'),
            confirmText: '识别日志',
            cancelText: '关闭',
            success: (r) => {
                if (r.confirm) this.onShowRecogLog();
            },
        });
    },

    onShowRecogLog() {
        let text = '';
        try {
            text = recLog.summary() || '暂无识别记录';
        } catch (e) {
            text = '读取识别日志失败';
        }
        wx.showModal({
            title: '最近识别诊断',
            content: text.slice(0, 900),
            showCancel: true,
            confirmText: '复制',
            cancelText: '关闭',
            success: (r) => {
                if (r.confirm) {
                    wx.setClipboardData({ data: text });
                }
            },
        });
    },
});
