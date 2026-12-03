const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

process.env.NODE_ENV = 'test';
process.env.DEMO_MODE = 'false';
process.env.AUTH_SECRET = 'cloud-byok-tests-secret-00000000000';
process.env.DATA_DIR = path.resolve('.tooling/tests/cloud-byok-' + Date.now());
for (const k of [
  'LOCAL_AI_URL', 'LOCAL_AI_VERSION', 'LOCAL_AI_CAPABILITIES',
  'OPENROUTER_API_KEY', 'DASHSCOPE_API_KEY', 'DM_ACCESS_KEY_ID', 'DM_ACCESS_KEY_SECRET',
  'AI_GLOBAL_DAILY_MICRO_USD', 'AI_USER_DAILY_MICRO_USD', 'AI_MAX_LOCAL_MICRO_USD',
  'AI_MAX_OPENROUTER_MICRO_USD', 'AI_MAX_DASHSCOPE_MICRO_USD',
]) process.env[k] = '0';
process.env.LOCAL_AI_URL = '';
process.env.LOCAL_AI_VERSION = '';
process.env.LOCAL_AI_CAPABILITIES = '';
process.env.OPENROUTER_API_KEY = '';
process.env.DASHSCOPE_API_KEY = '';

const nativeFetch = global.fetch;
let captured = [];
let mockHandler;
let base = 'http://unstarted.invalid';

global.fetch = async (url, opts = {}) => {
  const s = String(url);
  if (s.startsWith(base)) return nativeFetch(url, opts);
  captured.push({ url: s, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body || null });
  if (!mockHandler) throw new Error('Unexpected external call: ' + s);
  return mockHandler(s, opts);
};

const cloud = require('../server/ai/cloud-gateway');
const control = require('../server/ai-control');
const sync = require('../server/sync-v2');
const media = require('../server/media');
const auth = require('../server/auth');
const { db, ensureUser } = require('../server/database');
const app = require('../server/server');

const owner = 'byok@example.com';
const FAKE_KEY = 'sk-byok-secret-do-not-persist-9999';
const FAKE_CUTOUT_KEY = 'rbg-secret-do-not-persist-8888';
let server, token, garmentImg, personImg, flatWhiteBgImg, opaqueAlphaImg, garmentRef, personRef;

