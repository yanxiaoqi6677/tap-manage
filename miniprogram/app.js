const { cloud } = require('./utils/cloud');

App({
    globalData: {
        appName: '磁带管理助手',
        userInfo: null,
    },

    // 会话缓存：各页面共用，避免重复请求
    ensureSession() {
        if (!this.sessionPromise) {
            this.sessionPromise = cloud.auth.getSession();
        }
        return this.sessionPromise;
    },

    resetSession() {
        this.sessionPromise = null;
    },

    onLaunch() {
        this.ensureSession();
        this.setupUpdateManager();
    },

    // 微信侧版本更新：体验版/正式版有新包时会提示重启。
    // 开发者工具与预览面板不走这条链路，那两处直接看首页底部的版本号即可。
    setupUpdateManager() {
        if (typeof wx.getUpdateManager !== 'function') return;
        try {
            const um = wx.getUpdateManager();
            um.onUpdateReady(() => {
                wx.showModal({
                    title: '发现新版本',
                    content: '新版本已下载完成，重启后生效。',
                    confirmText: '立即重启',
                    cancelText: '稍后',
                    success: (r) => {
                        if (r.confirm) um.applyUpdate();
                    },
                });
            });
            um.onUpdateFailed(() => {
                wx.showToast({ title: '新版本下载失败，请稍后重试', icon: 'none' });
            });
        } catch (e) {
            // 老版本微信没有该能力，忽略即可
        }
    },

    // 当前运行环境（开发版/体验版/正式版）与微信侧登记的版本号。
    // 用来回答「我现在看到的是线上哪一版」——包内 VERSION 只能说明代码版本，
    // 环境说明才能区分开发版、体验版、正式版。
    runtimeInfo() {
        let env = '预览/开发环境';
        let onlineVersion = '';
        try {
            const info = typeof wx.getAccountInfoSync === 'function' ? wx.getAccountInfoSync() : null;
            const mp = info && info.miniProgram ? info.miniProgram : null;
            if (mp && mp.envVersion) {
                env = ({ develop: '开发版', trial: '体验版', release: '正式版' })[mp.envVersion] || mp.envVersion;
            }
            if (mp && mp.version) onlineVersion = mp.version;
        } catch (e) {
            // 取不到就按预览环境展示
        }
        return { env: env, onlineVersion: onlineVersion };
    },
});
