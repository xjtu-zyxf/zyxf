import { useCallback, useEffect, useRef, useState } from 'react';
import { aiSearch } from '../api.js';

/* ─────────────────────────────────────────────────────────
 * AI 搜索：搜索候选框顶部的一次性检索（走服务端 Cloudflare AI Search 绑定）。
 * 状态机 idle → loading → done / error；接口直接返回命中资料列表，
 * 卡片只展示命中条目（见 AiSearchCard）。
 * ───────────────────────────────────────────────────────── */

export function useAiSearch() {
  const [status, setStatus] = useState('idle');
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const abortRef = useRef(null);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /** 回到入口态（关键词变了、用户清空搜索时调用）。 */
  const reset = useCallback(() => {
    stop();
    setStatus('idle');
    setItems(null);
    setError('');
  }, [stop]);

  // BUG-61：卸载时中止在途流，否则 SSE 继续消费、对已卸载组件 setState。
  useEffect(() => () => stop(), [stop]);

  const run = useCallback(
    async (query) => {
      const question = (query || '').trim();
      if (!question) return;
      stop();
      const abort = new AbortController();
      abortRef.current = abort;
      setStatus('loading');
      setItems(null);
      setError('');

      try {
        const files = await aiSearch(question, { signal: abort.signal });
        // 中止后已 resolve 的 Promise 仍会走到这里，所以要判「这轮是否还有效」。
        if (abortRef.current === abort && !abort.signal.aborted) setItems(files);
        if (abortRef.current === abort) setStatus('done');
      } catch (err) {
        // 只有 abortRef 已被清空/换人（reset、发起了下一轮、卸载）才彻底丢弃。
        if (abortRef.current !== abort) return;
        // 关键词被改动引起的中止不算失败：状态已由 reset 接管，别再落一条错误。
        if (err.name !== 'AbortError') {
          setError(err.message);
          setStatus('error');
        }
      } finally {
        if (abortRef.current === abort) abortRef.current = null;
      }
    },
    [stop]
  );

  return { status, items, error, run, reset };
}
