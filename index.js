/**
 * Auto Memory Lorebook —— 自动记忆世界书
 * 每隔 N 轮对话，让 AI 在后台总结关键内容，写入（或新建）一本记忆世界书。
 *
 * 兼容 SillyTavern 官方稳定 API：
 *  - SillyTavern.getContext()：generateQuietPrompt / eventSource / chatMetadata /
 *    saveMetadata / extensionSettings / saveSettingsDebounced / chat / characters 等
 *  - world-info.js：loadWorldInfo / saveWorldInfo / createWorldInfoEntry / updateWorldInfoList
 *
 * 依赖：已配置好可用的模型 API（摘要生成走 generateQuietPrompt，会额外消耗 token）。
 */

// 使用绝对路径导入（SillyTavern 将 public/ 作为 web 根目录）。
// 这样无论扩展被安装在 third-party/ 还是 data/<user>/extensions/，
// 都不会因相对层级不同而加载失败（此前用 ../../../../ 在移动端客户端会失效）。
import {
    generateQuietPrompt,
    eventSource,
    event_types,
    extensionSettings,
    saveSettingsDebounced,
    chatMetadata,
    saveMetadata,
    chat,
    characters,
    name1,
} from '/scripts/script.js';

import {
    loadWorldInfo,
    saveWorldInfo,
    createWorldInfoEntry,
    updateWorldInfoList,
} from '/scripts/world-info.js';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
const MODULE_NAME = 'aml';                       // 简写标识（原 auto_memory_lorebook）
const LEGACY_MODULE_NAME = 'auto_memory_lorebook'; // 旧标识：仅用于迁移旧设置
const PLUGIN_VERSION = '1.3.0';                   // 与 manifest.json 的 version 保持一致
const COUNT_KEY = 'aml_roundCount';              // 存于 chatMetadata：当前轮次计数
const LEGACY_COUNT_KEY = 'autoMemory_roundCount';// 旧计数键：仅用于迁移
const ROLLING_COMMENT = '💾 自动记忆·滚动摘要';    // rolling 模式条目标记
const APPEND_PREFIX = '💾 自动记忆·';              // append 模式条目标记前缀
const MAX_APPEND_ENTRIES = 20;                    // append 模式最多保留条目数

const DEFAULT_PROMPT = `你是一个记忆整理助手。请阅读以下角色扮演对话，提取并维护一份简洁的“长期记忆摘要”。

要求：
1. 用中文输出，条目化列出关键信息：人物身份与关系、已发生的重要事件、地点与时间、当前目标与冲突、用户偏好与设定、情感变化。
2. 若提供了“已有摘要”，请把新信息合并进去：保留仍然重要的旧信息，删除过时或矛盾的内容，避免重复。
3. 只输出摘要正文，不要解释、不要寒暄、不要 Markdown 代码块、不要标题。
4. 控制在 600 字以内。

【已有摘要】
{{old}}

【本次新增对话】
{{dialogue}}

【最新摘要】`;

const DEFAULTS = Object.freeze({
    enabled: true,
    interval: 3,
    worldBookName: 'AML',
    autoBind: true,
    mode: 'rolling',        // rolling | append
    constant: true,         // 条目是否常驻注入
    maxMessages: 30,        // 每次摘要取样最近多少条消息
    summaryPrompt: DEFAULT_PROMPT,
});

