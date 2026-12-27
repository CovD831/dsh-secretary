/** 宿主侧 browser-check 确定性稳帧栅栏（CSP 安全：禁内联样式注入，同步动画终态并等待字体与视口图片）。 */

export function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('等待已中止')); return }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new Error('等待已中止或超时')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function applyDeterministicBrowserMedia(
  cdp: { readonly send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>> },
  keepAnimations?: boolean,
): Promise<void> {
  if (keepAnimations) return
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  }).catch(() => undefined)
}

export function buildSettlePageExpression(opts: { readonly keepAnimations?: boolean; readonly innerTimeoutMs: number }): string {
  const payload = {
    keepAnimations: Boolean(opts.keepAnimations),
    innerTimeoutMs: Math.max(20, Math.floor(opts.innerTimeoutMs)),
  }
  return `(async (cfg) => {
    const waitCore = async () => {
      try {
        if (document.fonts && document.fonts.ready) {
          await Promise.resolve(document.fonts.ready).catch(() => {});
        }
      } catch {}
      try {
        const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
        const imgs = Array.from(document.images || []).filter((img) => {
          if (img.complete || !(img.currentSrc || img.getAttribute('src'))) return false;
          const r = img.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
        });
        if (imgs.length) {
          await Promise.all(imgs.map((img) => new Promise((res) => {
            const done = () => res(true);
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
          })));
        }
      } catch {}
      if (!cfg.keepAnimations && typeof document.getAnimations === 'function') {
        try {
          for (const anim of document.getAnimations()) {
            try { anim.finish(); } catch { try { anim.cancel(); } catch {} }
          }
        } catch {}
      }
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res(true))));
      return true;
    };
    let timer;
    try {
      await Promise.race([
        waitCore(),
        new Promise((res) => { timer = setTimeout(() => res(false), cfg.innerTimeoutMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return true;
  })(${JSON.stringify(payload)})`
}

export async function settleBrowserPageForCapture(
  cdp: { readonly send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>> },
  opts: { readonly keepAnimations?: boolean; readonly timeoutMs?: number; readonly signal: AbortSignal },
): Promise<void> {
  const budget = opts.timeoutMs ?? 1200
  if (budget <= 0 || opts.signal.aborted) return
  const localAc = new AbortController()
  const onExtAbort = () => localAc.abort(opts.signal.reason)
  opts.signal.addEventListener('abort', onExtAbort, { once: true })
  try {
    const expr = buildSettlePageExpression({
      ...(opts.keepAnimations !== undefined ? { keepAnimations: opts.keepAnimations } : {}),
      innerTimeoutMs: Math.max(40, budget - 40),
    })
    await Promise.race([
      cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).catch((err) => {
        if (opts.signal.aborted) throw err
      }),
      delayWithSignal(budget, localAc.signal).catch((err) => {
        if (opts.signal.aborted) throw err
      }),
    ])
  } finally {
    localAc.abort()
    opts.signal.removeEventListener('abort', onExtAbort)
  }
}
