// 云服务唯一客户端：endpoint / publishableKey 来自激活返回的 publicConfig。
// 小程序用 /miniprogram 子路径工厂，并用诊断适配器包裹 wx。
const { createMiniProgramWorkBuddyCloud } = require('@tencent-ai/workbuddy-cloud-sdk/miniprogram');
const { createDiagnosticWx } = require('./workbuddy-cloud-diagnostics');

// 密钥不入库：把 utils/cloud.config.example.js 复制为 utils/cloud.config.js，
// 填入你自己的 publishableKey 后即可运行。cloud.config.js 已在 .gitignore 中排除。
let publicConfig;
try {
    publicConfig = require('./cloud.config');
} catch (e) {
    // cloud.config.js 被 .gitignore 排除，发布环境可能拿不到；
    // 回退到随源码发布的公开配置，避免 SDK 因占位 key 初始化失败。
    publicConfig = require('./cloud.public.config');
}
if (!publicConfig || typeof publicConfig.publishableKey !== 'string' || !/^wbpk_/.test(publicConfig.publishableKey)) {
    throw new Error('云服务公开配置缺失：publishableKey 必须以 wbpk_ 开头');
}

const cloud = createMiniProgramWorkBuddyCloud({
    endpoint: publicConfig.endpoint,
    publishableKey: publicConfig.publishableKey,
    workBuddyOAuthClientId: publicConfig.workBuddyOAuthClientId,
    wx: createDiagnosticWx(wx),
});

module.exports = { cloud };
