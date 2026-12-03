/* Universal Cloud AI gateway supporting BYOK (OpenRouter, Aliyun Bailian public & workspace,
   Google Gemini official, OpenAI official, and custom OpenAI-compatible relays) plus server keys.
   User API keys are ephemeral per request and never written to SQLite, sync snapshots, or backups. */
const sharp = require('sharp');
const control = require('../ai-control');
const { decodeImage } = require('../state');
const { inspectImage } = require('./local-gateway');
const { parseJson } = require('./openrouter');
const { QC_PROMPT, garmentInspectPrompt, flatImagePrompt, tryonPrompt, recommendPrompt } = require('./prompts');
const config = require('./config');

const PROVIDERS = {
  dashscope: {
    label: '阿里云百炼',
    chatUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    modelsUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    imageEditUrl: `${config.DASHSCOPE_API_BASE}/api/v1/services/aigc/multimodal-generation/generation`,
    visionModel: 'qwen3.6-flash',
    imageModel: 'qwen-image-3.0',
    recommendModel: 'qwen3.6-flash',
  },
  openrouter: {
    label: 'OpenRouter',
    chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    visionModel: config.MODELS.qc,
    imageModel: config.MODELS.tryon,
    recommendModel: config.MODELS.recommend,
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    visionModel: 'gemini-2.5-flash',
    imageModel: 'gemini-2.5-flash-image',
    recommendModel: 'gemini-2.5-flash',
  },
  openai: {
    label: 'OpenAI 官方',
    chatUrl: 'https://api.openai.com/v1/chat/completions',
    modelsUrl: 'https://api.openai.com/v1/models',
    imageEditUrl: 'https://api.openai.com/v1/images/edits',
    visionModel: 'gpt-4o-mini',
    imageModel: 'gpt-image-1',
    recommendModel: 'gpt-4o-mini',
  },
  openai_compat: {
    label: '自定义中转 / 兼容',
    visionModel: 'gpt-4o-mini',
    imageModel: 'gpt-image-1',
    recommendModel: 'gpt-4o-mini',
  },
};

const REMOVEBG_URL = 'https://api.remove.bg/v1.0/removebg';
const PRIVATE_HOST_RE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?)/i;

function validateCustomBase(raw) {
  if (!raw) throw control.fail('自定义兼容服务必须填写 HTTPS 接口地址', 400);
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u;
  try { u = new URL(withProto); } catch { throw control.fail('自定义 AI 接口地址格式无效', 400); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw control.fail('自定义 AI 接口仅支持不带凭据和参数的 HTTPS 地址', 400);
  }
  if (PRIVATE_HOST_RE.test(u.hostname)) {
    throw control.fail('自定义 AI 接口禁止指向本机或内网地址', 400);
  }
  return u.href.replace(/\/+$/, '');
}

function validateDashScopeBase(raw) {
  if (!raw) return '';
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u;
  try { u = new URL(withProto); } catch { throw control.fail('百炼专属域名格式无效', 400); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw control.fail('百炼专属域名仅支持不带凭据和参数的 HTTPS 地址', 400);
  }
  if (PRIVATE_HOST_RE.test(u.hostname)) {
    throw control.fail('百炼专属域名禁止指向本机或内网地址', 400);
  }
  return u.origin;
}

function cleanHeader(headers, name, max = 300) {
  if (!headers) return '';
  const low = name.toLowerCase();
  let raw = headers[low] ?? headers[name];
  if (raw === undefined) {
    const k = Object.keys(headers).find((h) => h.toLowerCase() === low);
    if (k) raw = headers[k];
  }
  if (typeof raw !== 'string') return '';
  const v = raw.trim();
  if (!v || v.length > max || /[\r\n]/.test(v)) return '';
  return v;
}

