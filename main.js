const TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
const TTS_URL = "https://tsn.baidu.com/text2audio";
const DEFAULT_TIMEOUT_SECONDS = 15;

// 基础音库音量上限 9，超出百度报 err_no 501
const BASIC_VOICE_IDS = [0, 1, 3, 4];
const BASIC_VOLUME_MAX = 9;
const FULL_VOLUME_MAX = 15;

let accessTokenCache = {
    apiKey: "",
    secretKey: "",
    token: "",
    expiresAt: 0,
};

// Pot 下拉框传回字符串，统一转整数；非法或越界退回默认值
function readNumber(value, defaultValue, minimum, maximum) {
    if (value === undefined || value === null || String(value).trim() === "") {
        return defaultValue;
    }

    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) {
        return defaultValue;
    }
    if (numberValue < minimum || numberValue > maximum) {
        return defaultValue;
    }
    return numberValue;
}

// pcm（4/5）无文件头，Pot 解码无声且不报错，只放行 mp3（3）和 wav（6）
function readAudioFormat(value) {
    const audioFormat = readNumber(value, 3, 3, 6);
    if (audioFormat === 3 || audioFormat === 6) {
        return audioFormat;
    }
    return 3;
}

function readText(value) {
    if (value === undefined || value === null) {
        return "";
    }
    return String(value).trim();
}

function readConfig(options) {
    const rawConfig = options && options.config && typeof options.config === "object"
        ? options.config
        : {};
    const apiKey = readText(rawConfig.apiKey);
    const secretKey = readText(rawConfig.secretKey);

    if (apiKey.length === 0) {
        throw "未填写 API Key，请到插件配置里填写";
    }
    if (secretKey.length === 0) {
        throw "未填写 Secret Key，请到插件配置里填写";
    }

    const per = readNumber(rawConfig.per, 0, 0, Number.MAX_SAFE_INTEGER);
    const volumeMax = BASIC_VOICE_IDS.includes(per) ? BASIC_VOLUME_MAX : FULL_VOLUME_MAX;

    return {
        apiKey,
        secretKey,
        per,
        spd: readNumber(rawConfig.spd, 5, 0, 15),
        pit: readNumber(rawConfig.pit, 5, 0, 15),
        vol: readNumber(rawConfig.vol, 5, 0, volumeMax),
        aue: readAudioFormat(rawConfig.aue),
        timeout: readNumber(rawConfig.timeout, DEFAULT_TIMEOUT_SECONDS, 1, 300),
    };
}

function readRuntime(options) {
    const runtimeUtils = options && options.utils && typeof options.utils === "object"
        ? options.utils
        : {};
    const tauriFetch = runtimeUtils.tauriFetch;
    const bodyFactory = runtimeUtils.http && runtimeUtils.http.Body;

    if (typeof tauriFetch !== "function") {
        throw "插件运行环境缺少网络请求能力，请更新 Pot 后重试";
    }
    if (!bodyFactory || typeof bodyFactory.form !== "function") {
        throw "插件运行环境缺少表单请求能力，请更新 Pot 后重试";
    }

    return {tauriFetch, bodyFactory};
}

// 优先用 response.ok，旧版 Tauri 无此字段则看 status
function isSuccessfulResponse(response) {
    if (!response || typeof response !== "object") {
        return false;
    }
    if (typeof response.ok === "boolean") {
        return response.ok;
    }

    const status = Number(response.status);
    return status >= 200 && status < 300;
}

function getErrorMessage(error) {
    if (error instanceof Error && error.message) {
        return error.message;
    }
    if (error === undefined || error === null) {
        return "未知错误";
    }
    return String(error);
}

// Tauri 超时 reject 的错误文字含 timeout，据此区分提示
function describeNetworkFailure(error) {
    const message = getErrorMessage(error);
    const lowerMessage = message.toLowerCase();
    if (lowerMessage.includes("timeout") || lowerMessage.includes("timed out")) {
        return "请求超时，请检查网络或到插件配置中调大超时时间";
    }
    return "网络请求失败，请检查网络连接后重试";
}

// 密钥错误时百度返回 {"error": "invalid_client", ...}
function isCredentialError(data) {
    if (!data || typeof data !== "object") {
        return false;
    }

    const errorCode = String(data.error || "").toLowerCase();
    const description = String(data.error_description || "").toLowerCase();
    return errorCode === "invalid_client"
        || errorCode === "invalid_client_credentials"
        || description.includes("unknown client id")
        || description.includes("client secret");
}

async function fetchAccessToken(config, tauriFetch) {
    const now = Date.now();
    const cacheMatches = accessTokenCache.apiKey === config.apiKey
        && accessTokenCache.secretKey === config.secretKey;
    if (cacheMatches && accessTokenCache.token && now < accessTokenCache.expiresAt) {
        return accessTokenCache.token;
    }

    let response;
    try {
        response = await tauriFetch(TOKEN_URL, {
            method: "POST",
            query: {
                grant_type: "client_credentials",
                client_id: config.apiKey,
                client_secret: config.secretKey,
            },
            timeout: config.timeout,
            responseType: 1,
        });
    } catch (error) {
        throw describeNetworkFailure(error);
    }

    const data = response && response.data && typeof response.data === "object"
        ? response.data
        : {};
    if (isCredentialError(data)) {
        throw "API Key / Secret Key 不正确，请到插件配置里检查后重试";
    }
    if (!isSuccessfulResponse(response)) {
        const status = response && response.status !== undefined ? response.status : "未知";
        throw `获取 access_token 的网络请求失败（HTTP 状态码：${status}）`;
    }
    if (data.error) {
        const detail = data.error_description || data.error;
        throw `获取 access_token 失败：${detail}`;
    }
    if (typeof data.access_token !== "string" || data.access_token.length === 0) {
        throw "获取 access_token 失败：响应中没有 access_token";
    }

    // 提前五分钟过期，避免请求时 token 刚好失效
    const expiresIn = Number(data.expires_in);
    const validSeconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
    accessTokenCache = {
        apiKey: config.apiKey,
        secretKey: config.secretKey,
        token: data.access_token,
        expiresAt: now + Math.max(validSeconds - 300, 0) * 1000,
    };
    return accessTokenCache.token;
}

