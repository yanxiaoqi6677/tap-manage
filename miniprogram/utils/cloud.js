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
    publicConfig = {
        endpoint: 'https://mp-api.app.workbuddy.host',
        publishableKey: 'YOUR_PUBLISHABLE_KEY_HERE',
    };
}

const cloud = createMiniProgramWorkBuddyCloud({
    endpoint: publicConfig.endpoint,
    publishableKey: publicConfig.publishableKey,
    workBuddyOAuthClientId: publicConfig.workBuddyOAuthClientId,
    wx: createDiagnosticWx(wx),
});

module.exports = { cloud };
