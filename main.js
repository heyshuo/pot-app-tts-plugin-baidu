// Pot 用 eval 加载这个文件，所以不能写 import / export，
// 对外只留一个 tts()。返回值必须是 0-255 的普通数字数组，
// Pot 播放的时候直接 new Uint8Array(返回值) 丢给解码器。

const TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
const TTS_URL = "https://tsn.baidu.com/text2audio";
const DEFAULT_TIMEOUT_SECONDS = 15;

// 基础音库只有度小美、度小宇、度逍遥、度丫丫这四位，
// 百度给它们的音量上限是 9，精品和臻品才是 15。
// 数字填超了百度不会自动截断，直接甩一个 err_no 501 回来，所以这边得自己按住。
const BASIC_VOICE_IDS = [0, 1, 3, 4];
const BASIC_VOLUME_MAX = 9;
const FULL_VOLUME_MAX = 15;

// 这几个错误码是百度在说「你这个 token 我不认」，
// 换一个 token 重试才有意义，别的错误码重试纯属浪费请求。
const TOKEN_INVALID_ERRNOS = [110, 111, 502];

let accessTokenCache = {
    apiKey: "",
    secretKey: "",
    token: "",
    expiresAt: 0,
};

// Pot 的下拉框传回来的是字符串，这里统一转成整数。
// 空着、填了小数、超出范围的都算没填好，给默认值兜住。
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

// 音量单独来一套。用户主动挑了大音量，说明他就是想听响点，
// 这时候悄悄改回 5 不合适，顶到当前音库支持的上限才对。
// 只有压根不是数字的时候才退回默认值。
function readVolume(value, volumeMax) {
    if (value === undefined || value === null || String(value).trim() === "") {
        return 5;
    }

    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || !Number.isInteger(numberValue)) {
        return 5;
    }
    if (numberValue < 0) {
        return 0;
    }
    if (numberValue > volumeMax) {
        return volumeMax;
    }
    return numberValue;
}

// 百度还能吐 pcm（aue 填 4 或 5），但 pcm 没有文件头。
// Pot 那边的解码器解不出这种裸数据，也不会报错，用户看到的就是按了没声音。
// 所以只放行 mp3（3）和 wav（6），其它一律按 mp3 处理。
function readAudioFormat(value) {
    const audioFormat = readNumber(value, 3, 3, 6);
    if (audioFormat === 3 || audioFormat === 6) {
        return audioFormat;
    }
    return 3;
}

// 配置里可能塞进来 null、数字之类的东西，统一洗成去掉首尾空白的字符串。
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

    // 发音人编号上千个都算合法，范围没法卡死。
    // 但基础音库那几个编号决定了音量上限，得先把它读出来。
    const per = readNumber(rawConfig.per, 0, 0, Number.MAX_SAFE_INTEGER);
    const volumeMax = BASIC_VOICE_IDS.includes(per) ? BASIC_VOLUME_MAX : FULL_VOLUME_MAX;

    return {
        apiKey,
        secretKey,
        per,
        spd: readNumber(rawConfig.spd, 5, 0, 15),
        pit: readNumber(rawConfig.pit, 5, 0, 15),
        vol: readVolume(rawConfig.vol, volumeMax),
        aue: readAudioFormat(rawConfig.aue),
        timeout: readNumber(rawConfig.timeout, DEFAULT_TIMEOUT_SECONDS, 1, 300),
    };
}

// 网络和表单这两样能力是 Pot 从 utils 里递进来的。
// 缺了就干不了活，早点说清楚，比接到半路才发现好。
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

// 新的 Tauri 响应对象带 ok 字段，老的没有，只能退回去看状态码。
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

// 上报的错误文字里可能整条 URL 都在，连着 client_id 和 client_secret。
// 给人看之前先抹掉，顺便压掉换行、砍到一个屏幕放得下的长度。
function sanitizeErrorDetail(message) {
    const cleaned = String(message)
        .replace(/https?:\/\/\S+/gi, "<地址已隐藏>")
        .replace(/\b(client_secret|client_id|access_token|tok)=[^&\s]*/gi, "$1=<已隐藏>")
        .replace(/\s+/g, " ")
        .trim();
    return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
}

