/* Shared transport. Never send credentials to an arbitrary resource URL. */
const AppAPI = {
  native: !!(window.Capacitor && window.Capacitor.isNativePlatform()),
  config() { try { return JSON.parse(localStorage.getItem('yxz-connection') || '{}'); } catch { return {}; } },
  get base() { return this.config().base || ''; },
  get demo() { return this.config().mode === 'demo' || (!this.base && (this.native || location.protocol === 'file:')); },
  get scope() { return this.demo ? 'demo' : (this.base || location.origin); },
  validateBase(value) {
    const u = new URL(value);
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('请输入服务根地址，不带路径、账号或参数');
    const h = u.hostname, privateHost = h === 'localhost' || h === '127.0.0.1' || /^10\.\d+\.\d+\.\d+$/.test(h) || /^192\.168\.\d+\.\d+$/.test(h) || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h);
    if (u.protocol !== 'https:' && !(window.APP_BUILD?.debug && u.protocol === 'http:' && privateHost)) throw new Error('请使用 HTTPS；测试包仅支持局域网 HTTP');
    return u.origin;
  },
  url(path) {
    if (!path.startsWith('/api/')) throw new Error('接口路径不合法');
    return this.base + path;
  },
  request(path, options = {}) {
    if (this.demo) return Promise.reject(new Error('当前为本地演示，请先配置服务'));
    const headers = new Headers(options.headers || {});
    const account = typeof Store !== 'undefined' ? Store.get().account : null;
    if (account?.token && !headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + account.token);
    const epoch=window.LocalState ? LocalState.epoch : 0;
    return fetch(this.url(path), { ...options, headers, credentials:'omit', signal: options.signal || AbortSignal.timeout(30000) }).then(r=>{if(window.LocalState && epoch!==LocalState.epoch) throw new Error('会话已切换');return r;});
  }
};

/* Device-local cloud AI API key config (BYOK). Never stored in Store, synced, or backed up. */
const AIConfig = window.AIConfig = {
  PROVIDERS: {
    dashscope: { label: '阿里云百炼', visionModel: 'qwen3.6-flash', imageModel: 'qwen-image-3.0', needsBase: 'optional' },
    openrouter: { label: 'OpenRouter', visionModel: 'qwen/qwen3.6-flash', imageModel: 'google/gemini-3.1-flash-image', needsBase: false },
    gemini: { label: 'Google Gemini', visionModel: 'gemini-2.5-flash', imageModel: 'gemini-2.5-flash-image', needsBase: false },
    openai: { label: 'OpenAI 官方', visionModel: 'gpt-4o-mini', imageModel: 'gpt-image-1', needsBase: false },
    openai_compat: { label: '自定义中转 / 兼容', visionModel: 'gpt-4o-mini', imageModel: 'gpt-image-1', needsBase: true },
  },
  _storageKey() {
    const account = localStorage.getItem('yxz-active-account') || 'guest';
    return 'yxz-ai-cloud:' + AppAPI.scope + '|' + account;
  },
  get() {
    try {
      const raw = JSON.parse(localStorage.getItem(this._storageKey()) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  },
  set(cfg) {
    const clean = {
      provider: this.PROVIDERS[cfg?.provider] ? cfg.provider : 'openrouter',
      apiKey: String(cfg?.apiKey || '').trim(),
      baseUrl: String(cfg?.baseUrl || '').trim(),
      cutoutKey: String(cfg?.cutoutKey || '').trim(),
      visionModel: String(cfg?.visionModel || '').trim(),
      imageModel: String(cfg?.imageModel || '').trim(),
    };
    if (!clean.apiKey && !clean.cutoutKey) { this.clear(); return {}; }
    if (clean.provider === 'openai_compat') {
      const rawUrl = /^https?:\/\//i.test(clean.baseUrl) ? clean.baseUrl : ('https://' + clean.baseUrl);
      let u;
      try { u = new URL(rawUrl); } catch { throw new Error('请输入有效的 HTTPS 接口地址'); }
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error('自定义接口仅支持不带参数和凭据的 HTTPS 地址');
      clean.baseUrl = u.href.replace(/\/+$/, '');
    } else if (clean.provider === 'dashscope' && clean.baseUrl) {
      const rawUrl = /^https?:\/\//i.test(clean.baseUrl) ? clean.baseUrl : ('https://' + clean.baseUrl);
      let u;
      try { u = new URL(rawUrl); } catch { throw new Error('请输入有效的百炼专属域名（HTTPS）'); }
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error('百炼专属域名仅支持不带参数和凭据的 HTTPS 地址');
      clean.baseUrl = u.origin;
    } else {
      clean.baseUrl = '';
    }
    localStorage.setItem(this._storageKey(), JSON.stringify(clean));
    return clean;
  },
  clear() { localStorage.removeItem(this._storageKey()); },
  configured() { const c = this.get(); return !!(c.apiKey || c.cutoutKey); },
  mask(v) { const s = String(v || ''); return s.length <= 8 ? (s ? '••••' : '') : s.slice(0, 4) + '••••' + s.slice(-4); },
  summary() {
    const c = this.get();
    if (!c.apiKey && !c.cutoutKey) return '';
    const label = (this.PROVIDERS[c.provider] || this.PROVIDERS.openrouter).label;
    return label + ' · 已配置';
  },
  headers(override) {
    const c = override || this.get();
    if (!c || (!c.apiKey && !c.cutoutKey)) return {};
    const h = { 'X-AI-Provider': c.provider || 'openrouter' };
    if (c.apiKey) h['X-AI-Api-Key'] = c.apiKey;
    if ((c.provider === 'openai_compat' || c.provider === 'dashscope') && c.baseUrl) h['X-AI-Base-Url'] = c.baseUrl;
    if (c.cutoutKey) h['X-AI-Cutout-Key'] = c.cutoutKey;
    if (c.visionModel) h['X-AI-Vision-Model'] = c.visionModel;
    if (c.imageModel) h['X-AI-Image-Model'] = c.imageModel;
    return h;
  },
};

window.addEventListener('DOMContentLoaded', () => {
  if (AppAPI.native) {
    const nativeApp = window.Capacitor.registerPlugin('App');
    nativeApp.addListener('backButton', ({ canGoBack }) => {
      const dialog = document.querySelector('dialog[open]');
      if (dialog) { dialog.close(); return; }
      const modal = document.querySelector('.modal-mask.show');
      if (modal) { modal.classList.remove('show'); return; }
      const sheet = document.querySelector('.sheet.show');
      if (sheet && typeof closeSheet === 'function') { closeSheet(sheet.id); return; }
      if (canGoBack) AppNav.back(); else AppNav.exit();
    });
  }
});