function parseByok(headers) {
  if (!headers) return null;
  const apiKey = cleanHeader(headers, 'x-ai-api-key', 400);
  const cutoutKey = cleanHeader(headers, 'x-ai-cutout-key', 400);
  if (!apiKey && !cutoutKey) return null;
  const provider = cleanHeader(headers, 'x-ai-provider', 40) || 'openrouter';
  if (!PROVIDERS[provider]) throw control.fail('不支持的云端 AI 服务商', 400);
  const rawBase = cleanHeader(headers, 'x-ai-base-url', 300);
  const baseUrl = provider === 'openai_compat'
    ? validateCustomBase(rawBase)
    : (provider === 'dashscope' ? validateDashScopeBase(rawBase) : '');
  const visionModel = cleanHeader(headers, 'x-ai-vision-model', 120) || PROVIDERS[provider].visionModel;
  const imageModel = cleanHeader(headers, 'x-ai-image-model', 120) || PROVIDERS[provider].imageModel;
  const recommendModel = cleanHeader(headers, 'x-ai-recommend-model', 120) || visionModel || PROVIDERS[provider].recommendModel;
  return {
    source: 'byok',
    provider,
    apiKey,
    cutoutKey,
    baseUrl,
    visionModel,
    imageModel,
    recommendModel,
    version: `cloud-${provider}-v1`,
  };
}

function serverCloudConfig() {
  const orKey = process.env.OPENROUTER_API_KEY || '';
  const dsKey = process.env.DASHSCOPE_API_KEY || '';
  if (!orKey && !dsKey) return null;
  const provider = orKey ? 'openrouter' : 'dashscope';
  return {
    source: 'server',
    provider,
    apiKey: orKey || dsKey,
    dashscopeKey: dsKey,
    cutoutKey: process.env.REMOVEBG_API_KEY || '',
    baseUrl: '',
    visionModel: PROVIDERS[provider].visionModel,
    imageModel: PROVIDERS[provider].imageModel,
    recommendModel: PROVIDERS[provider].recommendModel,
    version: `cloud-${provider}-v1`,
  };
}

function budgetReady(cfg) {
  if (!cfg) return false;
  if (cfg.source === 'byok') return true;
  const maxKey = cfg.provider === 'dashscope' ? 'AI_MAX_DASHSCOPE_MICRO_USD' : 'AI_MAX_OPENROUTER_MICRO_USD';
  try {
    return !!(control.integer('AI_GLOBAL_DAILY_MICRO_USD') && control.integer('AI_USER_DAILY_MICRO_USD') && control.integer(maxKey));
  } catch {
    return false;
  }
}

function resolve(byok) {
  if (byok) return byok;
  const srv = serverCloudConfig();
  return srv && budgetReady(srv) ? srv : null;
}

function ready(kind, byok) {
  const cfg = resolve(byok);
  if (!cfg) throw control.fail('云端 AI 尚未配置，请在设置中填写 API Key', 503, 'AI_UNAVAILABLE');
  if (kind === 'CUTOUT' && !cfg.apiKey && !cfg.cutoutKey) {
    throw control.fail('请先填写云端 API Key 或专业抠图 Key', 503, 'AI_UNAVAILABLE');
  }
  if (kind !== 'CUTOUT' && !cfg.apiKey) {
    throw control.fail('请先填写云端 API Key', 503, 'AI_UNAVAILABLE');
  }
  if (!control.integer('QUOTA_' + kind + '_PER_DAY', { INSPECT: 30, CUTOUT: 20, TRYON: 20, RECOMMEND: 50 }[kind] || 20)) {
    throw control.fail('此 AI 能力已关闭', 503, 'AI_UNAVAILABLE');
  }
  return cfg;
}

function capabilities(byok) {
  const kinds = ['INSPECT', 'CUTOUT', 'TRYON', 'RECOMMEND'];
  return Object.fromEntries(kinds.map((kind) => {
    try {
      const cfg = ready(kind, byok);
      return [kind, { available: true, mode: cfg.source, provider: cfg.provider, connectionVerified: false }];
    } catch (e) {
      return [kind, { available: false, reason: e.message, code: e.code || 'AI_UNAVAILABLE', connectionVerified: false }];
    }
  }));
}

function dashscopeOrigin(cfg) {
  return cfg.baseUrl || config.DASHSCOPE_API_BASE || 'https://dashscope.aliyuncs.com';
}

function compatRoot(cfg) {
  const b = cfg.baseUrl.replace(/\/chat\/completions$/i, '');
  return b.replace(/\/+$/, '');
}

function chatEndpoint(cfg) {
  if (cfg.provider === 'openai_compat') {
    return cfg.baseUrl.endsWith('/chat/completions') ? cfg.baseUrl : `${compatRoot(cfg)}/chat/completions`;
  }
  if (cfg.provider === 'dashscope') return `${dashscopeOrigin(cfg)}/compatible-mode/v1/chat/completions`;
  return PROVIDERS[cfg.provider].chatUrl;
}