async function api(method, route, body, extraHeaders = {}) {
  return nativeFetch(base + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function waitOp(id) {
  for (let i = 0; i < 200; i++) {
    const r = await api('GET', '/api/ai/operations/' + encodeURIComponent(id));
    const data = await r.json();
    if (!['queued', 'running'].includes(data.status)) return data;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error('BYOK op timeout');
}

before(async () => {
  // White studio photo with colored garment rectangle + inner white emblem (tests border flood-fill preserves inner white!)
  const w = 120, h = 120;
  const raw = Buffer.alloc(w * h * 3, 255);
  for (let y = 25; y < 95; y++) {
    for (let x = 30; x < 90; x++) {
      const p = (y * w + x) * 3;
      const innerLogo = x >= 52 && x <= 68 && y >= 50 && y <= 66;
      raw[p] = innerLogo ? 255 : 40;
      raw[p + 1] = innerLogo ? 255 : 90;
      raw[p + 2] = innerLogo ? 255 : 180;
    }
  }
  const whiteStudioBuf = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  flatWhiteBgImg = 'data:image/png;base64,' + whiteStudioBuf.toString('base64');
  garmentImg = flatWhiteBgImg;
  personImg = 'data:image/png;base64,' + (await sharp({ create: { width: 96, height: 128, channels: 3, background: '#d4c3b3' } }).png().toBuffer()).toString('base64');
  opaqueAlphaImg = await sharp({ create: { width: 80, height: 80, channels: 4, background: { r: 220, g: 120, b: 60, alpha: 1 } } }).png().toBuffer();

  ensureUser(owner);
  control.setConsent(owner, 'ai_processing', true);
  garmentRef = media.upload(owner, garmentImg);
  personRef = media.upload(owner, personImg);
  token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(
    crypto.createHash('sha256').update(token).digest('hex'),
    owner,
    auth.generation(owner),
    Date.now() + 60000,
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  global.fetch = nativeFetch;
  await new Promise((ok) => server.close(ok));
  db.close();
});

test('parseByok blocks SSRF private hosts, non-HTTPS, and unknown providers', () => {
  assert.equal(cloud.parseByok({}), null);
  assert.throws(() => cloud.parseByok({ 'x-ai-provider': 'evil', 'x-ai-api-key': FAKE_KEY }), /不支持/);
  assert.throws(() => cloud.parseByok({ 'x-ai-provider': 'openai_compat', 'x-ai-api-key': FAKE_KEY, 'x-ai-base-url': 'http://api.example.com/v1' }), /HTTPS/);
  assert.throws(() => cloud.parseByok({ 'x-ai-provider': 'openai_compat', 'x-ai-api-key': FAKE_KEY, 'x-ai-base-url': 'https://127.0.0.1:8080/v1' }), /内网/);
  assert.throws(() => cloud.parseByok({ 'x-ai-provider': 'openai_compat', 'x-ai-api-key': FAKE_KEY, 'x-ai-base-url': 'https://192.168.1.10/v1' }), /内网/);
  const ok = cloud.parseByok({ 'x-ai-provider': 'openai_compat', 'x-ai-api-key': FAKE_KEY, 'x-ai-base-url': 'https://api.example.com/v1/' });
  assert.equal(ok.baseUrl, 'https://api.example.com/v1');
});

test('white background flood-fill preserves inner white logo and standardizeCutout enforces exact size + alpha', async () => {
  const srcBuf = Buffer.from(flatWhiteBgImg.split(',')[1], 'base64');
  const transparentBuf = await cloud.removeWhiteBackground(srcBuf);
  const { data, info } = await sharp(transparentBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // Corner pixel (0,0) must become transparent
  assert.equal(data[3], 0);
  // Inner white emblem pixel (60,58) surrounded by blue garment must stay opaque!
  const centerAlpha = data[(58 * info.width + 60) * 4 + 3];
  assert.equal(centerAlpha, 255);

  const standardized = await cloud.standardizeCutout(srcBuf, 120, 120);
  const outBuf = Buffer.from(standardized.split(',')[1], 'base64');
  const meta = await sharp(outBuf).metadata();
  assert.equal(meta.width, 120);
  assert.equal(meta.height, 120);
  assert.equal(meta.hasAlpha, true);
  assert.equal((await sharp(outBuf).stats()).isOpaque, false);

  // Flattening transparent garment for try-on outputs opaque JPEG on white background
  const flattened = await cloud.flattenForTryon(standardized);
  assert.ok(flattened.startsWith('data:image/jpeg;base64,'));
  const flatMeta = await sharp(Buffer.from(flattened.split(',')[1], 'base64')).metadata();
  assert.equal(flatMeta.hasAlpha, false);
});

test('capabilities and cloud connectivity test work with BYOK headers and reject bad key', async () => {
  const disabled = await (await api('GET', '/api/ai/capabilities')).json();
  assert.equal(disabled.byokSupported, true);
  assert.equal(disabled.capabilities.TRYON.available, false);

  const byokHeaders = { 'X-AI-Provider': 'openrouter', 'X-AI-Api-Key': FAKE_KEY };
  const enabled = await (await api('GET', '/api/ai/capabilities', undefined, byokHeaders)).json();
  assert.equal(enabled.capabilities.INSPECT.available, true);
  assert.equal(enabled.capabilities.CUTOUT.available, true);
  assert.equal(enabled.capabilities.TRYON.available, true);
  assert.equal(enabled.capabilities.RECOMMEND.available, true);
  assert.equal(enabled.capabilities.TRYON.mode, 'byok');

  mockHandler = async (url, opts) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/models');
    assert.equal(opts.headers.Authorization, 'Bearer ' + FAKE_KEY);
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const testOk = await api('POST', '/api/ai/cloud/test', {}, byokHeaders);
  assert.equal(testOk.status, 200);
  const okJson = await testOk.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.provider, 'openrouter');

  mockHandler = async () => new Response(JSON.stringify({ error: { message: 'Invalid key' } }), { status: 401 });
  const testFail = await api('POST', '/api/ai/cloud/test', {}, byokHeaders);
  assert.equal(testFail.status, 401);
});

test('full BYOK INSPECT -> CUTOUT -> TRYON -> RECOMMEND pipeline succeeds and never persists API keys in SQLite', async () => {
  captured = [];
  const byokHeaders = { 'X-AI-Provider': 'openrouter', 'X-AI-Api-Key': FAKE_KEY };

  sync.push(owner, {
    mutationId: crypto.randomUUID(),
    changes: [{
      kind: 'customItems',
      id: 'item-byok-1',
      expectedVersion: 0,
      deleted: false,
      data: { id: 'item-byok-1', name: '蓝色卫衣', cat: '上衣', ownership: 'owned', originalImage: garmentRef, dataUrl: garmentRef },
    }],
  });

  mockHandler = async (url, opts) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(opts.headers.Authorization, 'Bearer ' + FAKE_KEY);
    const body = JSON.parse(opts.body);
    if (body.modalities && body.modalities.includes('image')) {
      const promptText = body.messages[0].content.find((c) => c.type === 'text').text;
      if (promptText.includes('目标人物全身照')) {
        // Verify enhanced prompt includes context + unselected garment lock + flattened white garment
        assert.match(promptText, /通勤场景/);
        assert.match(promptText, /18°C/);
        assert.match(promptText, /原图下装/);
        const garmentPart = body.messages[0].content[1].image_url.url;
        assert.ok(garmentPart.startsWith('data:image/jpeg;base64,'));
        return new Response(JSON.stringify({
          id: 'or-tryon-1',
          choices: [{ message: { images: [{ image_url: { url: personImg } }] } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        id: 'or-cutout-1',
        choices: [{ message: { images: [{ image_url: { url: flatWhiteBgImg } }] } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const textPrompt = Array.isArray(body.messages[0].content)
      ? body.messages[0].content.find((c) => c.type === 'text').text
      : body.messages[0].content;
    if (textPrompt.includes('个人模特生成')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ pass: true, fail_reasons: [], primary_reason: '全身清晰', confidence: 0.96 }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (textPrompt.includes('电子衣橱单件衣物准入检查')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ status: 'passed', reason: '单件上衣清晰', suggestions: { category: '上衣', color: '蓝色', warmth: 'medium' } }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ items: ['item-byok-1'], reason: '蓝色上衣清爽通勤' }) } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  // 1. Garment inspect
  const gInspRes = await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'INSPECT',
    input: { image: garmentRef, purpose: 'garment', target: '上衣' },
  }, byokHeaders);
  assert.equal(gInspRes.status, 202);
  const gInsp = await waitOp((await gInspRes.json()).operationId);
  assert.equal(gInsp.status, 'done');
  assert.equal(gInsp.inspection, 'passed');
  assert.equal(gInsp.suggestions.color, '蓝色');

  // 2. Cutout (uses cloud flat image + sharp white-bg removal + standardize)
  const cutRes = await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'CUTOUT',
    input: { image: garmentRef, target: '上衣', itemId: 'item-byok-1', inspectionId: gInsp.operationId },
  }, byokHeaders);
  assert.equal(cutRes.status, 202);
  const cut = await waitOp((await cutRes.json()).operationId);
  assert.equal(cut.status, 'done');
  assert.equal(cut.applied, true);
  const updatedItem = sync.get(owner, 'customItems', 'item-byok-1').data;
  assert.equal(updatedItem.originalImage, garmentRef);
  assert.ok(updatedItem.cutoutImage && updatedItem.cutoutImage !== garmentRef);

  // 3. Inspect person & cutout garment, then TRYON
  const pInsp = await waitOp((await (await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'INSPECT',
    input: { image: personRef, purpose: 'person', target: 'full_body' },
  }, byokHeaders)).json()).operationId);
  assert.equal(pInsp.inspection, 'passed');

  const cutInsp = await waitOp((await (await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'INSPECT',
    input: { image: updatedItem.cutoutImage, purpose: 'garment', target: '上衣' },
  }, byokHeaders)).json()).operationId);
  assert.equal(cutInsp.inspection, 'passed');

  const tryonRes = await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'TRYON',
    input: {
      modelImage: personRef,
      modelId: 'm1',
      inspectionId: pInsp.operationId,
      items: [{ id: 'item-byok-1', category: '上衣', image: updatedItem.cutoutImage, inspectionId: cutInsp.operationId }],
      scene: '通勤',
      context: { date: '2026-11-29', scene: '通勤', temperature: 18 },
    },
  }, byokHeaders);
  assert.equal(tryonRes.status, 202);
  const tryon = await waitOp((await tryonRes.json()).operationId);
  assert.equal(tryon.status, 'done');
  assert.equal(tryon.mock, false);
  assert.ok(sync.get(owner, 'history', tryon.record.id));

  // 4. Recommend
  const recRes = await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'RECOMMEND',
    input: {
      wardrobe: [{ id: 'item-byok-1', category: '上衣', name: '蓝色卫衣', custom: true }],
      context: { scene: '通勤', temperature: 18 },
    },
  }, byokHeaders);
  assert.equal(recRes.status, 202);
  const rec = await waitOp((await recRes.json()).operationId);
  assert.equal(rec.status, 'done');
  assert.deepEqual(rec.items, ['item-byok-1']);

  // 5. Verify ZERO API key leakage into SQLite tables!
  for (const tbl of ['ai_operations', 'operation_inputs', 'ai_usage', 'kv', 'entities', 'events']) {
    const dump = JSON.stringify(db.prepare(`SELECT * FROM ${tbl}`).all());
    assert.equal(dump.includes(FAKE_KEY), false, `API key leaked in table ${tbl}`);
    assert.equal(dump.includes(FAKE_CUTOUT_KEY), false, `Cutout key leaked in table ${tbl}`);
  }
});