// 超时和别的网络故障，能给的出路不一样，分开说。
// 其余情况把清洗过的原因带上，至少让人知道是超时、DNS 还是证书的问题。
function describeNetworkFailure(error) {
    const message = getErrorMessage(error);
    const lowerMessage = message.toLowerCase();
    if (lowerMessage.includes("timeout") || lowerMessage.includes("timed out")) {
        return "请求超时，请检查网络或到插件配置中调大超时时间";
    }

    const detail = sanitizeErrorDetail(message);
    if (detail.length === 0) {
        return "网络请求失败，请检查网络连接后重试";
    }
    return `网络请求失败（${detail}），请检查网络连接后重试`;
}

// 密钥填错的时候，百度回的是 error 字段，不是语音合成那套 err_no。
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

// 内部要靠错误类型判断该不该重试，字符串带不了属性，所以包成 Error。
// userFacing 表示这句话本来就是写给用户看的，出口处不用再套一层前缀。
function createFailure(message, detail) {
    const failure = new Error(message);
    failure.userFacing = true;
    if (detail) {
        Object.assign(failure, detail);
    }
    return failure;
}

function isTokenInvalidError(error) {
    return error instanceof Error
        && error.userFacing === true
        && TOKEN_INVALID_ERRNOS.includes(Number(error.errNo));
}

// token 只在成功时写进缓存，失败路径必须主动清，
// 不然拿着一个已经被百度判死的 token 会一直错下去。
function resetAccessTokenCache() {
    accessTokenCache = {
        apiKey: "",
        secretKey: "",
        token: "",
        expiresAt: 0,
    };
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

    // 百度说 token 活一小时，但卡在最后一分钟去用很容易踩到边。
    // 提前五分钟当它过期，重新取一次比失败重试划算。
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

// 百度要一个设备标识做统计，随便给个不重样的串就行，长度卡在 60 以内。
function createCuid() {
    const timePart = Date.now().toString(36);
    const randomPart = Math.random().toString(36).slice(2, 12);
    return `pot-baidu-tts-${timePart}-${randomPart}`.slice(0, 60);
}

// 不管 Tauri 递过来的是数组、ArrayBuffer 还是别的视图对象，
// 一律转成普通数字数组再交出去，Pot 那边只认这个。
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

// 合成失败的时候百度回的是 JSON，可 responseType=3 会把它也当成字节，
// 所以得先按 UTF-8 解出来，才知道手里拿的是音频还是一段报错。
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

// sn 是百度那边的请求流水号，用户找客服对账时用得上，所以留在提示里。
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
    // 501 十有八九是基础音库配了 10 以上的音量，直接把话说透省一轮来回。
    const parameterHint = errorNumber === 501
        ? "。常见原因：基础音库（度小美/度小宇/度逍遥/度丫丫）的音量只支持 0-9，请调低音量或改用精品/臻品发音人。"
        : "";
    return `语音合成失败：${description}（err_no: ${data.err_no}；sn: ${serialNumber}）${parameterHint}`;
}

// 百度按 GBK 记长度，中文两字节、ASCII 一字节，到 1024 就别发了。
function estimateGbkByteLength(text) {
    let byteLength = 0;
    for (const character of text) {
        byteLength += character.codePointAt(0) <= 127 ? 1 : 2;
    }
    return byteLength;
}

async function requestTts(text, accessToken, config, runtime) {
    // tex 这里手动编码一次是有意为之。Tauri 的 Body.form() 还会再编一次，
    // 百度那边解两次正好对上。多编一次中文会变成逐字念，一次不编 + / % 会被解坏。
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

    // 音频和报错在 responseType=3 下都是字节，先当成报错试一把。
    const audioBytes = toByteArray(response.data);
    const ttsError = parseTtsError(audioBytes);
    if (ttsError) {
        throw createFailure(describeTtsError(ttsError), {
            errNo: Number(ttsError.err_no),
        });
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

        try {
            return await requestTts(inputText, accessToken, config, runtime);
        } catch (error) {
            // 百度明确说 token 不行，就丢掉缓存换一个再试一遍。
            // 只给一次机会，密钥本来就不对的话再试多少遍也是白搭。
            if (!isTokenInvalidError(error)) {
                throw error;
            }
            resetAccessTokenCache();
            const freshToken = await fetchAccessToken(config, runtime.tauriFetch);
            return await requestTts(inputText, freshToken, config, runtime);
        }
    } catch (error) {
        // Pot 只显示字符串，Error 对象扔过去它是不认的。
        // 自己写好的提示已经带了语气和出路，原样交出去就行。
        if (typeof error === "string") {
            throw error;
        }
        if (error instanceof Error && error.userFacing) {
            throw error.message;
        }
        throw `百度语音合成失败：${getErrorMessage(error)}`;
    }
}