let isSummarizing = false;  // 防止 quiet generation 递归触发
let uiInjected = false;

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------
function getSettings() {
    if (!extensionSettings[MODULE_NAME]) {
        // 迁移：把旧标识下的设置搬到新标识，避免改名后用户配置丢失
        const legacy = extensionSettings[LEGACY_MODULE_NAME];
        if (legacy && typeof legacy === 'object') {
            extensionSettings[MODULE_NAME] = { ...structuredClone(DEFAULTS), ...legacy };
        } else {
            extensionSettings[MODULE_NAME] = structuredClone(DEFAULTS);
        }
    }
    const s = extensionSettings[MODULE_NAME];
    for (const key of Object.keys(DEFAULTS)) {
        if (!Object.hasOwn(s, key)) s[key] = DEFAULTS[key];
    }
    return s;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function stripHtml(text) {
    return String(text ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/\r/g, '')
        .trim();
}

function getRecentDialogue(maxMessages) {
    const list = Array.isArray(chat) ? chat : [];
    const recent = list.slice(-Math.max(1, maxMessages));
    const who = (m) => {
        if (m.is_user) return name1 || '用户';
        return m.name || (characters?.[SillyTavern.getContext().characterId]?.name) || '角色';
    };
    return recent
        .map((m) => `${who(m)}: ${stripHtml(m.message)}`)
        .filter((line) => !line.endsWith(': '))
        .join('\n');
}

function findEntryByComment(data, comment) {
    if (!data?.entries) return null;
    return Object.values(data.entries).find((e) => e?.comment === comment) || null;
}

function findRollingEntry(data) {
    return findEntryByComment(data, ROLLING_COMMENT);
}

// ---------------------------------------------------------------------------
// 世界书：创建 / 写入
// ---------------------------------------------------------------------------
async function ensureWorldBook(name) {
    let data = await loadWorldInfo(name);
    if (!data || !data.entries) {
        data = { entries: {} };
        await saveWorldInfo(name, data, true);
        await updateWorldInfoList();
        console.log(`[AML] 已新建世界书：${name}`);
    }
    return data;
}

function buildEntryBase(settings) {
    return {
        key: [],
        keysecondary: [],
        comment: '',
        content: '',
        constant: !!settings.constant,
        selective: true,
        selectiveLogic: 0,       // AND_ANY
        addMemo: false,
        order: 100,
        position: 0,             // 角色卡定义之前注入
        disable: false,
        ignoreBudget: false,
        probability: 100,
        useProbability: true,
        depth: 4,
        vectorized: false,
        group: '',
        groupOverride: false,
        groupWeight: 100,
        role: 0,
        sticky: null,
        cooldown: null,
        delay: null,
    };
}

async function writeRolling(bookName, summary, settings) {
    const data = await ensureWorldBook(bookName);
    let entry = findRollingEntry(data);
    if (!entry) {
        entry = createWorldInfoEntry(bookName, data);
        Object.assign(entry, buildEntryBase(settings), { comment: ROLLING_COMMENT });
    }
    entry.content = summary;
    entry.constant = !!settings.constant;
    entry.disable = false;
    await saveWorldInfo(bookName, data, true);
}

async function writeAppend(bookName, summary, settings) {
    const data = await ensureWorldBook(bookName);
    const entry = createWorldInfoEntry(bookName, data);
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    Object.assign(entry, buildEntryBase(settings), {
        comment: `${APPEND_PREFIX}${stamp}`,
        content: summary,
    });
    await saveWorldInfo(bookName, data, true);

    // 超出上限时删除最旧的自动条目（按 uid 递增视为时间顺序）
    const selfEntries = Object.values(data.entries)
        .filter((e) => typeof e?.comment === 'string' && e.comment.startsWith(APPEND_PREFIX))
        .sort((a, b) => Number(a.uid) - Number(b.uid));
    if (selfEntries.length > MAX_APPEND_ENTRIES) {
        const toRemove = selfEntries.slice(0, selfEntries.length - MAX_APPEND_ENTRIES);
        for (const e of toRemove) delete data.entries[e.uid];
        await saveWorldInfo(bookName, data, true);
    }
}

async function bindWorldBookToChat(bookName) {
    if (!chatMetadata) return;
    chatMetadata['world_info'] = bookName;   // METADATA_KEY = 'world_info'
    await saveMetadata();
}

// ---------------------------------------------------------------------------
// 核心：生成摘要
// ---------------------------------------------------------------------------
async function doSummarize(manual = false) {
    const settings = getSettings();
    if (!settings.enabled && !manual) return;
    if (isSummarizing) {
        if (manual) toastr.info('正在生成摘要，请稍候…');
        return;
    }
    if (!Array.isArray(chat) || chat.length === 0) {
        if (manual) toastr.warning('当前对话为空，无需总结。');
        return;
    }

    isSummarizing = true;
    try {
        const bookName = String(settings.worldBookName || 'AML').trim() || 'AML';
        const dialogue = getRecentDialogue(settings.maxMessages);
        if (!dialogue) {
            if (manual) toastr.warning('没有可总结的对话内容。');
            return;
        }

        // 读取已有滚动摘要（append 模式则不合并旧摘要）
        let oldSummary = '';
        if (settings.mode === 'rolling') {
            const data = await loadWorldInfo(bookName);
            const entry = findRollingEntry(data);
            oldSummary = stripHtml(entry?.content || '');
        }

        const prompt = String(settings.summaryPrompt || DEFAULT_PROMPT)
            .replaceAll('{{old}}', oldSummary || '（无）')
            .replaceAll('{{dialogue}}', dialogue);

        toastr.info('正在后台生成记忆摘要…');
        const raw = await generateQuietPrompt({
            quietPrompt: prompt,
            quietToLoud: false,
            skipWIAN: true,
            removeReasoning: true,
        });
        const summary = stripHtml(raw);
        if (!summary) {
            toastr.error('摘要生成失败：模型返回为空。');
            return;
        }

        if (settings.mode === 'append') {
            await writeAppend(bookName, summary, settings);
        } else {
            await writeRolling(bookName, summary, settings);
        }

        if (settings.autoBind) await bindWorldBookToChat(bookName);

        console.log('[AML] 摘要已写入世界书：', bookName, '\n', summary);
        toastr.success(`记忆已更新 → 世界书「${bookName}」`);
    } catch (err) {
        console.error('[AML] 生成摘要时出错：', err);
        toastr.error(`自动记忆出错：${err?.message || err}`);
    } finally {
        isSummarizing = false;
    }
}

// ---------------------------------------------------------------------------
// 事件：每 N 轮触发一次
// ---------------------------------------------------------------------------
async function onGenerationEnded() {
    const settings = getSettings();
    if (!settings.enabled || isSummarizing) return;   // 忽略自己触发的 quiet generation

    if (!chatMetadata) return;
    // 迁移旧计数键
    if (chatMetadata[COUNT_KEY] == null && chatMetadata[LEGACY_COUNT_KEY] != null) {
        chatMetadata[COUNT_KEY] = chatMetadata[LEGACY_COUNT_KEY];
    }
    const count = (Number(chatMetadata[COUNT_KEY]) || 0) + 1;
    chatMetadata[COUNT_KEY] = count;

    if (count >= Math.max(1, settings.interval)) {
        chatMetadata[COUNT_KEY] = 0;
        await saveMetadata();
        await doSummarize(false);
    } else {
        await saveMetadata();
    }
}

// ---------------------------------------------------------------------------
// 斜杠命令
// ---------------------------------------------------------------------------
function registerSlashCommands() {
    try {
        const summarizeCallback = async () => {
            await doSummarize(true);
            return 'AML：已触发记忆总结。';
        };
        const statusCallback = () => {
            const s = getSettings();
            const panelOK = $('#auto_memory_settings').length > 0;
            return `AML v${PLUGIN_VERSION} 已加载 ✅ | 设置面板: ${panelOK ? '已注入' : '未注入(重试中)'} | 目标世界书: ${s.worldBookName} | 每 ${s.interval} 轮总结`;
        };

        if (typeof SlashCommandParser !== 'undefined' && typeof SlashCommand !== 'undefined') {
            // 主命令 /aml，旧命令 /summarize-now 作为别名保留
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: 'aml',
                aliases: ['summarize-now'],
                callback: summarizeCallback,
                helpString: 'AML：立即生成一次记忆摘要并写入记忆世界书。',
            }));
            // 诊断命令 /aml-status，旧命令 /am-status 作为别名保留
            SlashCommandParser.addCommandObject(SlashCommand.fromProps({
                name: 'aml-status',
                aliases: ['am-status'],
                callback: statusCallback,
                helpString: 'AML：诊断插件加载与面板状态。',
            }));
        } else if (typeof registerSlashCommand === 'function') {
            registerSlashCommand('aml', summarizeCallback, 'AML：立即生成一次记忆摘要并写入记忆世界书。');
            registerSlashCommand('aml-status', statusCallback, 'AML：诊断插件加载与面板状态。');
        }
    } catch (err) {
        console.warn('[AML] 斜杠命令注册失败（不影响自动总结）：', err);
    }
}