function modelsEndpoint(cfg) {
  if (cfg.provider === 'openai_compat') return `${compatRoot(cfg)}/models`;
  if (cfg.provider === 'dashscope') return `${dashscopeOrigin(cfg)}/compatible-mode/v1/models`;
  if (cfg.provider === 'gemini') return `${PROVIDERS.gemini.baseUrl}/models?key=${encodeURIComponent(cfg.apiKey)}`;
  return PROVIDERS[cfg.provider].modelsUrl;
}

function imageEditEndpoint(cfg) {
  if (cfg.provider === 'openai') return PROVIDERS.openai.imageEditUrl;
  if (cfg.provider === 'openai_compat') return `${compatRoot(cfg)}/images/edits`;
  return null;
}

function authHeaders(cfg) {
  return {
    Authorization: `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json',
    ...(cfg.provider === 'openrouter' ? { 'HTTP-Referer': 'http://localhost:8394', 'X-Title': 'yixianzhi' } : {}),
  };
}

function pickRecommendedModels(modelIds) {
  const ids = (modelIds || []).map(String);
  const visionPrefs = ['qwen3.6-flash', 'qwen3-vl-plus', 'qwen-vl-plus', 'qwen-vl-max', 'gemini-2.5-flash', 'gpt-4o-mini'];
  const imagePrefs = ['qwen-image-3.0', 'qwen-image-2.0', 'qwen-image-edit', 'qwen-image-3.0-pro', 'gemini-2.5-flash-image', 'google/gemini-3.1-flash-image', 'gpt-image-1'];
  const findBest = (prefs, fallbackRe) =>
    prefs.find((p) => ids.includes(p)) || ids.find((id) => fallbackRe.test(id)) || null;
  return {
    visionModel: findBest(visionPrefs, /(qwen3?\.\d+-flash|qwen.*vl|gemini.*flash|gpt-4o)/i),
    imageModel: findBest(imagePrefs, /(qwen-image|gemini.*image|gpt-image|wan.*image)/i),
  };
}

async function fetchImageUrlToDataUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw control.fail('模型返回了无效的图片地址', 502); }
  if (u.protocol !== 'https:' || PRIVATE_HOST_RE.test(u.hostname)) {
    throw control.fail('拒绝下载非公网 HTTPS 图片地址', 502);
  }
  const imgResp = await control.boundedResponse(await fetch(u.href, { redirect: 'error', signal: AbortSignal.timeout(30000) }), 8 * 1024 * 1024);
  if (!imgResp.ok) throw control.fail('下载云端生成图片失败', 502);
  const arr = Buffer.from(await imgResp.arrayBuffer());
  const mime = (imgResp.headers.get('content-type') || 'image/png').split(';')[0];
  return `data:${mime};base64,${arr.toString('base64')}`;
}

async function extractImageFromChatChoice(msg) {
  if (!msg) return null;
  let candidate = msg.images?.[0]?.image_url?.url || null;
  if (!candidate && Array.isArray(msg.content)) {
    const part = msg.content.find((p) => (p?.type === 'image_url' && p.image_url?.url) || p?.inline_data?.data);
    if (part?.image_url?.url) candidate = part.image_url.url;
    else if (part?.inline_data?.data) candidate = `data:${part.inline_data.mime_type || 'image/png'};base64,${part.inline_data.data}`;
  }
  if (!candidate && typeof msg.content === 'string') {
    const dataMatch = msg.content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
    if (dataMatch) candidate = dataMatch[0];
    else {
      const mdMatch = msg.content.match(/!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/);
      if (mdMatch) candidate = mdMatch[1];
    }
  }
  if (!candidate) return null;
  if (candidate.startsWith('data:')) return candidate;
  if (candidate.startsWith('https://')) return fetchImageUrlToDataUrl(candidate);
  return null;
}

/* Remove solid/near-white studio background using border-seeded flood fill
   so internal white patterns/logos on clothing remain intact. */
async function removeWhiteBackground(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const total = width * height;
  const out = Buffer.from(data);
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;

  const isBg = (idx) => {
    const p = idx * 4;
    const r = out[p], g = out[p + 1], b = out[p + 2], a = out[p + 3];
    if (a < 20) return true;
    const min = Math.min(r, g, b), max = Math.max(r, g, b);
    return min >= 232 && (max - min) <= 22;
  };
  const enqueue = (x, y) => {
    const idx = y * width + x;
    if (visited[idx] || !isBg(idx)) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let x = 0; x < width; x++) { enqueue(x, 0); enqueue(x, height - 1); }
  for (let y = 1; y < height - 1; y++) { enqueue(0, y); enqueue(width - 1, y); }

  let cleared = 0;
  while (head < tail) {
    const idx = queue[head++];
    out[idx * 4 + 3] = 0;
    cleared++;
    const x = idx % width, y = (idx - x) / width;
    if (x > 0) enqueue(x - 1, y);
    if (x + 1 < width) enqueue(x + 1, y);
    if (y > 0) enqueue(x, y - 1);
    if (y + 1 < height) enqueue(x, y + 1);
  }

  if (cleared > 0 && cleared < total) {
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        if (visited[idx]) continue;
        if (visited[idx - 1] || visited[idx + 1] || visited[idx - width] || visited[idx + width]) {
          const p = idx * 4;
          const lum = (out[p] + out[p + 1] + out[p + 2]) / 3;
          if (lum > 218) out[p + 3] = Math.round(out[p + 3] * 0.45);
        }
      }
    }
  }
  return sharp(out, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function standardizeCutout(buffer, targetWidth, targetHeight) {
  const meta = await sharp(buffer).metadata();
  let working = buffer;
  const stats = await sharp(working).ensureAlpha().stats();
  if (!meta.hasAlpha || stats.isOpaque) {
    working = await removeWhiteBackground(working);
  }
  let trimmed;
  try {
    trimmed = await sharp(working).ensureAlpha().trim({ threshold: 10 }).png().toBuffer();
  } catch {
    trimmed = await sharp(working).ensureAlpha().png().toBuffer();
  }
  const innerW = Math.max(16, Math.round(targetWidth * 0.84));
  const innerH = Math.max(16, Math.round(targetHeight * 0.84));
  const resized = await sharp(trimmed)
    .resize(innerW, innerH, { fit: 'inside', withoutEnlargement: false })
    .png()
    .toBuffer();
  const rMeta = await sharp(resized).metadata();
  const left = Math.max(0, Math.floor((targetWidth - rMeta.width) / 2));
  const top = Math.max(0, Math.floor((targetHeight - rMeta.height) / 2));
  const composed = await sharp({
    create: { width: targetWidth, height: targetHeight, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: resized, left, top }])
    .png()
    .toBuffer();
  return 'data:image/png;base64,' + composed.toString('base64');
}

async function flattenForTryon(dataUrl) {
  const { b } = decodeImage(dataUrl);
  const meta = await sharp(b).metadata();
  if (!meta.hasAlpha) return dataUrl;
  const flat = await sharp(b)
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 92 })
    .toBuffer();
  return 'data:image/jpeg;base64,' + flat.toString('base64');
}

async function composeOutfitSheet(topDataUrl, bottomDataUrl) {
  const W = 768, H = 1024, pad = 28, halfH = Math.floor((H - pad * 3) / 2), maxW = W - pad * 2;
  const fit = async (dataUrl) => {
    const { b } = decodeImage(dataUrl);
    const buf = await sharp(b).flatten({ background: { r: 255, g: 255, b: 255 } }).resize(maxW, halfH, { fit: 'inside' }).png().toBuffer();
    const meta = await sharp(buf).metadata();
    return { buf, width: meta.width, height: meta.height };
  };
  const [t, b] = await Promise.all([fit(topDataUrl), fit(bottomDataUrl)]);
  const out = await sharp({ create: { width: W, height: H, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .composite([
      { input: t.buf, left: Math.floor((W - t.width) / 2), top: pad + Math.floor((halfH - t.height) / 2) },
      { input: b.buf, left: Math.floor((W - b.width) / 2), top: pad * 2 + halfH + Math.floor((halfH - b.height) / 2) },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
  return 'data:image/jpeg;base64,' + out.toString('base64');
}

function toGeminiParts(prompt, images = []) {
  const parts = images.map((url) => {
    const { b, mime } = decodeImage(url);
    return { inlineData: { mimeType: mime, data: b.toString('base64') } };
  });
  parts.push({ text: prompt });
  return parts;
}

async function callGeminiChat(cfg, model, prompt, images = [], timeoutMs = 60000) {
  const url = `${PROVIDERS.gemini.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
  const resp = await control.providerFetch('gemini', url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, contents: [{ role: 'user', parts: toGeminiParts(prompt, images) }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw control.fail(`Gemini 调用失败：${data.error?.message || resp.status}`, resp.status === 401 || resp.status === 403 ? 401 : 502);
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || '').join('');
}

async function callGeminiImage(cfg, model, prompt, images, timeoutMs = 120000) {
  const url = `${PROVIDERS.gemini.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
  const resp = await control.providerFetch('gemini', url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      contents: [{ role: 'user', parts: toGeminiParts(prompt, images) }],
      generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw control.fail(`Gemini 生图失败：${data.error?.message || resp.status}`, resp.status === 401 || resp.status === 403 ? 401 : 502);
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p.inlineData?.data);
  if (!imgPart) throw control.fail('Gemini 未返回图片结果', 502);
  return `data:${imgPart.inlineData.mimeType || 'image/png'};base64,${imgPart.inlineData.data}`;
}

async function callChat(cfg, model, prompt, images = [], timeoutMs = 60000) {
  if (cfg.provider === 'gemini') return callGeminiChat(cfg, model, prompt, images, timeoutMs);
  const content = images.length
    ? [...images.map((url) => ({ type: 'image_url', image_url: { url } })), { type: 'text', text: prompt }]
    : prompt;
  const resp = await control.providerFetch(cfg.provider, chatEndpoint(cfg), {
    method: 'POST',
    redirect: 'error',
    headers: authHeaders(cfg),
    body: JSON.stringify({ model, messages: [{ role: 'user', content }], max_tokens: 1536 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw control.fail(`云端模型调用失败：${data.error?.message || resp.status}`, resp.status === 401 ? 401 : 502);
  }
  return data.choices?.[0]?.message?.content || '';
}

async function callOpenAIImageEdit(cfg, prompt, images, timeoutMs = 120000) {
  const endpoint = imageEditEndpoint(cfg);
  if (!endpoint) throw control.fail('当前服务商不支持 /images/edits', 400);
  const form = new FormData();
  form.append('model', cfg.imageModel);
  form.append('prompt', prompt);
  images.forEach((dataUrl, idx) => {
    const { b, mime } = decodeImage(dataUrl);
    const ext = mime === 'image/png' ? 'png' : 'jpg';
    form.append(images.length > 1 ? 'image[]' : 'image', new Blob([b], { type: mime }), `img_${idx}.${ext}`);
  });
  const resp = await control.providerFetch(cfg.provider, endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw control.fail(`图像编辑接口失败：${data.error?.message || resp.status}`, resp.status === 401 ? 401 : 502);
  }
  const item = data.data?.[0];
  if (item?.b64_json) return `data:image/png;base64,${item.b64_json}`;
  if (item?.url) return fetchImageUrlToDataUrl(item.url);
  throw control.fail('图像编辑接口未返回有效图片', 502);
}

async function callChatImage(cfg, model, prompt, images, timeoutMs = 120000) {
  const content = [
    ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
    { type: 'text', text: prompt },
  ];
  const resp = await control.providerFetch(cfg.provider, chatEndpoint(cfg), {
    method: 'POST',
    redirect: 'error',
    headers: authHeaders(cfg),
    body: JSON.stringify({ model, modalities: ['image', 'text'], max_tokens: 2048, messages: [{ role: 'user', content }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw control.fail(`云端生图失败：${data.error?.message || resp.status}`, resp.status === 401 ? 401 : 502);
  }
  const img = await extractImageFromChatChoice(data.choices?.[0]?.message);
  if (!img) throw control.fail('云端生图模型未返回有效图片', 502);
  return img;
}

async function callDashScopeImageEdit(cfg, prompt, images, timeoutMs = 120000) {
  const api = `${dashscopeOrigin(cfg)}/api/v1/services/aigc/multimodal-generation/generation`;
  const content = [...images.map((image) => ({ image })), { text: prompt }];
  const resp = await control.providerFetch('dashscope', api, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${cfg.dashscopeKey || cfg.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.imageModel || PROVIDERS.dashscope.imageModel,
      input: { messages: [{ role: 'user', content }] },
      parameters: { n: 1, watermark: false, prompt_extend: false },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.code) {
    throw control.fail(`百炼图像生成失败：${data.message || data.code || resp.status}`, resp.status === 401 ? 401 : 502);
  }
  const url = data.output?.choices?.[0]?.message?.content?.find((c) => c.image)?.image;
  if (!url) throw control.fail('百炼未返回图片结果', 502);
  return fetchImageUrlToDataUrl(url);
}

async function generateCloudImage(cfg, prompt, images) {
  if (cfg.provider === 'dashscope') return callDashScopeImageEdit(cfg, prompt, images, 120000);
  if (cfg.provider === 'gemini') return callGeminiImage(cfg, cfg.imageModel, prompt, images, 120000);
  if (cfg.provider === 'openai') return callOpenAIImageEdit(cfg, prompt, images, 120000);
  if (cfg.provider === 'openai_compat') {
    if (/^(gpt-image|dall-e)/i.test(cfg.imageModel)) {
      return callOpenAIImageEdit(cfg, prompt, images, 120000);
    }
    try {
      return await callChatImage(cfg, cfg.imageModel, prompt, images, 120000);
    } catch (e) {
      if (e.status === 401) throw e;
      return callOpenAIImageEdit(cfg, prompt, images, 120000);
    }
  }
  return callChatImage(cfg, cfg.imageModel, prompt, images, 120000);
}

async function callRemoveBg(cfg, dataUrl) {
  const { b } = decodeImage(dataUrl);
  const resp = await control.providerFetch('removebg', REMOVEBG_URL, {
    method: 'POST',
    redirect: 'error',
    headers: { 'X-Api-Key': cfg.cutoutKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_file_b64: b.toString('base64'), size: 'auto', format: 'png', type: 'product' }),
    signal: AbortSignal.timeout(60000),
  });
  if (!resp.ok) throw control.fail('专业抠图服务拒绝请求，请检查抠图 Key', resp.status === 403 ? 401 : 502);
  return Buffer.from(await resp.arrayBuffer());
}

async function runInspect(cfg, input) {
  await inspectImage(input.image);
  const isPerson = input.purpose === 'person';
  const prompt = isPerson ? QC_PROMPT : garmentInspectPrompt(input.target);
  const text = await callChat(cfg, cfg.visionModel, prompt, [input.image], 45000);

  let r;
  try { r = parseJson(text); } catch {
    throw control.fail('照片检查响应无法解析，请重试', 502);
  }
  if (isPerson) {
    const passed = !!r.pass;
    const reason = String(r.primary_reason || (r.fail_reasons || []).join('、') || (passed ? '全身人物清晰，适合试穿' : '照片不适合作为试穿模特')).slice(0, 200);
    return { inspection: passed ? 'passed' : 'rejected', reason, suggestions: {} };
  }
  const status = ['passed', 'rejected', 'needs_selection'].includes(r.status) ? r.status : 'rejected';
  const reason = String(r.reason || (status === 'passed' ? '单件衣物轮廓清晰' : '请使用清晰的单件衣物照片')).slice(0, 200);
  const suggestions = {};
  for (const [k, v] of Object.entries(r.suggestions || {})) {
    if (['category', 'color', 'warmth'].includes(k) && typeof v === 'string' && v.length <= 40 && !/[<>]/.test(v)) {
      suggestions[k] = v;
    }
  }
  return { inspection: status, reason, suggestions };
}

async function runCutout(cfg, input) {
  const srcMeta = await inspectImage(input.image);
  let rawPngBuffer;
  if (cfg.cutoutKey) {
    rawPngBuffer = await callRemoveBg(cfg, input.image);
  } else {
    const flatDataUrl = await generateCloudImage(cfg, flatImagePrompt(input.target), [input.image]);
    rawPngBuffer = decodeImage(flatDataUrl).b;
  }
  const standardized = await standardizeCutout(rawPngBuffer, srcMeta.width, srcMeta.height);
  await inspectImage(standardized, { cutout: true });
  return { image: standardized };
}

async function runTryon(cfg, input) {
  await inspectImage(input.modelImage);
  for (const i of input.items) await inspectImage(i.image);

  const byCat = (cats) => input.items.find((i) => cats.includes(i.category));
  const top = byCat(['上衣', '连体裙']);
  const bottom = top?.category === '连体裙' ? null : byCat(['下装']);
  const shoes = byCat(['鞋子']);

  const garments = [];
  if (top) garments.push({ label: top.category === '连体裙' ? '连体裙' : '上衣', img: await flattenForTryon(top.image) });
  if (bottom) garments.push({ label: '下装', img: await flattenForTryon(bottom.image) });
  if (shoes) garments.push({ label: '鞋子', img: await flattenForTryon(shoes.image) });
  if (!garments.length) throw control.fail('请至少选择一件衣物', 400);

  let images = [input.modelImage, ...garments.map((g) => g.img)];
  let combinedTopBottom = false;
  if (cfg.provider === 'dashscope' && images.length > 3 && top && bottom && shoes) {
    const sheet = await composeOutfitSheet(garments[0].img, garments[1].img);
    images = [input.modelImage, sheet, garments[2].img];
    combinedTopBottom = true;
  }

  const prompt = tryonPrompt({ garments, scene: input.scene, context: input.context, combinedTopBottom });
  const outImage = await generateCloudImage(cfg, prompt, images);
  await inspectImage(outImage);
  return { image: outImage };
}

async function runRecommend(cfg, input) {
  const wardrobe = input.wardrobe || [];
  if (!wardrobe.length) return { items: [], reason: '' };
  const prompt = recommendPrompt(wardrobe, input.around) + '\n用户手动设置的穿搭条件：' + JSON.stringify(input.context || {});
  const text = await callChat(cfg, cfg.recommendModel, prompt, [], 35000);
  const r = parseJson(text);
  const valid = new Set(wardrobe.map((i) => i.id));
  const items = [...new Set(r.items || [])].filter((id) => valid.has(id));
  if (!items.length || (input.around && !items.includes(input.around))) {
    throw control.fail('云端推荐结果未匹配衣橱单品，请重试', 502);
  }
  return { items, reason: String(r.reason || '').slice(0, 120) };
}

async function run(kind, input, operationId, byok) {
  const cfg = ready(kind, byok);
  if (kind === 'INSPECT') return runInspect(cfg, input);
  if (kind === 'CUTOUT') return runCutout(cfg, input);
  if (kind === 'TRYON') return runTryon(cfg, input);
  if (kind === 'RECOMMEND') return runRecommend(cfg, input);
  throw control.fail('云端网关不支持此操作', 400);
}

/* Lightweight read-only connectivity check + auto-detect available vision/image models. */
async function testConnection(byok) {
  if (!byok || !byok.apiKey) throw control.fail('请先填写云端 API Key', 400);
  const url = modelsEndpoint(byok);
  const headers = byok.provider === 'gemini' ? {} : { Authorization: `Bearer ${byok.apiKey}` };
  const resp = await control.boundedResponse(await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(15000),
  }), 4 * 1024 * 1024);
  if (resp.status === 401 || resp.status === 403) {
    throw control.fail('API Key 无效或未授权，请检查后重试', 401);
  }
  if (!resp.ok) {
    throw control.fail(`云端接口返回异常（HTTP ${resp.status}）`, 502);
  }
  const body = await resp.json().catch(() => ({}));
  const rawList = Array.isArray(body.data)
    ? body.data.map((m) => m.id)
    : Array.isArray(body.models)
      ? body.models.map((m) => String(m.name || '').replace(/^models\//, ''))
      : [];
  const suggested = pickRecommendedModels(rawList);
  return {
    ok: true,
    provider: byok.provider,
    label: PROVIDERS[byok.provider].label,
    visionModel: byok.visionModel,
    imageModel: byok.imageModel,
    modelCount: rawList.length,
    suggested,
    cutoutMode: byok.cutoutKey ? 'external-cutout+standardize' : 'cloud-flat+alpha-standardize',
  };
}

module.exports = {
  PROVIDERS,
  parseByok,
  resolve,
  ready,
  capabilities,
  run,
  testConnection,
  removeWhiteBackground,
  standardizeCutout,
  flattenForTryon,
  extractImageFromChatChoice,
};
