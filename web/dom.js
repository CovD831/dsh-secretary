/** 零构建 DOM 助手：CSP 合规元素构造、保活 Keyed 增量补丁、格式化器与两步确认按钮。 */

const ALLOWED_ROOT_CSS_VARS = new Set(['--rail-w', '--composer-h'])

/** 创建 DOM 节点，禁止写入内联 style 或 cssText。 */
export function el(tag, props, ...children) {
  const node = document.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue
      const lk = k.toLowerCase()
      if (lk === 'style' || lk === 'csstext') continue
      if (k === 'className') node.className = String(v)
      else if (k === 'textContent') node.textContent = String(v)
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv)
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v)
      } else if (k in node && k !== 'list') {
        node[k] = v
      } else {
        node.setAttribute(k, v === true ? '' : String(v))
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue
    const item = (typeof child === 'string' || typeof child === 'number')
      ? document.createTextNode(String(child))
      : child
    node.append(item)
  }
  return node
}

/**
 * Keyed 增量补丁：复用已有节点以保留 <details> 展开态、滚动位、选区与焦点。
 */
export function keyedPatch(container, items, keyFn, createNode, updateNode) {
  const existingByKey = new Map()
  for (const child of [...container.children]) {
    const k = child.dataset?.patchKey
    if (k !== undefined) existingByKey.set(k, child)
    else child.remove()
  }

  const nextKeys = new Set()
  const orderedNodes = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const key = String(keyFn(item, i))
    nextKeys.add(key)
    let node = existingByKey.get(key)
    if (node) {
      if (updateNode) updateNode(node, item, i)
    } else {
      node = createNode(item, i)
      if (node.dataset) node.dataset.patchKey = key
    }
    orderedNodes.push(node)
  }

  for (const [k, oldNode] of existingByKey.entries()) {
    if (!nextKeys.has(k)) oldNode.remove()
  }

  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null)
  const activeEl = doc?.activeElement || null

  for (let i = 0; i < orderedNodes.length; i++) {
    const target = orderedNodes[i]
    const currentAtSlot = container.children[i] || null
    if (currentAtSlot !== target) {
      const hadFocus = activeEl && (target === activeEl || (target.contains && target.contains(activeEl)))
      container.insertBefore(target, currentAtSlot)
      if (hadFocus && typeof activeEl.focus === 'function') activeEl.focus()
    }
  }
}

/** 仅允许通过 CSP3 CSSOM 更新白名单纯几何根变量。 */
export function setRootCssVar(name, value) {
  if (!ALLOWED_ROOT_CSS_VARS.has(name)) {
    throw new Error(`Disallowed root CSS variable: ${name}`)
  }
  document.documentElement.style.setProperty(name, String(value))
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSec = Math.floor(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}m ${secs}s`
}

export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return ''
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export function formatCost(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return ''
  if (usd === 0) return '$0.00'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

/** 创建就地两步确认按钮（无原生弹窗）。 */
export function createConfirmButton({
  label,
  confirmLabel = '确认？',
  onConfirm,
  className = 'btn btn-ghost',
  armedClassName = 'is-armed',
  timeoutMs = 3000,
  disabled = false,
}) {
  let armed = false
  let timer = null

  const btn = el('button', {
    type: 'button',
    className,
    disabled,
  }, label)

  const disarm = () => {
    if (timer) { clearTimeout(timer); timer = null }
    if (!armed) return
    armed = false
    btn.textContent = label
    btn.classList.remove(armedClassName)
    delete btn.dataset.armed
  }

  btn.addEventListener('click', () => {
    if (btn.disabled) return
    if (!armed) {
      armed = true
      btn.textContent = confirmLabel
      btn.classList.add(armedClassName)
      btn.dataset.armed = 'true'
      timer = setTimeout(disarm, timeoutMs)
      return
    }
    disarm()
    if (typeof onConfirm === 'function') onConfirm()
  })

  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && armed) {
      e.stopPropagation()
      disarm()
    }
  })

  return btn
}
