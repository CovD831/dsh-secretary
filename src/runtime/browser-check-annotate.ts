/** 零依赖无损 PNG 红框标注与底部环境/SHA 说明栏合成模块（于隔离 about:blank Canvas 完成，不侵入目标页）。 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BrowserCheckAnnotatedBox, BrowserCheckAnnotationSpec, BrowserCheckAssertionResult,
  BrowserCheckEvidenceMeta, BrowserCheckHighlightSpec,
} from './browser-check-types.ts'

export interface AnnotationTarget {
  readonly selector: string
  readonly label: string
  readonly passed: boolean
}

export interface CanvasComposePayload {
  readonly rawBase64: string
  readonly vpWidth: number
  readonly vpHeight: number
  readonly status: 'pass' | 'fail'
  readonly title: string
  readonly env: string
  readonly sha?: string
  readonly httpStatus?: number
  readonly consoleCount: number
  readonly pageCount: number
  readonly netCount: number
  readonly boxes: readonly BrowserCheckAnnotatedBox[]
}

export function resolveAnnotationSpec(annotate?: boolean | BrowserCheckAnnotationSpec): BrowserCheckAnnotationSpec | undefined {
  if (!annotate) return undefined
  if (annotate === true) return { enabled: true, env: 'local' }
  if (annotate.enabled === false) return undefined
  return {
    enabled: true,
    env: annotate.env?.trim() || 'local',
    ...(annotate.title?.trim() ? { title: annotate.title.trim().slice(0, 80) } : {}),
    ...(annotate.sha?.trim() ? { sha: annotate.sha.trim() } : {}),
    ...(annotate.highlights?.length ? { highlights: annotate.highlights } : {}),
  }
}

export function buildAnnotationTargets(
  assertions: readonly BrowserCheckAssertionResult[],
  highlights?: readonly BrowserCheckHighlightSpec[],
): AnnotationTarget[] {
  const bySelector = new Map<string, AnnotationTarget>()
  for (const r of assertions) {
    const a = r.assertion
    if (a.kind !== 'selector_exists' && a.kind !== 'text_contains') continue
    if (!a.selector) continue
    const label = a.kind === 'selector_exists' ? `元素 ${a.selector}` : `文本:${a.text.slice(0, 18)}`
    bySelector.set(a.selector, { selector: a.selector, label, passed: r.passed })
  }
  for (const h of highlights ?? []) {
    const sel = h.selector.trim()
    if (!sel) continue
    const prev = bySelector.get(sel)
    bySelector.set(sel, {
      selector: sel,
      label: h.label?.trim() || prev?.label || sel,
      passed: prev ? prev.passed : true,
    })
  }
  return [...bySelector.values()].slice(0, 8)
}

export function buildCollectBoxesExpression(targets: readonly AnnotationTarget[]): string {
  return `((targets) => {
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    const out = [];
    for (const t of targets) {
      let el = null;
      try { el = document.querySelector(t.selector); } catch { el = null; }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const x1 = Math.max(0, r.left), y1 = Math.max(0, r.top);
      const x2 = Math.min(vw, r.right), y2 = Math.min(vh, r.bottom);
      if (x2 <= x1 || y2 <= y1) continue;
      out.push({
        index: out.length + 1,
        selector: t.selector,
        label: t.label,
        passed: Boolean(t.passed),
        rect: {
          x: Math.round(x1),
          y: Math.round(y1),
          width: Math.max(1, Math.round(x2 - x1)),
          height: Math.max(1, Math.round(y2 - y1)),
        },
      });
    }
    return out;
  })(${JSON.stringify(targets)})`
}

export function buildCanvasComposeExpression(payload: CanvasComposePayload): string {
  return `(async (p) => {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('PNG 解码失败'));
      img.src = 'data:image/png;base64,' + p.rawBase64;
    });
    const w = img.naturalWidth || p.vpWidth, h = img.naturalHeight || p.vpHeight;
    const sx = w / Math.max(1, p.vpWidth), sy = h / Math.max(1, p.vpHeight);
    const pad = 12, fontUi = '600 13px "PingFang SC", system-ui, sans-serif';
    const fontMeta = '12px "SF Mono", ui-monospace, monospace';
    const tmp = document.createElement('canvas').getContext('2d');
    tmp.font = fontMeta;
    const legendText = p.boxes.map((b) => '#' + b.index + ' ' + b.label).join('   ');
    const legendLines = [];
    if (legendText) {
      let cur = '';
      for (const tok of p.boxes.map((b) => '#' + b.index + ' ' + b.label)) {
        const next = cur ? cur + '   ' + tok : tok;
        if (tmp.measureText(next).width > Math.max(180, w - pad * 2) && cur) { legendLines.push(cur); cur = tok; }
        else cur = next;
      }
      if (cur) legendLines.push(cur);
    }
    const footerH = 54 + legendLines.length * 18;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h + footerH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);

    for (const b of p.boxes) {
      const rx = Math.max(2, b.rect.x * sx - 3);
      const ry = Math.max(2, b.rect.y * sy - 3);
      const rw = Math.min(w - rx - 2, b.rect.width * sx + 6);
      const rh = Math.min(h - ry - 2, b.rect.height * sy + 6);
      ctx.save();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 4;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.strokeStyle = '#E11D48';
      ctx.lineWidth = 2.5;
      if (!b.passed) ctx.setLineDash([6, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      const tag = '#' + b.index;
      ctx.font = 'bold 12px system-ui, sans-serif';
      const tw = Math.max(22, ctx.measureText(tag).width + 10);
      const ty = ry >= 22 ? ry - 20 : Math.min(h - 20, ry + 4);
      const tx = Math.min(w - tw - 2, rx);
      ctx.fillStyle = '#E11D48';
      ctx.fillRect(tx, ty, tw, 18);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(tag, tx + 5, ty + 13);
      ctx.restore();
    }

    ctx.fillStyle = '#18181b';
    ctx.fillRect(0, h, w, footerH);
    ctx.fillStyle = p.status === 'pass' ? '#10b981' : '#E11D48';
    ctx.fillRect(0, h, w, 3);
    const badge = p.status === 'pass' ? 'PASS' : 'FAIL';
    ctx.font = 'bold 12px system-ui, sans-serif';
    const bw = ctx.measureText(badge).width + 14;
    ctx.fillRect(pad, h + 11, bw, 20);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(badge, pad + 7, h + 25);
    ctx.font = fontUi;
    ctx.fillStyle = '#f4f4f5';
    ctx.fillText(p.title || '网页验真图证', pad + bw + 8, h + 26, Math.max(80, w - pad * 2 - bw - 8));
    ctx.font = fontMeta;
    ctx.fillStyle = '#d4d4d8';
    const meta = 'ENV: ' + p.env + '  |  SHA: ' + (p.sha || 'n/a') + '  |  ' + p.vpWidth + 'x' + p.vpHeight
      + '  |  HTTP ' + (p.httpStatus ?? '-') + '  |  err=' + (p.consoleCount + p.pageCount + p.netCount);
    ctx.fillText(meta, pad, h + 46, Math.max(120, w - pad * 2));
    legendLines.forEach((line, idx) => {
      ctx.fillStyle = '#fda4af';
      ctx.fillText(line, pad, h + 65 + idx * 18, Math.max(120, w - pad * 2));
    });
    return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
  })(${JSON.stringify(payload)})`
}

export async function composeAnnotatedPngViaCdp(
  cdp: {
    readonly send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
    readonly waitForEvent: (method: string) => Promise<Record<string, unknown>>
  },
  payload: CanvasComposePayload,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const blankLoaded = Promise.race([
      cdp.waitForEvent('Page.loadEventFired').catch(() => undefined),
      new Promise<void>(r => { const t = setTimeout(r, 1000); t.unref?.() }),
    ])
    await cdp.send('Page.navigate', { url: 'about:blank' })
    await blankLoaded
    if (signal.aborted) return undefined
    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: buildCanvasComposeExpression(payload),
      awaitPromise: true,
      returnByValue: true,
    })
    const out = (evalRes['result'] as { value?: unknown } | undefined)?.value
    return typeof out === 'string' && out.length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

function pruneEvidencePngs(dir: string, keep = 100): void {
  try {
    const pngs = readdirSync(dir)
      .filter(f => f.endsWith('.png'))
      .map(f => { try { return { f, mtimeMs: statSync(join(dir, f)).mtimeMs } } catch { return { f, mtimeMs: 0 } } })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const old of pngs.slice(keep)) rmSync(join(dir, old.f), { force: true })
  } catch { /* ignore */ }
}