// ---------------------------------------------------------------------------
// 设置面板
// ---------------------------------------------------------------------------
function bindSetting($root, id, key, onChange) {
    const el = $root.find(`#am_${id}`);
    const s = getSettings();
    if (el.attr('type') === 'checkbox') {
        el.prop('checked', !!s[key]);
    } else {
        el.val(s[key]);
    }
    el.on('change input', async () => {
        const val = el.attr('type') === 'checkbox' ? el.prop('checked') : el.val();
        s[key] = val;
        saveSettingsDebounced();
        if (typeof onChange === 'function') onChange(val);
    });
}

let uiRetryCount = 0;
const UI_MAX_RETRIES = 30;   // 最多重试 30 次 × 1s = 30s

async function injectSettingsUI() {
    if (uiInjected) return;

    // 用更全面的选择器寻找挂载点，兼容不同版本/移动端客户端的 DOM
    const selectors = [
        '#extensions_settings2',
        '#extensions_settings',
        '#extensions_settings2 .inline-drawer-content',
        '#extensions_menu',
    ];
    let mount = null;
    for (const sel of selectors) {
        const $cand = $(sel);
        if ($cand.length) { mount = $cand.first(); break; }
    }
    if (!mount || !mount.length) {
        uiRetryCount++;
        if (uiRetryCount <= UI_MAX_RETRIES) {
            console.warn(`[AML] 设置面板挂载点未就绪，第 ${uiRetryCount} 次重试...`);
            setTimeout(() => injectSettingsUI(), 1000);
        } else {
            console.error('[AML] 放弃注入设置面板：找不到挂载点。自动总结功能仍可用，可用 /aml 手动触发。');
        }
        return;
    }

    // 已注入则只重新绑定，避免重复添加
    if ($('#auto_memory_settings').length) {
        uiInjected = true;
        bindAllSettings($('#auto_memory_settings'));
        console.log('[AML] 设置面板已存在，跳过重建。');
        return;
    }

    const $panel = $(`
        <div id="auto_memory_settings" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>🧠 AML 自动记忆世界书 v${PLUGIN_VERSION}</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="am-hint">每隔 N 轮对话，让 AI 在后台总结要点并写入记忆世界书（消耗额外 token）。</div>
                <label class="am-label"><input type="checkbox" id="am_enabled"> 启用自动记忆</label>
                <label class="am-label">触发轮数：<input type="number" id="am_interval" min="1" max="50" style="width:5em"></label>
                <label class="am-label">世界书名：<input type="text" id="am_worldBookName"></label>
                <label class="am-label">记忆模式：
                    <select id="am_mode">
                        <option value="rolling">滚动摘要（单条，持续更新，推荐）</option>
                        <option value="append">追加条目（每条独立，最多 ${MAX_APPEND_ENTRIES} 条）</option>
                    </select>
                </label>
                <label class="am-label"><input type="checkbox" id="am_autoBind"> 自动绑定到当前聊天（确保记忆生效）</label>
                <label class="am-label"><input type="checkbox" id="am_constant"> 常驻注入 constant（每条都带入，推荐开启）</label>
                <label class="am-label">每次取样消息数：<input type="number" id="am_maxMessages" min="1" max="200" style="width:5em"></label>
                <label class="am-label">摘要提示词：<textarea id="am_summaryPrompt" rows="9" class="am-textarea"></textarea></label>
                <div class="am-actions">
                    <button id="am_summarize_now" class="menu_button">立即总结一次</button>
                    <span class="am-hint">或输入斜杠命令 /aml</span>
                </div>
            </div>
        </div>`);

    mount.append($panel);

    bindAllSettings($panel);
    $panel.find('#am_summarize_now').off('click').on('click', async () => { await doSummarize(true); });

    uiInjected = true;
    uiRetryCount = 0;
    console.log('[AML] 设置面板已加载。');
}

function bindAllSettings($panel) {
    bindSetting($panel, 'enabled', 'enabled');
    bindSetting($panel, 'interval', 'interval');
    bindSetting($panel, 'worldBookName', 'worldBookName');
    bindSetting($panel, 'autoBind', 'autoBind');
    bindSetting($panel, 'constant', 'constant');
    bindSetting($panel, 'maxMessages', 'maxMessages');
    bindSetting($panel, 'summaryPrompt', 'summaryPrompt');
    bindSetting($panel, 'mode', 'mode');
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
let initDone = false;
function init() {
    if (initDone) return;
    initDone = true;
    getSettings();                       // 初始化默认设置
    eventSource.on(event_types.GENERATION_ENDED, onGenerationEnded);
    registerSlashCommands();
    injectSettingsUI();
    console.log(`[AML] v${PLUGIN_VERSION} 已加载：每 ${getSettings().interval} 轮总结一次，目标世界书「${getSettings().worldBookName}」。`);
}

// APP_READY 时初始化；同时加幂等兜底，防止扩展加载晚于该事件导致不初始化。
if (eventSource && event_types?.APP_READY) {
    eventSource.on(event_types.APP_READY, init);
}
setTimeout(init, 1500);
