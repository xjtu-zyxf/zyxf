import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import api, {
  aiSearch,
  confirmAccountMerge,
  exchangeOAuthCode,
  getAccountMergePreview,
  startOAuthBind,
  unbindAuthIdentity,
  uploadFile,
} from '../api.js';
import { TOKEN_KEY, getToken, setToken } from '../ui.js';

const origFetch = global.fetch;
const origXHR = global.XMLHttpRequest;

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  global.fetch = origFetch;
  global.XMLHttpRequest = origXHR;
});

function mockFetchJson({ ok = true, status = 200, data = {} } = {}) {
  const fn = vi.fn(async () => ({
    ok,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => data,
  }));
  global.fetch = fn;
  return fn;
}

describe('api fetch wrapper', () => {
  test('attaches Bearer token when present', async () => {
    setToken('secret-token');
    const fetchMock = mockFetchJson({ data: { ok: true } });

    await api.get('/auth/me');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/me');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer secret-token');
  });

  test('does not attach Authorization without a token', async () => {
    const fetchMock = mockFetchJson({ data: { ok: true } });

    await api.get('/folders/tree');

    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBeUndefined();
  });

  test('serializes non-null query params and skips null/undefined', async () => {
    const fetchMock = mockFetchJson({ data: { items: [] } });

    await api.get('/folders/0/contents', { params: { sort: 'name', order: 'asc', empty: null, undef: undefined } });

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/folders/0/contents?sort=name&order=asc');
  });

  test('on 401 clears token, dispatches auth:expired, and throws error with response shape', async () => {
    setToken('expired');
    const onExpired = vi.fn();
    window.addEventListener('auth:expired', onExpired);
    mockFetchJson({ ok: false, status: 401, data: { error: '请先登录' } });

    try {
      await expect(api.get('/auth/me')).rejects.toMatchObject({
        message: '请先登录',
        response: { status: 401, data: { error: '请先登录' } },
      });
      expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
      expect(onExpired).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('auth:expired', onExpired);
    }
  });

  test('non-401 errors keep token and reject with response shape', async () => {
    setToken('keep');
    mockFetchJson({ ok: false, status: 500, data: { error: '服务器错误' } });

    await expect(api.get('/stats')).rejects.toMatchObject({
      message: '服务器错误',
      response: { status: 500 },
    });
    expect(getToken()).toBe('keep');
  });
});

describe('oauth helpers', () => {
  test('exchangeOAuthCode posts auth_code to /auth/oauth/exchange', async () => {
    const fetchMock = mockFetchJson({
      data: { token: 't', user: { id: 'usr_01JHR4V9X8M2N7P3Q5R6S8T9VW' } },
    });
    const data = await exchangeOAuthCode('code_abc');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/oauth/exchange');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ auth_code: 'code_abc' });
    expect(data.user.id).toBe('usr_01JHR4V9X8M2N7P3Q5R6S8T9VW');
  });

  test('startOAuthBind and unbindAuthIdentity hit the expected endpoints', async () => {
    setToken('tok');
    const fetchMock = mockFetchJson({ data: { authorizeUrl: 'https://graph.qq.com/oauth2.0/authorize' } });
    const started = await startOAuthBind('qq');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/oauth/qq/bind-start');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(started.authorizeUrl).toContain('graph.qq.com');

    mockFetchJson({ data: { user: { id: 'usr_01', identities: [{ provider: 'github' }] } } });
    const unbound = await unbindAuthIdentity('qq');
    expect(unbound.user.identities[0].provider).toBe('github');
  });

  test('account merge helpers hit the expected endpoints', async () => {
    setToken('tok');
    const previewFetch = mockFetchJson({
      data: { merge: { provider: 'github', target: { display_name: 'Alice' }, source: { display_name: 'Bob' } } },
    });
    const preview = await getAccountMergePreview('ticket/with chars');
    expect(previewFetch.mock.calls[0][0]).toBe('/api/auth/merge/ticket%2Fwith%20chars');
    expect(previewFetch.mock.calls[0][1].method).toBe('GET');
    expect(preview.source.display_name).toBe('Bob');

    const confirmFetch = mockFetchJson({ data: { auth_code: 'merge_code' } });
    const confirmed = await confirmAccountMerge('ticket123');
    expect(confirmFetch.mock.calls[0][0]).toBe('/api/auth/merge/ticket123');
    expect(confirmFetch.mock.calls[0][1].method).toBe('POST');
    expect(confirmed.authCode).toBe('merge_code');
  });
});

