/* Universal Standalone APK / local-mode direct cloud AI client.
   Supports Aliyun Bailian (public & workspace), OpenRouter, Google Gemini official,
   OpenAI official (/images/edits), and arbitrary OpenAI-compatible relays.
   Uses Android CapacitorHttp when available to bypass WebView CORS cleanly,
   and HTML5 Canvas for white-background flood-fill removal & garment standardization. */
const CloudDirect = window.CloudDirect = (() => {
  const PROVIDERS = {
    dashscope: {
      label: '阿里云百炼',
      visionModel: 'qwen3.6-flash',
      imageModel: 'qwen-image-3.0',
      recommendModel: 'qwen3.6-flash',
    },
    openrouter: {
      label: 'OpenRouter',
      chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
      modelsUrl: 'https://openrouter.ai/api/v1/models',
      visionModel: 'qwen/qwen3.6-flash',
      imageModel: 'google/gemini-3.1-flash-image',
      recommendModel: 'qwen/qwen3.6-flash',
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

  function resolveConfig(override) {
    const raw = override || (window.AIConfig ? AIConfig.get() : {});
    const provider = PROVIDERS[raw.provider] ? raw.provider : 'openrouter';
    const meta = PROVIDERS[provider];
    const apiKey = String(raw.apiKey || '').trim();
    const cutoutKey = String(raw.cutoutKey || '').trim();
    let baseUrl = '';
    const rawBase = String(raw.baseUrl || '').trim();
    if (provider === 'openai_compat') {
      let u;
      try { u = new URL(/^https?:\/\//i.test(rawBase) ? rawBase : ('https://' + rawBase)); } catch { throw new Error('自定义接口地址无效'); }
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || PRIVATE_HOST_RE.test(u.hostname)) {
        throw new Error('自定义接口仅支持公网 HTTPS 地址');
      }
      baseUrl = u.href.replace(/\/+$/, '');
    } else if (provider === 'dashscope' && rawBase) {
      let u;
      try { u = new URL(/^https?:\/\//i.test(rawBase) ? rawBase : ('https://' + rawBase)); } catch { throw new Error('百炼专属域名无效'); }
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || PRIVATE_HOST_RE.test(u.hostname)) {
        throw new Error('百炼专属域名仅支持公网 HTTPS 地址');
      }
      baseUrl = u.origin;
    }
    return {
      provider,
      label: meta.label,
      apiKey,
      cutoutKey,
      baseUrl,
      visionModel: String(raw.visionModel || '').trim() || meta.visionModel,
      imageModel: String(raw.imageModel || '').trim() || meta.imageModel,
      recommendModel: String(raw.visionModel || '').trim() || meta.recommendModel,
    };
  }

  function dashscopeOrigin(cfg) {
    return cfg.baseUrl || 'https://dashscope.aliyuncs.com';
  }

  function compatRoot(cfg) {
    return cfg.baseUrl.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  }

  function chatUrl(cfg) {
    if (cfg.provider === 'openai_compat') {
      return cfg.baseUrl.endsWith('/chat/completions') ? cfg.baseUrl : compatRoot(cfg) + '/chat/completions';
    }
    if (cfg.provider === 'dashscope') return dashscopeOrigin(cfg) + '/compatible-mode/v1/chat/completions';
    return PROVIDERS[cfg.provider].chatUrl;
  }

  function modelsUrl(cfg) {
    if (cfg.provider === 'openai_compat') return compatRoot(cfg) + '/models';
    if (cfg.provider === 'dashscope') return dashscopeOrigin(cfg) + '/compatible-mode/v1/models';
    if (cfg.provider === 'gemini') return PROVIDERS.gemini.baseUrl + '/models?key=' + encodeURIComponent(cfg.apiKey);
    return PROVIDERS[cfg.provider].modelsUrl;
  }

  function imageEditUrl(cfg) {
    if (cfg.provider === 'openai') return PROVIDERS.openai.imageEditUrl;
    if (cfg.provider === 'openai_compat') return compatRoot(cfg) + '/images/edits';
    return null;
  }

  function authHeaders(cfg) {
    return {
      Authorization: 'Bearer ' + cfg.apiKey,
      'Content-Type': 'application/json',
      ...(cfg.provider === 'openrouter' ? { 'HTTP-Referer': 'https://yixianzhi.app', 'X-Title': 'yixianzhi' } : {}),
    };
  }

  function parseJson(text) {
    let t = String(text || '').trim();
    t = t.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
    const s = t.indexOf('{'), e = t.lastIndexOf('}');
    if (s >= 0 && e > s) t = t.slice(s, e + 1);
    t = t.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
    return JSON.parse(t);
  }

  function pickRecommendedModels(modelIds) {
    const ids = (modelIds || []).map(String);
    const visionPrefs = ['qwen3.6-flash', 'qwen3-vl-plus', 'qwen-vl-plus', 'qwen-vl-max', 'gemini-2.5-flash', 'gpt-4o-mini'];
    const imagePrefs = ['qwen-image-3.0', 'qwen-image-2.0', 'qwen-image-edit', 'qwen-image-3.0-pro', 'gemini-2.5-flash-image', 'google/gemini-3.1-flash-image', 'gpt-image-1'];
    const findBest = (prefs, re) => prefs.find((p) => ids.includes(p)) || ids.find((id) => re.test(id)) || null;
    return {
      visionModel: findBest(visionPrefs, /(qwen3?\.\d+-flash|qwen.*vl|gemini.*flash|gpt-4o)/i),
      imageModel: findBest(imagePrefs, /(qwen-image|gemini.*image|gpt-image|wan.*image)/i),
    };
  }

  async function nativeHttp({ url, method = 'POST', headers = {}, body = null, responseType = 'json', timeoutMs = 120000 }) {
    const capHttp = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()
      ? window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp
      : null;

    if (capHttp && typeof capHttp.request === 'function' && !(body instanceof FormData)) {
      const res = await capHttp.request({
        url,
        method,
        headers,
        ...(body !== null ? { data: body } : {}),
        connectTimeout: Math.min(30000, timeoutMs),
        readTimeout: timeoutMs,
        responseType,
      });
      return { status: res.status || 0, headers: res.headers || {}, data: res.data };
    }

    const resp = await fetch(url, {
      method,
      headers,
      ...(body !== null ? { body: (body instanceof FormData || typeof body === 'string') ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (responseType === 'blob') {
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return { status: resp.status, headers: { 'content-type': resp.headers.get('content-type') || 'image/png' }, data: btoa(bin) };
    }
    const text = await resp.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: resp.status, headers: {}, data };
  }

  async function downloadImageUrl(imgUrl) {
    let u;
    try { u = new URL(imgUrl); } catch { throw new Error('模型返回了无效的图片地址'); }
    if (u.protocol !== 'https:' || PRIVATE_HOST_RE.test(u.hostname)) throw new Error('拒绝下载非公网 HTTPS 图片');
    const dl = await nativeHttp({ url: u.href, method: 'GET', responseType: 'blob', timeoutMs: 30000 });
    if (dl.status < 200 || dl.status >= 300 || !dl.data) throw new Error('下载生成图片失败');
    const ct = (dl.headers['content-type'] || dl.headers['Content-Type'] || 'image/png').split(';')[0];
    return `data:${ct};base64,${String(dl.data).replace(/\s+/g, '')}`;
  }

  async function extractChatImage(msg) {
    if (!msg) return null;
    let img = msg.images?.[0]?.image_url?.url || null;
    if (!img && Array.isArray(msg.content)) {
      const part = msg.content.find((p) => (p?.type === 'image_url' && p.image_url?.url) || p?.inline_data?.data);
      if (part?.image_url?.url) img = part.image_url.url;
      else if (part?.inline_data?.data) img = `data:${part.inline_data.mime_type || 'image/png'};base64,${part.inline_data.data}`;
    }
    if (!img && typeof msg.content === 'string') {
      const dm = msg.content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
      if (dm) img = dm[0];
      else {
        const md = msg.content.match(/!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/);
        if (md) img = md[1];
      }
    }
    if (!img) return null;
    if (img.startsWith('data:')) return img;
    if (img.startsWith('https://')) return downloadImageUrl(img);
    return null;
  }

  function dataUrlToParts(dataUrl) {
    const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
    if (!m) throw new Error('图片格式无效');
    return { mime: m[1], base64: m[2] };
  }

  function dataUrlToBlob(dataUrl) {
    const { mime, base64 } = dataUrlToParts(dataUrl);
    const bin = atob(base64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return { blob: new Blob([arr], { type: mime }), mime };
  }

  async function resolveDataUrl(src) {
    if (!src) throw new Error('缺少图片');
    if (src.startsWith('media:')) return MediaCache.data(src);
    if (src.startsWith('data:')) return src;
    const im = await loadImage(src);
    const c = document.createElement('canvas');
    c.width = im.naturalWidth || im.width;
    c.height = im.naturalHeight || im.height;
    c.getContext('2d').drawImage(im, 0, 0);
    return c.toDataURL('image/png');
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('图片解码失败'));
      im.src = src;
    });
  }

  async function flattenForTryon(dataUrl) {
    const im = await loadImage(dataUrl);
    const w = im.naturalWidth || im.width, h = im.naturalHeight || im.height;
    const scale = Math.min(1, 1024 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(64, Math.round(w * scale));
    c.height = Math.max(64, Math.round(h * scale));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(im, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.92);
  }

  /* Pack two garments (e.g. top + bottom) vertically onto one crisp white flat-lay sheet
     so providers capped at 3 input images (like DashScope qwen-image-3.0) can try on
     full 3-piece outfits (model + top/bottom sheet + shoes) in a single API call. */
  async function composeOutfitSheet(topDataUrl, bottomDataUrl) {
    const [topIm, botIm] = await Promise.all([loadImage(topDataUrl), loadImage(bottomDataUrl)]);
    const W = 768, H = 1024, pad = 28, halfH = Math.floor((H - pad * 3) / 2);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    const drawInBox = (im, yTop) => {
      const iw = im.naturalWidth || im.width, ih = im.naturalHeight || im.height;
      const maxW = W - pad * 2;
      const scale = Math.min(maxW / iw, halfH / ih);
      const dw = Math.round(iw * scale), dh = Math.round(ih * scale);
      const dx = Math.floor((W - dw) / 2), dy = yTop + Math.floor((halfH - dh) / 2);
      ctx.drawImage(im, dx, dy, dw, dh);
    };
    drawInBox(topIm, pad);
    drawInBox(botIm, pad * 2 + halfH);
    return c.toDataURL('image/jpeg', 0.92);
  }

  async function standardizeCutout(srcDataUrl, targetW, targetH) {
    const im = await loadImage(srcDataUrl);
    const w = im.naturalWidth || im.width, h = im.naturalHeight || im.height;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(im, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    let hasTransparent = false;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] < 240) { hasTransparent = true; break; }
    }

    if (!hasTransparent) {
      const total = w * h;
      const visited = new Uint8Array(total);
      const queue = new Int32Array(total);
      let head = 0, tail = 0;
      const isBg = (idx) => {
        const p = idx * 4;
        const r = d[p], g = d[p + 1], b = d[p + 2], a = d[p + 3];
        if (a < 20) return true;
        const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
        return mn >= 232 && (mx - mn) <= 22;
      };
      const push = (x, y) => {
        const idx = y * w + x;
        if (visited[idx] || !isBg(idx)) return;
        visited[idx] = 1;
        queue[tail++] = idx;
      };
      for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
      for (let y = 1; y < h - 1; y++) { push(0, y); push(w - 1, y); }
      while (head < tail) {
        const idx = queue[head++];
        d[idx * 4 + 3] = 0;
        const x = idx % w, y = (idx - x) / w;
        if (x > 0) push(x - 1, y);
        if (x + 1 < w) push(x + 1, y);
        if (y > 0) push(x, y - 1);
        if (y + 1 < h) push(x, y + 1);
      }
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const idx = y * w + x;
          if (visited[idx]) continue;
          if (visited[idx - 1] || visited[idx + 1] || visited[idx - w] || visited[idx + w]) {
            const p = idx * 4;
            if ((d[p] + d[p + 1] + d[p + 2]) / 3 > 218) d[p + 3] = Math.round(d[p + 3] * 0.45);
          }
        }
      }
      ctx.putImageData(imgData, 0, 0);
    }

    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (d[(y * w + x) * 4 + 3] > 10) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return c.toDataURL('image/png');

    const cropW = maxX - minX + 1, cropH = maxY - minY + 1;
    const outW = targetW || w, outH = targetH || h;
    const out = document.createElement('canvas');
    out.width = outW; out.height = outH;
    const octx = out.getContext('2d');
    const scale = Math.min((outW * 0.84) / cropW, (outH * 0.84) / cropH);
    const dw = Math.round(cropW * scale), dh = Math.round(cropH * scale);
    const dx = Math.floor((outW - dw) / 2), dy = Math.floor((outH - dh) / 2);
    octx.drawImage(c, minX, minY, cropW, cropH, dx, dy, dw, dh);
    return out.toDataURL('image/png');
  }

  function qcPrompt() {
    return '你是图片准入质检模型。判断输入图片是否为适合虚拟试穿的单人真实全身照。单人、清晰、无严重遮挡且光线正常则 pass=true，否则 pass=false。只输出纯JSON：{"pass":true,"primary_reason":""}';
  }

  function garmentPrompt(target) {
    return `你是电子衣橱单件衣物检查模型，目标品类「${target}」。单件清晰展示则 status="passed"，多件混拍/整套穿搭则 status="needs_selection"，无衣物/模糊/不符则 status="rejected"。只输出纯JSON：{"status":"passed","reason":"单件衣物清晰","suggestions":{"category":"${target}","color":"白色","warmth":"light"}}`;
  }

  function flatPrompt(cat) {
    return `请把图片中的${cat}单件提取出来，生成一张纯白色背景的商品平铺展示图。要求忠实保留原图的材质细节、版型、颜色和印花图案；单品居中占画面约80%，四周留白，背景必须纯白，画面只有这一件${cat}，不要人物、道具、阴影、文字或水印；被遮挡部位自然补全。`;
  }

  function buildTryonPrompt(garments, scene, context, combinedTopBottom = false) {
    const listDesc = combinedTopBottom
      ? '第2张是白底套装平铺参考图（上方是要穿的上衣，下方是要穿的下装），第3张是要穿的鞋子'
      : garments.map((g, i) => `第${i + 2}张是${g.label}`).join('，');
    const wearDesc = garments.map((g) => `这${g.label === '鞋子' ? '双' : '件'}${g.label}`).join('、');
    const cats = new Set(garments.map((g) => g.label));
    const keep = [];
    if (!cats.has('连体裙')) {
      if (!cats.has('上衣')) keep.push('原图上衣');
      if (!cats.has('下装')) keep.push('原图下装');
    }
    if (!cats.has('鞋子')) keep.push('原图鞋子');
    const keepRule = keep.length ? `未替换部位（${keep.join('、')}）保持与第1张照片完全一致。` : '';
    const temp = context && Number.isFinite(Number(context.temperature)) ? `${context.temperature}°C` : '';
    const ctxScene = (context && context.scene) || scene || '';
    const ctxNote = (ctxScene || temp) ? `穿搭语境：${[ctxScene ? ctxScene + '场景' : '', temp ? '气温约' + temp : ''].filter(Boolean).join('，')}。` : '';
    return `第1张是目标人物全身照。${listDesc}。请生成第1张人物同时穿着${wearDesc}的高清写实全身照。要求：1.完整锁定第1张人物的面部五官、发型、身材、站姿、手势、背景与光线不变；2.忠实还原每件参考单品的颜色、版型、印花与面料质感，自然贴合人体并有真实褶皱与阴影；3.鞋子自然穿在双脚上并有地面阴影；4.${keepRule}5.${ctxNote}输出无水印无拼贴痕迹的写实全身照片。`;
  }

  function geminiParts(prompt, images = []) {
    return [
      ...images.map((url) => {
        const { mime, base64 } = dataUrlToParts(url);
        return { inlineData: { mimeType: mime, data: base64 } };
      }),
      { text: prompt },
    ];
  }

  async function callChat(cfg, model, prompt, images = [], timeoutMs = 60000) {
    if (cfg.provider === 'gemini') {
      const url = `${PROVIDERS.gemini.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
      const res = await nativeHttp({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { contents: [{ role: 'user', parts: geminiParts(prompt, images) }] },
        responseType: 'json',
        timeoutMs,
      });
      const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
      if (res.status < 200 || res.status >= 300 || d.error) {
        throw new Error('Gemini 调用失败：' + (d.error?.message || ('HTTP ' + res.status)));
      }
      return (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    }
    const content = images.length
      ? [...images.map((url) => ({ type: 'image_url', image_url: { url } })), { type: 'text', text: prompt }]
      : prompt;
    const res = await nativeHttp({
      url: chatUrl(cfg),
      method: 'POST',
      headers: authHeaders(cfg),
      body: { model, messages: [{ role: 'user', content }], max_tokens: 1536 },
      responseType: 'json',
      timeoutMs,
    });
    const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
    if (res.status < 200 || res.status >= 300 || d.error) {
      throw new Error('云端模型调用失败：' + (d.error?.message || ('HTTP ' + res.status)));
    }
    return d.choices?.[0]?.message?.content || '';
  }

  async function callOpenAIImageEdit(cfg, prompt, images) {
    const endpoint = imageEditUrl(cfg);
    if (!endpoint) throw new Error('当前服务商不支持 /images/edits');
    const form = new FormData();
    form.append('model', cfg.imageModel);
    form.append('prompt', prompt);
    images.forEach((dataUrl, idx) => {
      const { blob, mime } = dataUrlToBlob(dataUrl);
      const ext = mime === 'image/png' ? 'png' : 'jpg';
      form.append(images.length > 1 ? 'image[]' : 'image', blob, `img_${idx}.${ext}`);
    });
    const res = await nativeHttp({
      url: endpoint,
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.apiKey },
      body: form,
      responseType: 'json',
      timeoutMs: 120000,
    });
    const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
    if (res.status < 200 || res.status >= 300 || d.error) {
      throw new Error('图像编辑接口失败：' + (d.error?.message || ('HTTP ' + res.status)));
    }
    const item = d.data?.[0];
    if (item?.b64_json) return 'data:image/png;base64,' + item.b64_json;
    if (item?.url) return downloadImageUrl(item.url);
    throw new Error('图像编辑接口未返回有效图片');
  }

  async function callChatImage(cfg, prompt, images) {
    const content = [
      ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
      { type: 'text', text: prompt },
    ];
    const res = await nativeHttp({
      url: chatUrl(cfg),
      method: 'POST',
      headers: authHeaders(cfg),
      body: { model: cfg.imageModel, modalities: ['image', 'text'], max_tokens: 2048, messages: [{ role: 'user', content }] },
      responseType: 'json',
      timeoutMs: 120000,
    });
    const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
    if (res.status < 200 || res.status >= 300 || d.error) {
      throw new Error('云端生图失败：' + (d.error?.message || ('HTTP ' + res.status)));
    }
    const img = await extractChatImage(d.choices?.[0]?.message);
    if (!img) throw new Error('云端模型未返回有效图片');
    return img;
  }

  async function callImage(cfg, prompt, images) {
    if (cfg.provider === 'dashscope') {
      const res = await nativeHttp({
        url: dashscopeOrigin(cfg) + '/api/v1/services/aigc/multimodal-generation/generation',
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.apiKey, 'Content-Type': 'application/json' },
        body: {
          model: cfg.imageModel,
          input: { messages: [{ role: 'user', content: [...images.map((image) => ({ image })), { text: prompt }] }] },
          parameters: { n: 1, watermark: false, prompt_extend: false },
        },
        responseType: 'json',
        timeoutMs: 120000,
      });
      const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
      if (res.status < 200 || res.status >= 300 || d.code) {
        throw new Error('百炼生图失败：' + (d.message || d.code || ('HTTP ' + res.status)));
      }
      const imgUrl = d.output?.choices?.[0]?.message?.content?.find((c) => c.image)?.image;
      if (!imgUrl) throw new Error('百炼未返回图片');
      return downloadImageUrl(imgUrl);
    }
    if (cfg.provider === 'gemini') {
      const url = `${PROVIDERS.gemini.baseUrl}/models/${encodeURIComponent(cfg.imageModel)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
      const res = await nativeHttp({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: {
          contents: [{ role: 'user', parts: geminiParts(prompt, images) }],
          generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
        },
        responseType: 'json',
        timeoutMs: 120000,
      });
      const d = typeof res.data === 'string' ? parseJson(res.data) : (res.data || {});
      if (res.status < 200 || res.status >= 300 || d.error) {
        throw new Error('Gemini 生图失败：' + (d.error?.message || ('HTTP ' + res.status)));
      }
      const imgPart = (d.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
      if (!imgPart) throw new Error('Gemini 未返回有效图片');
      return `data:${imgPart.inlineData.mimeType || 'image/png'};base64,${imgPart.inlineData.data}`;
    }
    if (cfg.provider === 'openai') return callOpenAIImageEdit(cfg, prompt, images);
    if (cfg.provider === 'openai_compat') {
      if (/^(gpt-image|dall-e)/i.test(cfg.imageModel)) return callOpenAIImageEdit(cfg, prompt, images);
      try {
        return await callChatImage(cfg, prompt, images);
      } catch (e) {
        if (/401|无效/.test(e.message)) throw e;
        return callOpenAIImageEdit(cfg, prompt, images);
      }
    }
    return callChatImage(cfg, prompt, images);
  }

  async function callRemoveBg(cfg, dataUrl) {
    const b64 = dataUrl.split(',')[1];
    const res = await nativeHttp({
      url: REMOVEBG_URL,
      method: 'POST',
      headers: { 'X-Api-Key': cfg.cutoutKey, 'Content-Type': 'application/json' },
      body: { image_file_b64: b64, size: 'auto', format: 'png', type: 'product' },
      responseType: 'blob',
      timeoutMs: 60000,
    });
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new Error('独立抠图接口失败（HTTP ' + res.status + '）');
    }
    return 'data:image/png;base64,' + String(res.data).replace(/\s+/g, '');
  }

  return {
    async testConnection(override) {
      const cfg = resolveConfig(override);
      if (!cfg.apiKey) throw new Error('请先输入 API Key');
      const headers = cfg.provider === 'gemini' ? {} : { Authorization: 'Bearer ' + cfg.apiKey };
      const res = await nativeHttp({
        url: modelsUrl(cfg),
        method: 'GET',
        headers,
        responseType: 'json',
        timeoutMs: 15000,
      });
      if (res.status === 401 || res.status === 403) throw new Error('API Key 无效或未授权');
      if (res.status < 200 || res.status >= 300) throw new Error('云端接口返回异常（HTTP ' + res.status + '）');
      const d = typeof res.data === 'string' ? (() => { try { return JSON.parse(res.data); } catch { return {}; } })() : (res.data || {});
      const rawList = Array.isArray(d.data)
        ? d.data.map((m) => m.id)
        : Array.isArray(d.models)
          ? d.models.map((m) => String(m.name || '').replace(/^models\//, ''))
          : [];
      const suggested = pickRecommendedModels(rawList);
      return {
        ok: true,
        provider: cfg.provider,
        label: cfg.label,
        visionModel: cfg.visionModel,
        imageModel: cfg.imageModel,
        modelCount: rawList.length,
        suggested,
      };
    },

    async inspect(src, purpose, target) {
      const cfg = resolveConfig();
      if (!cfg.apiKey) return { inspection: 'passed', reason: '已配置独立抠图' };
      const dataUrl = await resolveDataUrl(src);
      const isPerson = purpose === 'person';
      const text = await callChat(cfg, cfg.visionModel, isPerson ? qcPrompt() : garmentPrompt(target), [dataUrl], 45000);
      const r = parseJson(text);
      if (isPerson) {
        if (!r.pass) throw new Error('这张人物照不适合生成试穿：' + (r.primary_reason || '请换一张清晰的单人全身照'));
        return { inspection: 'passed', reason: r.primary_reason || '人物清晰' };
      }
      if (r.status !== 'passed') {
        throw new Error((r.status === 'needs_selection' ? '照片里有多件衣物，请换单件照片。' : '这张照片不适合处理。') + (r.reason || ''));
      }
      return { inspection: 'passed', reason: r.reason || '单件衣物清晰', suggestions: r.suggestions || {} };
    },

    async cutout(item) {
      const cfg = resolveConfig();
      const origRef = item.originalImage || item.dataUrl;
      const origDataUrl = await resolveDataUrl(origRef);
      const origIm = await loadImage(origDataUrl);
      const w = origIm.naturalWidth || origIm.width, h = origIm.naturalHeight || origIm.height;

      if (cfg.apiKey) await this.inspect(origDataUrl, 'garment', item.cat);
      const rawOut = cfg.cutoutKey
        ? await callRemoveBg(cfg, origDataUrl)
        : await callImage(cfg, flatPrompt(item.cat), [origDataUrl]);
      const standardized = await standardizeCutout(rawOut, w, h);

      const cur = Store.get().customItems.find((i) => i.id === item.id);
      if (!cur) return { applied: false, reason: '衣物已移除', image: standardized };
      if ((cur.originalImage || cur.dataUrl) !== origRef) {
        return { applied: false, reason: '原照片已更换', image: standardized };
      }
      const next = Store.get().customItems.map((i) => i.id === item.id
        ? { ...i, originalImage: origRef, cutoutImage: standardized, dataUrl: standardized, updatedAt: Date.now() }
        : i);
      Store.set({ customItems: next });
      await LocalState.flush();
      return { applied: true, image: standardized, itemId: item.id };
    },

    async tryon(modelSrc, items, meta = {}) {
      const cfg = resolveConfig();
      if (!cfg.apiKey) throw new Error('请先在设置中填写云端 API Key');
      const modelDataUrl = await resolveDataUrl(modelSrc);
      await this.inspect(modelDataUrl, 'person', 'full_body');

      const resolved = [];
      for (const it of items) {
        const d = await resolveDataUrl(it.image);
        await this.inspect(d, 'garment', it.category);
        resolved.push({ ...it, dataUrl: d });
      }
      const byCat = (cats) => resolved.find((i) => cats.includes(i.category));
      const top = byCat(['上衣', '连体裙']);
      const bottom = top?.category === '连体裙' ? null : byCat(['下装']);
      const shoes = byCat(['鞋子']);
      const garments = [];
      if (top) garments.push({ label: top.category === '连体裙' ? '连体裙' : '上衣', img: await flattenForTryon(top.dataUrl) });
      if (bottom) garments.push({ label: '下装', img: await flattenForTryon(bottom.dataUrl) });
      if (shoes) garments.push({ label: '鞋子', img: await flattenForTryon(shoes.dataUrl) });
      if (!garments.length) throw new Error('请至少选择一件衣物');

      let refImages = [modelDataUrl, ...garments.map((g) => g.img)];
      let combinedTopBottom = false;
      // DashScope qwen-image-* models accept at most 3 input images: pack top + bottom into one sheet
      if (cfg.provider === 'dashscope' && refImages.length > 3 && top && bottom && shoes) {
        const sheet = await composeOutfitSheet(garments[0].img, garments[1].img);
        refImages = [modelDataUrl, sheet, garments[2].img];
        combinedTopBottom = true;
      }

      const prompt = buildTryonPrompt(garments, meta.scene, meta.context, combinedTopBottom);
      const image = await callImage(cfg, prompt, refImages);
      return { image, mock: false };
    },

    async recommend(wardrobe, around, context) {
      const cfg = resolveConfig();
      if (!cfg.apiKey) return null;
      const prompt = `你是穿搭助手。根据衣橱清单选出一套协调搭配（上衣+下装+鞋子 或 连体裙+鞋子），${around ? `必须包含 id "${around}"，` : ''}只用清单里已有 id。衣橱：${JSON.stringify(wardrobe)}；条件：${JSON.stringify(context || {})}。只输出纯JSON：{"items":["id1","id2"],"reason":"20字以内理由"}`;
      const text = await callChat(cfg, cfg.recommendModel, prompt, [], 30000);
      const r = parseJson(text);
      const valid = new Set(wardrobe.map((i) => i.id));
      const items = [...new Set(r.items || [])].filter((id) => valid.has(id));
      if (!items.length || (around && !items.includes(around))) return null;
      return { items, reason: String(r.reason || '').slice(0, 120), mock: false };
    },
  };
})();
