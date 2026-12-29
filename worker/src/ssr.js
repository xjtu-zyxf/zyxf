/**
 * 首屏目录数据预注入（issue #162）。
 *
 * 把完整目录 payload 内联为 <script type="application/json" id="boot-contents">，
 * 客户端启动前写入 resource.js 缓存，React 首次渲染即可直出列表、无需等待二次 API 请求。
 * 不再预渲染静态 #boot-list：JS 启动前 #root 保持为空，避免简版列表与真实界面不一致造成闪屏。
 */

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function injectBootContentsIntoHtml(html, folderId, payload) {
  if (!html || !payload) return html;

  const key = `contents:${folderId}:manual:asc`;
  const dataScript = `<script type="application/json" id="boot-contents">${safeJsonForScript({ key, data: payload })}</script>`;
  if (html.includes('<script type="module"')) {
    return html.replace('<script type="module"', `${dataScript}\n    <script type="module"`);
  }
  if (html.includes('</body>')) {
    return html.replace('</body>', `${dataScript}\n  </body>`);
  }
  return html;
}