describe('uploadFile (XHR)', () => {
  function installMockXHR({ status = 200, responseText = '{"id":42,"name":"a.pdf"}' } = {}) {
    const record = { headers: {}, sent: null, method: null, url: null };
    global.XMLHttpRequest = class MockXHR {
      constructor() {
        this.upload = {};
        this.status = status;
        this.responseText = responseText;
      }
      open(method, url) {
        record.method = method;
        record.url = url;
      }
      setRequestHeader(k, v) {
        record.headers[k] = v;
      }
      send(body) {
        record.sent = body;
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
        this.onload?.();
      }
    };
    return record;
  }

  test('streams file via PUT /files/upload with auth header and progress', async () => {
    setToken('upload-tok');
    const rec = installMockXHR();
    const onProgress = vi.fn();
    const file = new File(['x'], 'a.pdf', { type: 'application/pdf' });

    const result = await uploadFile({ file, folderId: 1, onProgress });

    expect(rec.method).toBe('PUT');
    expect(rec.url).toBe('/api/files/upload?filename=a.pdf&folder_id=1&size=1');
    expect(rec.headers['Content-Type']).toBe('application/octet-stream');
    expect(rec.headers.Authorization).toBe('Bearer upload-tok');
    expect(rec.sent).toBe(file);
    expect(onProgress).toHaveBeenCalledWith(50);
    expect(result).toEqual({ id: 42, name: 'a.pdf' });
  });

  test('omits folder_id when uploading to root', async () => {
    const rec = installMockXHR({ responseText: '{"id":7}' });
    const file = new File(['abc'], 'note.txt', { type: 'text/plain' });

    await uploadFile({ file, folderId: null });
    expect(rec.url).toBe('/api/files/upload?filename=note.txt&size=3');
  });

  test('clears token and throws on 401 upload response', async () => {
    setToken('expired');
    installMockXHR({ status: 401, responseText: '{"error":"未授权"}' });
    const onExpired = vi.fn();
    window.addEventListener('auth:expired', onExpired);
    const file = new File(['x'], 'a.pdf');

    try {
      await expect(uploadFile({ file, folderId: 0 })).rejects.toMatchObject({
        message: '未授权',
        response: { status: 401 },
      });
      expect(getToken()).toBeNull();
      expect(onExpired).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('auth:expired', onExpired);
    }
  });
});

describe('aiSearch', () => {
  test('请求 /api/search/ai 并返回 files 列表', async () => {
    const fetchMock = mockFetchJson({ data: { files: [{ id: 1, name: 'a.pdf' }], total: 1 } });
    const files = await aiSearch('高数');
    expect(files).toEqual([{ id: 1, name: 'a.pdf' }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/search/ai?q=%E9%AB%98%E6%95%B0');
    expect(init.method).toBe('GET');
  });

  test('缺少 files 数组时回落为空数组', async () => {
    mockFetchJson({ data: {} });
    await expect(aiSearch('高数')).resolves.toEqual([]);
    mockFetchJson({ data: { files: 'bad' } });
    await expect(aiSearch('高数')).resolves.toEqual([]);
  });

  test('后端错误抛出后端文案', async () => {
    mockFetchJson({ ok: false, status: 502, data: { error: 'AI 搜索暂时不可用，请稍后再试' } });
    await expect(aiSearch('高数')).rejects.toThrow('AI 搜索暂时不可用，请稍后再试');
  });
});