export async function captureEvidenceScreenshot(input: {
  readonly cdp: {
    readonly send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
    readonly waitForEvent: (method: string) => Promise<Record<string, unknown>>
  }
  readonly stateDir: string
  readonly annotate?: boolean | BrowserCheckAnnotationSpec
  readonly assertions: readonly BrowserCheckAssertionResult[]
  readonly vpWidth: number
  readonly vpHeight: number
  readonly failed: boolean
  readonly httpStatus?: number
  readonly consoleCount: number
  readonly pageCount: number
  readonly netCount: number
  readonly stopCollecting: () => void
  readonly signal: AbortSignal
  readonly nowIso: string
}): Promise<{
  readonly screenshotFile?: string
  readonly annotated?: boolean
  readonly annotatedBoxes?: BrowserCheckAnnotatedBox[]
  readonly evidenceMeta?: BrowserCheckEvidenceMeta
}> {
  const annSpec = resolveAnnotationSpec(input.annotate)
  let annotatedBoxes: BrowserCheckAnnotatedBox[] | undefined
  if (annSpec) {
    const targets = buildAnnotationTargets(input.assertions, annSpec.highlights)
    if (targets.length > 0) {
      const boxRes = await input.cdp.send('Runtime.evaluate', { expression: buildCollectBoxesExpression(targets), returnByValue: true }).catch(() => undefined)
      const boxVal = (boxRes?.['result'] as { value?: unknown } | undefined)?.value
      if (Array.isArray(boxVal)) annotatedBoxes = boxVal as BrowserCheckAnnotatedBox[]
    }
  }
  const shot = await input.cdp.send('Page.captureScreenshot', { format: 'png' })
  input.stopCollecting()
  if (typeof shot['data'] !== 'string' || !shot['data']) return {}
  let pngBase64 = shot['data']
  let annotated: boolean | undefined
  let evidenceMeta: BrowserCheckEvidenceMeta | undefined
  if (annSpec) {
    const composed = await composeAnnotatedPngViaCdp(input.cdp, {
      rawBase64: pngBase64, vpWidth: input.vpWidth, vpHeight: input.vpHeight, status: input.failed ? 'fail' : 'pass',
      title: annSpec.title ?? '网页验真图证', env: annSpec.env ?? 'local',
      ...(annSpec.sha ? { sha: annSpec.sha } : {}), ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      consoleCount: input.consoleCount, pageCount: input.pageCount, netCount: input.netCount,
      boxes: annotatedBoxes ?? [],
    }, input.signal)
    if (composed) { pngBase64 = composed; annotated = true } else annotated = false
    evidenceMeta = {
      env: annSpec.env ?? 'local', ...(annSpec.sha ? { sha: annSpec.sha } : {}),
      viewport: `${input.vpWidth}×${input.vpHeight}`, capturedAt: input.nowIso,
    }
  }
  const dir = join(input.stateDir, 'browser-checks')
  mkdirSync(dir, { recursive: true })
  const screenshotFile = `bc-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.png`
  writeFileSync(join(dir, screenshotFile), Buffer.from(pngBase64, 'base64'))
  pruneEvidencePngs(dir)
  return {
    screenshotFile,
    ...(annotated !== undefined ? { annotated } : {}),
    ...(annotatedBoxes ? { annotatedBoxes } : {}),
    ...(evidenceMeta ? { evidenceMeta } : {}),
  }
}
