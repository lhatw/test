/**
 * AML (Auto Memory Lorebook) —— 自动记忆世界书 v1.6.7
 * 每隔 N 轮对话，让 AI 在后台总结关键内容，写入（或新建）一本记忆世界书。
 *
 * 【v1.6.7 关键改动】摘要可配置独立 API（端点/Key/模型），开启后不走酒馆主 API。
 * 【v1.6.6 关键改动】摘要日期只取对话中出现的日期，移除系统当天日期注入；对话无日期时标"时间未明"。
 * 【v1.6.5 关键改动】摘要时间改为具体日期，新增 {{date}} 占位符由插件注入当天日期。
 * 【v1.6.4 关键改动】摘要提示词改为 20 字以内极简格式，必须包含时间与主要人物事件。
 * 【v1.6.3 关键改动】诊断增加世界书存在性与条目数检查，区分"计划书名"和"已创建的世界书"。
 * 【v1.6.2 关键改动】兼容酒馆标准消息字段 mes（此前只认 message/content/text/body/value，导致读不到对话文本）。
 * 【v1.6.1 关键改动】诊断信息改为弹窗 + 设置面板内常驻显示（移动端斜杠命令回显常不显示）。
 * 【v1.6.0 关键改动】兼容移动端客户端不同的消息字段名，新增 /aml-debug 诊断命令。
 * 【v1.5.0 关键改动】每个会话（聊天）使用独立的世界书，互不串记忆。
 * 【v1.4.0 关键改动】彻底移除所有静态 import，全部 API 通过 SillyTavern.getContext() 获取。
 *   原因：静态 import 的相对/绝对路径会随扩展安装目录、客户端加载方式不同而失效，
 *   导致整个模块加载失败（表现为"加载失败: [object Event]" / 指令查无 / 面板不出现）。
 *   getContext() 是挂在 window.SillyTavern 上的全局函数，与路径无关，最稳。
 */