test('universal providers: DashScope workspace URL, Google Gemini official, and OpenAI /images/edits + markdown extraction', async () => {
  // 1. DashScope workspace URL normalization + model auto-suggestion
  const dsParsed = cloud.parseByok({
    'x-ai-provider': 'dashscope',
    'x-ai-api-key': 'sk-ws-fake-workspace-key',
    'x-ai-base-url': 'ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  });
  assert.equal(dsParsed.baseUrl, 'https://ws-demo.cn-beijing.maas.aliyuncs.com');

  mockHandler = async (url) => {
    assert.equal(url, 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/models');
    return new Response(JSON.stringify({ data: [{ id: 'qwen3.6-flash' }, { id: 'qwen-image-3.0' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const dsTest = await (await api('POST', '/api/ai/cloud/test', {}, {
    'X-AI-Provider': 'dashscope',
    'X-AI-Api-Key': 'sk-ws-fake-workspace-key',
    'X-AI-Base-Url': 'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1',
  })).json();
  assert.equal(dsTest.ok, true);
  assert.equal(dsTest.suggested.visionModel, 'qwen3.6-flash');
  assert.equal(dsTest.suggested.imageModel, 'qwen-image-3.0');

  // 2. Google Gemini official test + INSPECT
  mockHandler = async (url) => {
    if (url.includes('/models?key=')) {
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-flash-image' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    assert.match(url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent/);
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ status: 'passed', reason: '单件衣物清晰', suggestions: { category: '上衣', color: '蓝色', warmth: 'light' } }) }] } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const gemHeaders = { 'X-AI-Provider': 'gemini', 'X-AI-Api-Key': 'AIza-fake-gemini-key' };
  const gemTest = await (await api('POST', '/api/ai/cloud/test', {}, gemHeaders)).json();
  assert.equal(gemTest.ok, true);
  assert.equal(gemTest.suggested.imageModel, 'gemini-2.5-flash-image');
  const gemOp = await waitOp((await (await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'INSPECT',
    input: { image: garmentRef, purpose: 'garment', target: '上衣' },
  }, gemHeaders)).json()).operationId);
  assert.equal(gemOp.status, 'done');
  assert.equal(gemOp.inspection, 'passed');

  // 3. OpenAI official /images/edits multipart + chat markdown image extraction
  const mdImg = await cloud.extractImageFromChatChoice({ content: `生成结果：\n![result](${flatWhiteBgImg})` });
  assert.equal(mdImg, flatWhiteBgImg);
  const oaHeaders = { 'X-AI-Provider': 'openai', 'X-AI-Api-Key': 'sk-openai-fake-key' };
  const oaParsed = cloud.parseByok(oaHeaders);
  assert.equal(oaParsed.imageModel, 'gpt-image-1');

  // 4. DashScope 3-garment try-on (top + bottom + shoes) packs into <= 3 input images!
  const dsHeaders = {
    'X-AI-Provider': 'dashscope',
    'X-AI-Api-Key': 'sk-ws-fake-workspace-key',
    'X-AI-Base-Url': 'https://ws-demo.cn-beijing.maas.aliyuncs.com',
  };
  let seenDashImageCount = 0;
  let seenDashPrompt = '';
  mockHandler = async (url, opts) => {
    if (url.includes('/chat/completions')) {
      const b = JSON.parse(opts.body);
      const txt = b.messages[0].content.find((c) => c.type === 'text').text;
      const content = txt.includes('个人模特生成')
        ? JSON.stringify({ pass: true, fail_reasons: [], primary_reason: 'ok', confidence: 0.99 })
        : JSON.stringify({ status: 'passed', reason: 'ok', suggestions: { category: '上衣', color: '蓝', warmth: 'light' } });
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/multimodal-generation/generation')) {
      const b = JSON.parse(opts.body);
      const parts = b.input.messages[0].content;
      seenDashImageCount = parts.filter((p) => p.image).length;
      seenDashPrompt = parts.find((p) => p.text).text;
      return new Response(JSON.stringify({
        output: { choices: [{ message: { content: [{ image: 'https://cdn.example.com/tryon.png' }] } }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://cdn.example.com/tryon.png') {
      const buf = Buffer.from(personImg.split(',')[1], 'base64');
      return new Response(buf, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    throw new Error('Unexpected URL: ' + url);
  };
  const pDs = await waitOp((await (await api('POST', '/api/ai/operations', { actionId: crypto.randomUUID(), kind: 'INSPECT', input: { image: personRef, purpose: 'person', target: 'full_body' } }, dsHeaders)).json()).operationId);
  const tDs = await waitOp((await (await api('POST', '/api/ai/operations', { actionId: crypto.randomUUID(), kind: 'INSPECT', input: { image: garmentRef, purpose: 'garment', target: '上衣' } }, dsHeaders)).json()).operationId);
  const bDs = await waitOp((await (await api('POST', '/api/ai/operations', { actionId: crypto.randomUUID(), kind: 'INSPECT', input: { image: garmentRef, purpose: 'garment', target: '下装' } }, dsHeaders)).json()).operationId);
  const sDs = await waitOp((await (await api('POST', '/api/ai/operations', { actionId: crypto.randomUUID(), kind: 'INSPECT', input: { image: garmentRef, purpose: 'garment', target: '鞋子' } }, dsHeaders)).json()).operationId);
  const dsTryon = await waitOp((await (await api('POST', '/api/ai/operations', {
    actionId: crypto.randomUUID(),
    kind: 'TRYON',
    input: {
      modelImage: personRef,
      modelId: 'm1',
      inspectionId: pDs.operationId,
      items: [
        { id: 'ds-top', category: '上衣', image: garmentRef, inspectionId: tDs.operationId },
        { id: 'ds-bot', category: '下装', image: garmentRef, inspectionId: bDs.operationId },
        { id: 'ds-shoe', category: '鞋子', image: garmentRef, inspectionId: sDs.operationId },
      ],
      scene: '日常',
      context: { date: '2026-11-30', scene: '日常', temperature: null },
    },
  }, dsHeaders)).json()).operationId);
  assert.equal(dsTryon.status, 'done');
  assert.equal(seenDashImageCount, 3);
  assert.match(seenDashPrompt, /白底套装平铺参考图/);
});