// 百度设备标识，用于统计，60 字符以内随机串
function createCuid() {
    const timePart = Date.now().toString(36);
    const randomPart = Math.random().toString(36).slice(2, 12);
    return `pot-baidu-tts-${timePart}-${randomPart}`.slice(0, 60);
}

// Pot 播放时 new Uint8Array(返回值).buffer，必须返回 0-255 数字数组
function toByteArray(data) {
    if (Array.isArray(data)) {
        return Array.from(Uint8Array.from(data));
    }
    if (data instanceof ArrayBuffer) {
        return Array.from(new Uint8Array(data));
    }
    if (ArrayBuffer.isView(data)) {
        return Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    if (typeof data === "string") {
        return Array.from(new TextEncoder().encode(data));
    }
    throw "语音合成失败：接口没有返回可识别的音频数据";
}

function decodeUtf8(bytes) {
    return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
}

// 合成失败时百度返回 JSON 错误（responseType=3 下也是字节），需先解码
function parseTtsError(bytes) {
    const responseText = decodeUtf8(bytes).trim();
    if (!responseText.startsWith("{")) {
        return null;
    }

    try {
        const data = JSON.parse(responseText);
        if (data && typeof data === "object" && data.err_no !== undefined) {
            return data;
        }
    } catch (error) {
        return null;
    }
    return null;
}

// sn 是百度请求流水号，排查问题时会用到
function describeTtsError(data) {
    const errorNumber = Number(data.err_no);
    const errorDescriptions = {
        6: "当前账号没有语音合成权限",
        13: "请求频率超过 QPS 限制",
        15: "请求并发数超过限制",
        16: "文本字数超过接口限制",
        18: "语音合成集群并发数超过限制",
        500: "输入内容不受支持或请求超时",
        501: "输入参数不正确",
        502: "access_token 验证失败、已过期或调用额度已用尽",
        503: "合成服务处理失败，文本中可能含有非 GBK 字符",
        513: "文本中含有接口不支持的特殊符号",
    };
    const description = errorDescriptions[errorNumber]
        || data.err_msg
        || "百度语音合成接口返回未知错误";
    const serialNumber = data.sn === undefined || data.sn === null || data.sn === ""
        ? "未提供"
        : String(data.sn);
    // 501 大多是基础音库音量超限
    const parameterHint = errorNumber === 501
        ? "。常见原因：基础音库（度小美/度小宇/度逍遥/度丫丫）的音量只支持 0-9，请调低音量或改用精品/臻品发音人。"
        : "";
    return `语音合成失败：${description}（err_no: ${data.err_no}；sn: ${serialNumber}）${parameterHint}`;
}

// GBK 编码字节估算：ASCII 1 字节，其余 2 字节，百度限制 < 1024
function estimateGbkByteLength(text) {
    let byteLength = 0;
    for (const character of text) {
        byteLength += character.codePointAt(0) <= 127 ? 1 : 2;
    }
    return byteLength;
}

async function requestTts(text, accessToken, config, runtime) {
    // tex 手动编码一次：Tauri 表单自动再编一次，百度解两次正好。编两次中文被逐字念，不编 +/% 被解坏
    const formBody = runtime.bodyFactory.form({
        tex: encodeURIComponent(text),
        tok: accessToken,
        cuid: createCuid(),
        ctp: "1",
        lan: "zh",
        spd: String(config.spd),
        pit: String(config.pit),
        vol: String(config.vol),
        per: String(config.per),
        aue: String(config.aue),
    });

    let response;
    try {
        response = await runtime.tauriFetch(TTS_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
            },
            body: formBody,
            timeout: config.timeout,
            responseType: 3,
        });
    } catch (error) {
        throw describeNetworkFailure(error);
    }

    if (!isSuccessfulResponse(response)) {
        const status = response && response.status !== undefined ? response.status : "未知";
        throw `语音合成请求失败（HTTP 状态码：${status}）`;
    }

    // 音频和报错都是字节，先试报错解析
    const audioBytes = toByteArray(response.data);
    const ttsError = parseTtsError(audioBytes);
    if (ttsError) {
        throw describeTtsError(ttsError);
    }
    if (audioBytes.length === 0) {
        throw "语音合成失败：接口返回了空音频";
    }
    return audioBytes;
}

async function tts(text, lang, options = {}) {
    try {
        const inputText = text === undefined || text === null ? "" : String(text);
        if (inputText.trim().length === 0) {
            throw "待合成文本为空";
        }

        const estimatedLength = estimateGbkByteLength(inputText);
        if (estimatedLength >= 1024) {
            throw `待合成文本过长：估算的 GBK 编码长度为 ${estimatedLength} 字节，必须小于 1024 字节，请缩短文本后重试`;
        }

        const config = readConfig(options);
        const runtime = readRuntime(options);
        const accessToken = await fetchAccessToken(config, runtime.tauriFetch);
        return await requestTts(inputText, accessToken, config, runtime);
    } catch (error) {
        // 字符串透传，其他包一层
        if (typeof error === "string") {
            throw error;
        }
        throw `百度语音合成失败：${getErrorMessage(error)}`;
    }
}
