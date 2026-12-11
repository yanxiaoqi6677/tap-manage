const { cloud } = require('../../utils/cloud');
const { clearAllTables } = require('../../utils/store');
const { isAdmin, normalizePhone, resolveLoginPhone, clearCache: clearAdminCache } = require('../../utils/admin');

const PHONE_RE = /^1[3-9]\d{9}$/;
const COUNTDOWN_SECONDS = 60;

function maskPhone(phone) {
    if (!phone || phone.length !== 11) return phone || '';
    return phone.slice(0, 3) + '****' + phone.slice(7);
}

Page({
    data: {
        loginPhone: '',
        phone: '',
        code: '',
        sending: false,
        submitting: false,
        countdown: 0,
        tip: '',
        error: '',
        checking: true,
        isAdminUser: false,
        adminPhoneMasked: '',
        needManualPhone: false,
        verifyPhone: '',
    },

    async onShow() {
        this.setData({ checking: true, error: '' });
        const { data: session } = await getApp().ensureSession();
        if (!session) {
            this.setData({ checking: false, isAdminUser: false, error: '请先登录' });
            return;
        }
        const phone = resolveLoginPhone(session);
        const validPhone = PHONE_RE.test(phone) ? phone : '';
        // 强制刷新白名单，避免管理员名单更新后仍用旧缓存判断
        const admin = validPhone ? await isAdmin(validPhone, true) : false;
        this.setData({
            checking: false,
            isAdminUser: admin,
            needManualPhone: !validPhone,
            loginPhone: validPhone,
            phone: validPhone,
            adminPhoneMasked: maskPhone(phone),
        });
    },

    onVerifyPhoneInput(e) { this.setData({ verifyPhone: e.detail.value, error: '' }); },

    // 会话与本地都取不到手机号时，管理员手动输入手机号核验身份
    async checkManualPhone() {
        const phone = normalizePhone(this.data.verifyPhone);
        if (!PHONE_RE.test(phone)) {
            this.setData({ error: '请输入正确的 11 位管理员手机号' });
            return;
        }
        const admin = await isAdmin(phone, true);
        if (!admin) {
            this.setData({ error: '该手机号不在管理员名单中' });
            return;
        }
        // 核验通过：记住该手机号，进入管理员流程
        const { saveLoginPhone } = require('../../utils/admin');
        saveLoginPhone(phone);
        this.setData({
            isAdminUser: true,
            needManualPhone: false,
            loginPhone: phone,
            phone: phone,
            adminPhoneMasked: maskPhone(phone),
            error: '',
        });
    },

    onHide() {
        this.stopCountdown();
    },

    onUnload() {
        this.stopCountdown();
    },

    onPhoneInput(e) { this.setData({ phone: e.detail.value, error: '' }); },
    onCodeInput(e) { this.setData({ code: e.detail.value, error: '' }); },

    async sendCode() {
        if (this.data.sending || this.data.countdown > 0) return;
        if (!this.data.isAdminUser) {
            this.setData({ error: '仅管理员可执行清空操作' });
            return;
        }
        const loginPhone = this.data.loginPhone;
        const phone = normalizePhone(this.data.phone);
        if (!PHONE_RE.test(loginPhone)) {
            this.setData({ error: '当前账号未绑定手机号，无法验证身份' });
            return;
        }
        if (phone !== loginPhone) {
            this.setData({ error: '手机号须与当前登录手机号一致' });
            return;
        }
        this.setData({ sending: true, error: '', tip: '' });
        let sent;
        try {
            sent = await cloud.auth.sendOtp({ phone: phone });
        } catch (error) {
            sent = { data: null, error: { message: '' } };
        }
        this.setData({ sending: false });
        if (sent.error) {
            this.setData({ error: sent.error.message || '验证码发送失败' });
            return;
        }
        this.challenge = {
            phone,
            verificationId: sent.data.verificationId,
            isExistingUser: sent.data.isExistingUser,
        };
        this.setData({ tip: '验证码已发送至 ' + maskPhone(phone), countdown: COUNTDOWN_SECONDS });
        this.startCountdown();
    },

    async onConfirm() {
        if (this.data.submitting) return;
        if (!this.data.isAdminUser) {
            wx.showToast({ title: '仅管理员可清空', icon: 'none' });
            return;
        }
        const loginPhone = this.data.loginPhone;
        const phone = normalizePhone(this.data.phone);
        const code = (this.data.code || '').trim();
        if (!PHONE_RE.test(loginPhone)) {
            this.setData({ error: '当前账号未绑定手机号，无法验证身份' });
            return;
        }
        if (phone !== loginPhone) {
            this.setData({ error: '手机号须与当前登录手机号一致' });
            return;
        }
        const pending = this.challenge;
        if (!pending || pending.phone !== phone || code === '') {
            this.setData({ error: '请先获取并填写短信验证码' });
            return;
        }

        // 二次确认：强调清空范围包含云端与本机全部数据
        const confirmed = await new Promise(function (resolve) {
            wx.showModal({
                title: '最终确认',
                content: '将永久删除云端全部台账明细、历史清单、共享清单，以及本机扫描草稿与共享会话缓存。此操作不可恢复。确定继续？',
                confirmText: '确认清空',
                confirmColor: '#d94a4a',
                success: function (res) { resolve(res.confirm); },
            });
        });
        if (!confirmed) return;

        this.setData({ submitting: true, error: '', tip: '' });
        wx.showLoading({ title: '正在验证身份…', mask: true });
        let verified;
        try {
            verified = await cloud.auth.verifyOtp({
                phone: pending.phone,
                verificationId: pending.verificationId,
                isExistingUser: pending.isExistingUser,
                token: code,
            });
        } catch (error) {
            verified = { data: null, error: { message: '' } };
        }
        if (verified.error) {
            wx.hideLoading();
            this.setData({ submitting: false, error: verified.error.message || '验证码错误或已过期' });
            return;
        }

        // 验证通过后再次确认管理员身份（强制刷新白名单，防缓存绕过）
        const stillAdmin = await isAdmin(loginPhone, true);
        if (!stillAdmin) {
            wx.hideLoading();
            this.setData({ submitting: false, isAdminUser: false, error: '管理员身份校验未通过，已取消清空' });
            clearAdminCache();
            return;
        }

        wx.showLoading({ title: '正在清空…', mask: true });
        const result = await clearAllTables();
        wx.hideLoading();
        this.setData({ submitting: false });
        if (result.error) {
            this.setData({ error: '清空失败：' + (result.error.message || '请重试') });
            return;
        }
        this.challenge = null;
        this.setData({ code: '', countdown: 0, tip: '' });
        this.stopCountdown();
        wx.showModal({
            title: '清空完成',
            content: '已删除台账明细 ' + result.tape + ' 条、历史清单 ' + result.docs +
                ' 条、共享会话 ' + result.sessions + ' 个、会话编号 ' + result.items +
                ' 条，本机缓存 ' + result.local + ' 项。',
            showCancel: false,
            success: () => wx.navigateBack(),
        });
    },

    startCountdown() {
        this.stopCountdown();
        this.countdownTimer = setInterval(() => {
            const next = this.data.countdown - 1;
            if (next <= 0) {
                this.stopCountdown();
                this.setData({ countdown: 0 });
                return;
            }
            this.setData({ countdown: next });
        }, 1000);
    },

    stopCountdown() {
        if (this.countdownTimer) {
            clearInterval(this.countdownTimer);
            this.countdownTimer = null;
        }
    },
});