// ---------------------------------------------------------------------------
// 全局上下文（唯一入口，零 import）
// ---------------------------------------------------------------------------
function getST() {
    return (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function')
        ? SillyTavern.getContext()
        : null;
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
const MODULE_NAME = 'aml';
const LEGACY_MODULE_NAME = 'auto_memory_lorebook';  // 迁移旧设置用
const PLUGIN_VERSION = '1.6.7';
const COUNT_KEY = 'aml_roundCount';
const LEGACY_COUNT_KEY = 'autoMemory_roundCount';  // 迁移旧计数用
const ROLLING_COMMENT = '💾 AML·滚动摘要';
const APPEND_PREFIX = '💾 AML·';
const MAX_APPEND_ENTRIES = 20;

const DEFAULT_PROMPT = `你是记忆整理员。把已有摘要与新增对话合并成一条极简长期记忆。

要求：
1. 只用中文输出，总长不超过 20 个汉字（日期数字与标点不计入）。
2. 日期只能取自对话中明确出现的内容（YYYY-MM-DD 或 X月X日）。禁止使用系统当天日期，禁止编造日期。若对话未提及任何日期，写"时间未明"或不写日期。
3. 必须同时包含主要人物与核心事件。
4. 若提供了已有摘要，保留其中仍重要的日期、人物与事件并合并；信息冲突时以新增对话为准。
5. 只输出摘要正文，不要解释、标题、编号、Markdown 或引号。

示例：2026-12-01 樱雪与我在后山遭黑衣人袭击

【已有摘要】
{{old}}

【本次新增对话】
{{dialogue}}

【最新摘要】`;

const DEFAULTS = Object.freeze({
    enabled: true,
    interval: 3,
    worldBookName: 'AML',
    perChatBook: true,      // 每个会话使用独立世界书（v1.5.0 新增，默认开启）
    autoBind: true,
    mode: 'rolling',        // rolling | append
    constant: true,
    maxMessages: 30,
    summaryPrompt: DEFAULT_PROMPT,
    customApiEnabled: false,    // 开启后摘要走自定义 API，不消耗酒馆主 API
    apiEndpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: '',
    apiModel: 'gpt-4o-mini',
});

let isSummarizing = false;
let uiInjected = false;
let initDone = false;
let uiRetryCount = 0;
let promptMigrated = false;
const UI_MAX_RETRIES = 30;

// 轻量提示（不依赖 toastr 是否在 context 中）
function notify(level, msg) {
    try {
        const c = getST();
        if (c && typeof c.toastr?.[level] === 'function') return c.toastr[level](msg);
    } catch (_) { /* ignore */ }
    if (typeof toastr !== 'undefined' && typeof toastr[level] === 'function') {
        try { return toastr[level](msg); } catch (_) { /* ignore */ }
    }
    console.log('[AML]', msg);
}

/**
 * 把一段诊断/状态文本"可见地"呈现出来。
 * 斜杠命令的 return 值在手机端常被吞掉，所以这里同时做三件事：
 *   1) 写进设置面板的 #aml_diag 区域（常驻，随时可看）
 *   2) console.log（电脑端开发者工具可看）
 *   3) toast 弹窗（timeOut 拉长，尽量让人看到）
 */
function showDiag(text) {
    const full = `----- AML v${PLUGIN_VERSION} 诊断 -----\n${text}`;
    // 1) 面板常驻区域
    if (typeof jQuery !== 'undefined') {
        const $d = jQuery('#aml_diag');
        if ($d.length) $d.text(full);
    }
    // 2) 控制台
    console.log(full);
    // 3) 弹窗（尽量长驻 + 可点击关闭）
    try {
        const c = getST();
        const t = c?.toastr || (typeof toastr !== 'undefined' ? toastr : null);
        if (t && typeof t.info === 'function') {
            t.info(String(text).replace(/\n/g, '<br>'), `AML v${PLUGIN_VERSION}`, {
                timeOut: 20000, extendedTimeOut: 0, closeButton: true, progressBar: true,
                escapeHtml: false,
            });
        } else if (typeof alert === 'function') {
            alert(full);
        }
    } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------
function getSettings() {
    const c = getST();
    const ext = c?.extensionSettings;
    if (!ext) return { ...DEFAULTS };
    if (!ext[MODULE_NAME]) {
        const legacy = ext[LEGACY_MODULE_NAME];
        if (legacy && typeof legacy === 'object') {
            ext[MODULE_NAME] = { ...structuredClone(DEFAULTS), ...legacy };
        } else {
            ext[MODULE_NAME] = structuredClone(DEFAULTS);
        }
    }
    const s = ext[MODULE_NAME];
    for (const key of Object.keys(DEFAULTS)) {
        if (!Object.hasOwn(s, key)) s[key] = DEFAULTS[key];
    }
    // 老版本保存的 600 字提示词自动迁移为 20 字极简模板（自定义且不含旧标记的保留）
    if (!promptMigrated) {
        promptMigrated = true;
        const p = String(s.summaryPrompt || '');
        if (p.includes('600 字以内') || p.includes('你是一个记忆整理助手') || p.includes('你是记忆压缩助手') || p.includes('你是记忆归档助手')) {
            s.summaryPrompt = DEFAULT_PROMPT;
            saveSettings();
            console.log('[AML] 已将旧摘要提示词迁移为仅取对话日期的 20 字极简模板。');
        }
    }
    return s;
}

function saveSettings() {
    const c = getST();
    if (c && typeof c.saveSettingsDebounced === 'function') c.saveSettingsDebounced();
    else if (typeof saveSettingsDebounced === 'function') saveSettingsDebounced();
}

// ---------------------------------------------------------------------------
// 世界书条目：自造（不依赖 createWorldInfoEntry 的 import）
// ---------------------------------------------------------------------------
function makeEntryTemplate(settings) {
    return {
        key: [],
        keysecondary: [],
        comment: '',
        content: '',
        constant: !!settings.constant,
        vectorized: false,
        selective: true,
        selectiveLogic: 0,       // AND_ANY
        addMemo: false,
        order: 100,
        position: 0,
        disable: false,
        ignoreBudget: false,
        excludeRecursion: false,
        preventRecursion: false,
        probability: 100,
        useProbability: true,
        depth: 4,
        outletName: '',
        group: '',
        groupOverride: false,
        groupWeight: 100,
        role: 0,
        sticky: null,
        cooldown: null,
        delay: null,
    };
}

function freeUid(data) {
    const entries = data?.entries || {};
    let uid = 0;
    while (Object.hasOwn(entries, String(uid))) uid++;
    return uid;
}

function addEntry(data, settings, comment, content) {
    const entry = { uid: freeUid(data), ...makeEntryTemplate(settings), comment, content };
    data.entries[entry.uid] = entry;
    return entry;
}

function findEntryByComment(data, comment) {
    if (!data?.entries) return null;
    return Object.values(data.entries).find((e) => e?.comment === comment) || null;
}

// ---------------------------------------------------------------------------
// 世界书 API（走 getContext，零 import）
// ---------------------------------------------------------------------------
async function loadWorld(name) {
    const c = getST();
    if (c && typeof c.loadWorldInfo === 'function') return await c.loadWorldInfo(name);
    // 兜底：直接调 HTTP API
    const res = await fetch('/api/worldinfo/get?name=' + encodeURIComponent(name));
    if (!res.ok) return null;
    const json = await res.json();
    return json || null;
}

async function saveWorld(name, data) {
    const c = getST();
    if (c && typeof c.saveWorldInfo === 'function') return await c.saveWorldInfo(name, data, true);
    const headers = (c && typeof c.getRequestHeaders === 'function') ? c.getRequestHeaders() : { 'Content-Type': 'application/json' };
    await fetch('/api/worldinfo/edit', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name, data }),
    });
}

