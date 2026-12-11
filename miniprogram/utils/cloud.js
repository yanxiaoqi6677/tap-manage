// 云服务唯一客户端：endpoint / publishableKey 来自激活返回的 publicConfig。
// 小程序用 /miniprogram 子路径工厂，并用诊断适配器包裹 wx。

// 读取公开配置：本地 cloud.config.js 优先，回退到随源码发布的公开配置。
// 注意：publishableKey 只标识应用、不含权限，可随源码发布；真正的写权限由服务端 RLS 决定。
let publicConfig;
try {
    publicConfig = require('./cloud.config');
} catch (e) {
    publicConfig = require('./cloud.public.config');
}
if (!publicConfig || typeof publicConfig.publishableKey !== 'string' || !/^wbpk_/.test(publicConfig.publishableKey)) {
    throw new Error('云服务公开配置缺失或无效：publishableKey 必须以 wbpk_ 开头');
}

// 不同运行环境对 SDK 子路径的解析方式不同：
// - Node/构建工具走 npm exports 的 /miniprogram（lib/miniprogram.cjs）
// - 微信小程序原生运行时走 miniprogram_npm 下的小程序构建产物
// 这里按优先级尝试，确保拿到同一个工厂函数。
function resolveFactory() {
    const candidates = [
        '@tencent-ai/workbuddy-cloud-sdk/miniprogram',
        '../miniprogram_npm/@tencent-ai/workbuddy-cloud-sdk/miniprogram.js',
        '../miniprogram_npm/@tencent-ai/workbuddy-cloud-sdk/miniprogram/index.js',
    ];
    const failures = [];
    for (let i = 0; i < candidates.length; i += 1) {
        try {
            const sdk = require(candidates[i]);
            const factory = sdk && typeof sdk.createMiniProgramWorkBuddyCloud === 'function'
                ? sdk.createMiniProgramWorkBuddyCloud
                : (sdk && sdk.default && typeof sdk.default.createMiniProgramWorkBuddyCloud === 'function'
                    ? sdk.default.createMiniProgramWorkBuddyCloud
                    : null);
            if (factory) return { factory, entry: candidates[i] };
            failures.push(candidates[i] + ': no createMiniProgramWorkBuddyCloud export');
        } catch (e) {
            failures.push(candidates[i] + ': ' + (e && e.message ? e.message : String(e)));
        }
    }
    throw new Error('无法加载 WorkBuddy 云 SDK：' + failures.join(' | '));
}

function createDiagnosticWxSafe() {
    const { createDiagnosticWx } = require('./workbuddy-cloud-diagnostics');
    if (typeof wx === 'undefined' || !wx) {
        throw new Error('未找到全局 wx 对象，请在小程序环境中运行');
    }
    return createDiagnosticWx(wx);
}

const resolved = resolveFactory();
const cloud = resolved.factory({
    endpoint: publicConfig.endpoint,
    publishableKey: publicConfig.publishableKey,
    workBuddyOAuthClientId: publicConfig.workBuddyOAuthClientId,
    wx: createDiagnosticWxSafe(),
});

// 主动校验数据入口，避免后续 createTableAccess 抛出难以定位的断言错误。
if (!cloud || !cloud.database || typeof cloud.database.from !== 'function') {
    const detail = {
        entry: resolved.entry,
        cloudKeys: cloud ? Object.keys(cloud) : null,
        databaseType: cloud ? typeof cloud.database : 'no cloud',
        databaseKeys: cloud && cloud.database && typeof cloud.database === 'object'
            ? Object.keys(cloud.database)
            : null,
    };
    console.error('[WorkBuddy Cloud] 初始化结果不符合契约', JSON.stringify(detail));
    throw new Error('云客户端缺少 cloud.database.from（入口：' + resolved.entry + '）');
}

module.exports = { cloud };
