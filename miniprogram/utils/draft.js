// 扫描清单本地暂存：小程序意外退出后重进自动恢复，避免重新扫描。
const DRAFT_KEY = 'scan_list_draft_v1';
const SHARE_KEY = 'scan_share_session_v1';

function saveDraft(numbers, manualInput) {
    try {
        wx.setStorageSync(DRAFT_KEY, {
            numbers: Array.isArray(numbers) ? numbers : [],
            manualInput: manualInput || '',
            savedAt: Date.now(),
        });
    } catch (e) {
        // 存储失败不影响主流程
    }
}

function loadDraft() {
    try {
        const draft = wx.getStorageSync(DRAFT_KEY);
        if (draft && Array.isArray(draft.numbers)) {
            return {
                numbers: draft.numbers.filter(function (n) { return /^\d{6}$/.test(n); }),
                manualInput: draft.manualInput || '',
                savedAt: draft.savedAt || 0,
            };
        }
    } catch (e) {
        // ignore
    }
    return { numbers: [], manualInput: '', savedAt: 0 };
}

function clearDraft() {
    try { wx.removeStorageSync(DRAFT_KEY); } catch (e) { /* ignore */ }
}

function saveShare(session) {
    try {
        if (session) {
            wx.setStorageSync(SHARE_KEY, {
                code: session.code,
                title: session.title,
                id: session.id,
            });
        } else {
            wx.removeStorageSync(SHARE_KEY);
        }
    } catch (e) {
        // ignore
    }
}

function loadShare() {
    try {
        const s = wx.getStorageSync(SHARE_KEY);
        if (s && s.code) return { code: s.code, title: s.title || '', id: s.id };
    } catch (e) {
        // ignore
    }
    return null;
}

module.exports = {
    saveDraft,
    loadDraft,
    clearDraft,
    saveShare,
    loadShare,
};