async function refreshWorldList() {
    const c = getST();
    if (c && typeof c.updateWorldInfoList === 'function') {
        try { await c.updateWorldInfoList(); } catch (_) { /* ignore */ }
    }
}

async function ensureWorldBook(name) {
    let data = await loadWorld(name);
    if (!data || !data.entries) {
        data = { entries: {} };
        await saveWorld(name, data);
        await refreshWorldList();
        console.log('[AML] 已新建世界书：', name);
    }
    return data;
}

async function bindWorldBookToChat(bookName) {
    const c = getST();
    if (!c || !c.chatMetadata) return;
    c.chatMetadata['world_info'] = bookName;
    if (typeof c.saveMetadata === 'function') await c.saveMetadata();
    else if (typeof c.saveMetadataDebounced === 'function') c.saveMetadataDebounced();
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

/**
 * 生成当前会话专属的世界书名。
 * 格式：AML_<角色名>_<会话ID后缀>，保证不同会话互不串记忆。
 * 关闭 perChatBook 时退回统一名（供老用户/特殊需求使用）。
 */
function resolveBookName(settings) {
    const base = String(settings.worldBookName || 'AML').trim() || 'AML';
    if (!settings.perChatBook) return base;

    const c = getST() || {};
    // 会话 ID（群聊用 chat_id，单聊用角色卡的 chat 文件名）
    let chatId = '';
    try {
        if (typeof c.getCurrentChatId === 'function') chatId = String(c.getCurrentChatId() || '');
    } catch (_) { /* ignore */ }
    if (!chatId && c.chatId) chatId = String(c.chatId);

    // 角色名（群聊用群名）
    let label = '';
    const chars = c.characters || (typeof characters !== 'undefined' ? characters : []);
    const cid = c.characterId;
    if (c.groupId) {
        const groups = c.groups || [];
        const g = groups.find((x) => x && String(x.id) === String(c.groupId));
        label = g?.name || 'group';
    } else if (cid !== undefined && chars?.[cid]) {
        label = chars[cid].name || 'char';
    }

    // 清洗非法文件名字符，取会话 ID 尾部 8 位保证唯一又不过长
    const clean = (s) => String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    const tail = chatId ? clean(chatId).slice(-8) : '';
    const parts = [clean(base), clean(label), tail].filter(Boolean);

    // 若拿不到会话信息，退回带时间戳的兜底名，避免所有会话共用一个
    if (parts.length <= 1) {
        const c2 = getST();
        const cid2 = c2?.chatId || (typeof c2?.getCurrentChatId === 'function' ? c2.getCurrentChatId() : '');
        return `${base}_${clean(String(cid2 || 'session')).slice(-10)}`;
    }
    return parts.join('_');
}

// 诊断用：检查当前会话世界书是否真的已创建、里面有几条
async function bookStatusLine(settings) {
    const book = resolveBookName(settings);
    let exist = false;
    let count = 0;
    let err = '';
    try {
        const data = await loadWorld(book);
        if (data && data.entries) {
            exist = true;
            count = Object.keys(data.entries).length;
        }
    } catch (e) {
        err = ` (查询失败:${e?.message || e})`;
    }
    return `当前会话世界书: ${book} | 已创建: ${exist ? '是' : '否'} | 条目: ${count}${err}`;
}

// 从一条消息对象里尽力取出文本（兼容不同客户端的字段名）
function extractMessageText(m) {
    if (!m || typeof m !== 'object') return '';
    // 标准 SillyTavern 消息正文在 mes；同时兼容 message / content / text / body / value
    for (const key of ['mes', 'message', 'content', 'text', 'body', 'value']) {
        const v = m[key];
        if (typeof v === 'string' && v.trim()) return v;
    }
    // 兼容数组式内容（如 content: [{type:'text', text:'...'}]）
    if (Array.isArray(m.content)) {
        const parts = m.content
            .map((p) => (typeof p === 'string' ? p : (p?.text || p?.content || '')))
            .filter(Boolean);
        if (parts.length) return parts.join('\n');
    }
    return '';
}

// 判断一条消息是否来自用户（兼容 is_user / role / sender 等字段）
function isUserMessage(m, c) {
    if (!m || typeof m !== 'object') return false;
    if (typeof m.is_user === 'boolean') return m.is_user;
    if (typeof m.user === 'boolean') return m.user;
    const role = String(m.role || m.sender || '').toLowerCase();
    if (role === 'user' || role === 'human') return true;
    if (role === 'assistant' || role === 'model' || role === 'char') return false;
    const name = String(m.name || m.sender_name || '');
    const name1Val = c?.name1 || (typeof name1 !== 'undefined' ? name1 : '');
    return !!name1Val && name === name1Val;
}

function getRecentDialogue(maxMessages) {
    const c = getST() || {};
    const list = Array.isArray(c.chat) ? c.chat : (typeof chat !== 'undefined' && Array.isArray(chat) ? chat : []);
    const recent = list.slice(-Math.max(1, maxMessages));
    const who = (m) => {
        if (isUserMessage(m, c)) return c.name1 || (typeof name1 !== 'undefined' ? name1 : '用户') || '用户';
        if (m.name) return m.name;
        const chars = c.characters || (typeof characters !== 'undefined' ? characters : []);
        const cid = c.characterId;
        return chars?.[cid]?.name || '角色';
    };
    return recent
        .map((m) => {
            const text = stripHtml(extractMessageText(m));
            return text ? `${who(m)}: ${text}` : '';
        })
        .filter(Boolean)
        .join('\n');
}

// ---------------------------------------------------------------------------
// 写入：滚动 / 追加
// ---------------------------------------------------------------------------
async function writeRolling(bookName, summary, settings) {
    const data = await ensureWorldBook(bookName);
    let entry = findEntryByComment(data, ROLLING_COMMENT);
    if (!entry) {
        entry = addEntry(data, settings, ROLLING_COMMENT, summary);
    } else {
        entry.content = summary;
    }
    entry.constant = !!settings.constant;
    entry.disable = false;
    await saveWorld(bookName, data);
}

async function writeAppend(bookName, summary, settings) {
    const data = await ensureWorldBook(bookName);
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    addEntry(data, settings, `${APPEND_PREFIX}${stamp}`, summary);
    await saveWorld(bookName, data);

    const selfEntries = Object.values(data.entries)
        .filter((e) => typeof e?.comment === 'string' && e.comment.startsWith(APPEND_PREFIX))
        .sort((a, b) => Number(a.uid) - Number(b.uid));
    if (selfEntries.length > MAX_APPEND_ENTRIES) {
        const toRemove = selfEntries.slice(0, selfEntries.length - MAX_APPEND_ENTRIES);
        for (const e of toRemove) delete data.entries[e.uid];
        await saveWorld(bookName, data);
    }
}

// ---------------------------------------------------------------------------
// 自定义摘要 API（OpenAI 兼容 /chat/completions）
// ---------------------------------------------------------------------------
async function callCustomApi(prompt, settings) {
    const endpoint = String(settings.apiEndpoint || '').trim();
    const key = String(settings.apiKey || '').trim();
    const model = String(settings.apiModel || '').trim() || 'gpt-4o-mini';
    if (!endpoint || !key) throw new Error('自定义 API 未配置完整（端点或 API Key 为空）');
    const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${key}`,
        },
        body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.2,
            stream: false,
        }),
    });
    if (!res.ok) {
        let detail = '';
        try { detail = JSON.stringify(await res.json()).slice(0, 200); } catch (_) { /* ignore */ }
        throw new Error(`自定义 API 请求失败: HTTP ${res.status} ${detail}`);
    }
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content ?? json?.choices?.[0]?.text ?? json?.content ?? '';
    if (typeof text !== 'string' || !text.trim()) throw new Error('自定义 API 返回为空');
    return text;
}

// ---------------------------------------------------------------------------
// 核心：生成摘要
// ---------------------------------------------------------------------------
async function doSummarize(manual = false) {
    const settings = getSettings();
    if (!settings.enabled && !manual) return;
    if (isSummarizing) {
        if (manual) notify('info', '正在生成摘要，请稍候…');
        return;
    }
    const c = getST();
    const chatNow = c?.chat || (typeof chat !== 'undefined' ? chat : null);
    if (!Array.isArray(chatNow) || chatNow.length === 0) {
        if (manual) notify('warning', '当前对话为空，无需总结。');
        return;
    }

    isSummarizing = true;
    try {
        const bookName = resolveBookName(settings);
        const dialogue = getRecentDialogue(settings.maxMessages);
        if (!dialogue) {
            if (manual) notify('warning', '没有可总结的对话内容。');
            return;
        }

        let oldSummary = '';
        if (settings.mode === 'rolling') {
            const data = await loadWorld(bookName);
            const entry = findEntryByComment(data, ROLLING_COMMENT);
            oldSummary = stripHtml(entry?.content || '');
        }

        const prompt = String(settings.summaryPrompt || DEFAULT_PROMPT)
            .replaceAll('{{old}}', oldSummary || '（无）')
            .replaceAll('{{dialogue}}', dialogue);

        notify('info', '正在后台生成记忆摘要…');
        let raw;
        if (settings.customApiEnabled) {
            raw = await callCustomApi(prompt, settings);
        } else {
            const generate = c && typeof c.generateQuietPrompt === 'function'
                ? c.generateQuietPrompt
                : (typeof generateQuietPrompt !== 'undefined' ? generateQuietPrompt : null);
            if (!generate) throw new Error('无法获取 generateQuietPrompt，请确认酒馆已就绪');
            raw = await generate({
                quietPrompt: prompt,
                quietToLoud: false,
                skipWIAN: true,
                removeReasoning: true,
            });
        }
        const summary = stripHtml(raw);
        if (!summary) {
            notify('error', '摘要生成失败：模型返回为空。');
            return;
        }

        if (settings.mode === 'append') await writeAppend(bookName, summary, settings);
        else await writeRolling(bookName, summary, settings);

        if (settings.autoBind) await bindWorldBookToChat(bookName);

        console.log('[AML] 摘要已写入世界书：', bookName, '\n', summary);
        notify('success', `记忆已更新 → 世界书「${bookName}」`);
    } catch (err) {
        console.error('[AML] 生成摘要时出错：', err);
        notify('error', `AML 出错：${err?.message || err}`);
    } finally {
        isSummarizing = false;
    }
}

// ---------------------------------------------------------------------------
// 事件：每 N 轮触发
// ---------------------------------------------------------------------------
async function onGenerationEnded() {
    const settings = getSettings();
    if (!settings.enabled || isSummarizing) return;
    const c = getST();
    if (!c || !c.chatMetadata) return;
    const meta = c.chatMetadata;

    if (meta[COUNT_KEY] == null && meta[LEGACY_COUNT_KEY] != null) {
        meta[COUNT_KEY] = meta[LEGACY_COUNT_KEY];
    }
    const count = (Number(meta[COUNT_KEY]) || 0) + 1;
    meta[COUNT_KEY] = count;

    if (count >= Math.max(1, settings.interval)) {
        meta[COUNT_KEY] = 0;
        if (typeof c.saveMetadata === 'function') await c.saveMetadata();
        else if (typeof c.saveMetadataDebounced === 'function') c.saveMetadataDebounced();
        await doSummarize(false);
    } else {
        if (typeof c.saveMetadata === 'function') await c.saveMetadata();
        else if (typeof c.saveMetadataDebounced === 'function') c.saveMetadataDebounced();
    }
}

// ---------------------------------------------------------------------------
// 斜杠命令（全部从 getContext 取，零 import）
// ---------------------------------------------------------------------------
function registerSlashCommands() {
    const c = getST();
    if (!c) return;
    const summarizeCallback = async () => {
        await doSummarize(true);
        return 'AML：已触发记忆总结。';
    };
    const statusCallback = async () => {
        const s = getSettings();
        const panelOK = (typeof jQuery !== 'undefined' && jQuery('#aml_settings').length > 0)
            || (typeof document !== 'undefined' && !!document.getElementById('aml_settings'));
        const text = `AML v${PLUGIN_VERSION} 已加载 ✅ | 面板: ${panelOK ? '已注入' : '未注入(重试中)'} | ${await bookStatusLine(s)} | 每 ${s.interval} 轮总结`;
        showDiag(text);
        return text;
    };
    // 诊断：暴露会话消息结构，定位"读不到对话内容"问题
    const debugCallback = async () => {
        const c = getST() || {};
        const list = Array.isArray(c.chat) ? c.chat : (typeof chat !== 'undefined' && Array.isArray(chat) ? chat : []);
        const head = list.slice(-3).map((m) => {
            if (!m || typeof m !== 'object') return String(m);
            const keys = Object.keys(m).join(',');
            const txt = extractMessageText(m);
            return `{字段:[${keys}] 文本:${txt ? txt.slice(0, 30) : '(空)'} is_user:${m.is_user} role:${m.role || '-'}}`;
        });
        const dialogueLen = getRecentDialogue(30).length;
        const meta = c.chatMetadata || {};
        const text = [
            `AML 诊断 v${PLUGIN_VERSION}`,
            `chat来源: ${Array.isArray(c.chat) ? 'getContext.chat' : (typeof chat !== 'undefined' ? '全局chat' : '无')}`,
            `消息条数: ${list.length}`,
            `可读文本总长: ${dialogueLen}`,
            `计数(${COUNT_KEY}): ${meta[COUNT_KEY] ?? 0}`,
            await bookStatusLine(getSettings()),
            `最近3条: ${head.join(' || ')}`,
        ].join('\n');
        showDiag(text);
        return text;
    };
    try {
        const Parser = c.SlashCommandParser || (typeof SlashCommandParser !== 'undefined' ? SlashCommandParser : null);
        const Cmd = c.SlashCommand || (typeof SlashCommand !== 'undefined' ? SlashCommand : null);
        if (Parser && Cmd && typeof Parser.addCommandObject === 'function' && typeof Cmd.fromProps === 'function') {
            Parser.addCommandObject(Cmd.fromProps({
                name: 'aml',
                aliases: ['summarize-now'],
                callback: summarizeCallback,
                helpString: 'AML：立即生成一次记忆摘要并写入记忆世界书。',
            }));
            Parser.addCommandObject(Cmd.fromProps({
                name: 'aml-status',
                aliases: ['am-status'],
                callback: statusCallback,
                helpString: 'AML：诊断插件加载与面板状态。',
            }));
            Parser.addCommandObject(Cmd.fromProps({
                name: 'aml-debug',
                callback: debugCallback,
                helpString: 'AML：诊断会话消息结构（排查读不到对话的问题）。',
            }));
        } else if (typeof c.registerSlashCommand === 'function') {
            c.registerSlashCommand('aml', summarizeCallback, 'AML：立即总结。');
            c.registerSlashCommand('aml-status', statusCallback, 'AML：诊断状态。');
            c.registerSlashCommand('aml-debug', debugCallback, 'AML：诊断会话结构。');
        }
    } catch (err) {
        console.warn('[AML] 斜杠命令注册失败（不影响自动总结）：', err);
    }
}

// ---------------------------------------------------------------------------
// 设置面板
// ---------------------------------------------------------------------------
function bindSetting($root, id, key, onChange) {
    const el = $root.find(`#aml_${id}`);
    const s = getSettings();
    if (el.attr('type') === 'checkbox') el.prop('checked', !!s[key]);
    else el.val(s[key]);
    el.off('change input').on('change input', () => {
        const val = el.attr('type') === 'checkbox' ? el.prop('checked') : el.val();
        s[key] = val;
        saveSettings();
        if (typeof onChange === 'function') onChange($root);
    });
}

function bindAllSettings($panel) {
    bindSetting($panel, 'enabled', 'enabled');
    bindSetting($panel, 'interval', 'interval');
    bindSetting($panel, 'worldBookName', 'worldBookName', refreshBookHint);
    bindSetting($panel, 'perChatBook', 'perChatBook', refreshBookHint);
    bindSetting($panel, 'autoBind', 'autoBind');
    bindSetting($panel, 'constant', 'constant');
    bindSetting($panel, 'maxMessages', 'maxMessages');
    bindSetting($panel, 'summaryPrompt', 'summaryPrompt');
    bindSetting($panel, 'mode', 'mode');
    bindSetting($panel, 'customApiEnabled', 'customApiEnabled');
    bindSetting($panel, 'apiEndpoint', 'apiEndpoint');
    bindSetting($panel, 'apiKey', 'apiKey');
    bindSetting($panel, 'apiModel', 'apiModel');
    $panel.find('#aml_summarize_now').off('click').on('click', async () => { await doSummarize(true); });
    $panel.find('#aml_show_diag').off('click').on('click', async () => {
        const c = getST() || {};
        const list = Array.isArray(c.chat) ? c.chat : (typeof chat !== 'undefined' && Array.isArray(chat) ? chat : []);
        const head = list.slice(-3).map((m) => {
            if (!m || typeof m !== 'object') return String(m);
            const keys = Object.keys(m).join(',');
            const txt = extractMessageText(m);
            return `{字段:[${keys}] 文本:${txt ? txt.slice(0, 30) : '(空)'} is_user:${m.is_user} role:${m.role || '-'}}`;
        });
        const dialogueLen = getRecentDialogue(30).length;
        const meta = c.chatMetadata || {};
        showDiag([
            `AML 诊断 v${PLUGIN_VERSION}`,
            `chat来源: ${Array.isArray(c.chat) ? 'getContext.chat' : (typeof chat !== 'undefined' ? '全局chat' : '无')}`,
            `消息条数: ${list.length}`,
            `可读文本总长: ${dialogueLen}`,
            `计数(${COUNT_KEY}): ${meta[COUNT_KEY] ?? 0}`,
            await bookStatusLine(getSettings()),
            `最近3条: ${head.join(' || ')}`,
        ].join('\n'));
    });
    refreshBookHint($panel);
}

function refreshBookHint($panel) {
    if (typeof jQuery === 'undefined') return;
    const $root = $panel || jQuery('#aml_settings');
    const el = $root.find('#aml_currentBook');
    if (el.length) el.text('当前会话世界书：' + resolveBookName(getSettings()));
}

function injectSettingsUI() {
    if (uiInjected) return;
    if (typeof jQuery === 'undefined') {
        console.warn('[AML] jQuery 不可用，跳过设置面板注入。');
        return;
    }
    const $ = jQuery;

    if ($('#aml_settings').length) {
        uiInjected = true;
        bindAllSettings($('#aml_settings'));
        return;
    }

    const selectors = ['#extensions_settings2', '#extensions_settings', '#extensions_menu'];
    let mount = null;
    for (const sel of selectors) {
        const $cand = $(sel);
        if ($cand.length) { mount = $cand.first(); break; }
    }
    if (!mount || !mount.length) {
        uiRetryCount++;
        if (uiRetryCount <= UI_MAX_RETRIES) {
            setTimeout(() => injectSettingsUI(), 1000);
        } else {
            console.error('[AML] 放弃注入设置面板：找不到挂载点。可用 /aml 手动触发。');
        }
        return;
    }

    const $panel = $(`
        <div id="aml_settings" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>🧠 AML 自动记忆世界书 v${PLUGIN_VERSION}</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="am-hint">每隔 N 轮对话，让 AI 在后台总结要点并写入记忆世界书（消耗额外 token）。</div>
                <label class="am-label"><input type="checkbox" id="aml_enabled"> 启用自动记忆</label>
                <label class="am-label">触发轮数：<input type="number" id="aml_interval" min="1" max="50" style="width:5em"></label>
                <label class="am-label"><input type="checkbox" id="aml_perChatBook"> 每个会话独立世界书（推荐，互不串记忆）</label>
                <label class="am-label">世界书前缀：<input type="text" id="aml_worldBookName"></label>
                <div class="am-hint" id="aml_currentBook">当前会话世界书：—</div>
                <label class="am-label">记忆模式：
                    <select id="aml_mode">
                        <option value="rolling">滚动摘要（单条，持续更新，推荐）</option>
                        <option value="append">追加条目（每条独立，最多 ${MAX_APPEND_ENTRIES} 条）</option>
                    </select>
                </label>
                <label class="am-label"><input type="checkbox" id="aml_autoBind"> 自动绑定到当前聊天（确保记忆生效）</label>
                <label class="am-label"><input type="checkbox" id="aml_constant"> 常驻注入 constant（每条都带入，推荐开启）</label>
                <label class="am-label">每次取样消息数：<input type="number" id="aml_maxMessages" min="1" max="200" style="width:5em"></label>
                <label class="am-label">摘要提示词：<textarea id="aml_summaryPrompt" rows="9" class="am-textarea"></textarea></label>
                <div class="am-hint" style="margin-top:8px">摘要 API（可选）：开启后总结走你自己的 API，不消耗酒馆主 API；Key 仅保存在本地酒馆设置里。</div>
                <label class="am-label"><input type="checkbox" id="aml_customApiEnabled"> 使用自定义 API 生成摘要</label>
                <label class="am-label">API 端点：<input type="text" id="aml_apiEndpoint" placeholder="https://api.openai.com/v1/chat/completions"></label>
                <label class="am-label">API Key：<input type="password" id="aml_apiKey" placeholder="sk-..."></label>
                <label class="am-label">模型名：<input type="text" id="aml_apiModel" placeholder="gpt-4o-mini"></label>
                <div class="am-actions">
                    <button id="aml_summarize_now" class="menu_button">立即总结一次</button>
                    <button id="aml_show_diag" class="menu_button">查看诊断</button>
                    <span class="am-hint">或输入斜杠命令 /aml-debug</span>
                </div>
                <div class="am-hint" style="margin-top:8px">诊断输出（会显示在这里，不用找弹窗）：</div>
                <pre id="aml_diag" class="am-diag">尚未运行诊断。点上方「查看诊断」或输入 /aml-debug。</pre>
            </div>
        </div>`);

    mount.append($panel);
    bindAllSettings($panel);
    uiInjected = true;
    uiRetryCount = 0;
    console.log('[AML] 设置面板已加载。');
}

// ---------------------------------------------------------------------------
// 初始化（零 import，纯全局）
// ---------------------------------------------------------------------------
function init() {
    if (initDone) return;
    const c = getST();
    if (!c || !c.eventSource) {
        setTimeout(init, 800);   // 酒馆尚未就绪，稍后重试
        return;
    }
    initDone = true;
    getSettings();
    c.eventSource.on(c.eventTypes.GENERATION_ENDED, onGenerationEnded);
    registerSlashCommands();
    injectSettingsUI();
    console.log(`[AML] v${PLUGIN_VERSION} 已加载：每 ${getSettings().interval} 轮总结一次，当前会话世界书「${resolveBookName(getSettings())}」。`);
}

// 多个时机尝试初始化，取先成功者
setTimeout(init, 300);
setTimeout(init, 1500);
if (typeof window !== 'undefined') {
    window.addEventListener('load', () => setTimeout(init, 300));
}
