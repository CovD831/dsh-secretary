export const EGO_RESULT_MARKER = '__DSH_EGO_JSON__:'

const HELPER_SCRIPT_PRELUDE = `
const emit = (obj) => console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify(obj));
const snapshotOpts = (s) => (s === "full_page" ? { scope: "full_page" } : { scope: "only_within_viewport" });
const ensureAgentTab = async (task, preferred) => {
  const tabs = await task.tabs();
  const labeled = tabs.filter((t) => Boolean(t.label));
  const chosen = preferred
    ? labeled.find((t) => t.label === preferred)
    : (labeled.find((t) => t.active && t.openedBy !== "unknown") || labeled.find((t) => t.openedBy !== "unknown"));
  if (!chosen) {
    const userHit = preferred ? labeled.find((t) => t.label === preferred && t.openedBy === "unknown") : undefined;
    if (userHit) throw new Error("EGO_USER_TAB_FORBIDDEN: 拒绝操作 (user) 用户标签页");
    const targetLabel = preferred || "p1";
    const page = task.page(targetLabel);
    return { page, label: page.label || targetLabel };
  }
  if (chosen.openedBy === "unknown") throw new Error("EGO_USER_TAB_FORBIDDEN: 拒绝操作 (user) 用户标签页");
  const page = chosen.page || task.page(chosen.label);
  return { page, label: page.label || chosen.label || preferred || "p1" };
};
const resolveSpace = async (name, createIfMissing) => {
  const entry = (await listTaskSpaces()).find((s) => s.name === name);
  if (!entry) { if (!createIfMissing) throw new Error("EGO_SPACE_NOT_FOUND: " + name); return createTaskSpace(name); }
  if (entry.ownership === "user") throw new Error("EGO_USER_SPACE_FORBIDDEN: 拒绝接管用户空间 " + name);
  if (entry.ownership === "agentDelegatedToUser") throw new Error("EGO_SPACE_IN_USER_CONTROL: 请先完成人工接力确认");
  return useTaskSpace(name);
};
const finishAgentOnly = async (t) => {
  const keep = (await t.tabs()).filter((x) => Boolean(x.label) && x.openedBy === "unknown").map((x) => x.label);
  await t.finish({ keep });
  return keep;
};
const inspectMeta = async (page, target) => {
  try {
    if (/^css=/i.test(target) || (/^[#.[a-zA-Z]/.test(target) && !/^(?:@|ref=|loc=|text=|xpath=)/i.test(target))) {
      const sel = target.replace(/^css=/i, "");
      const meta = await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return { known: false, reason: "element_not_found" };
        const form = el.closest("form");
        const hasPw = Boolean((form || document).querySelector('input[type="password"]'));
        return { known: true, tagName: (el.tagName || "").toLowerCase(), type: (el.getAttribute("type") || "").toLowerCase(), role: (el.getAttribute("role") || "").toLowerCase(), innerText: (el.innerText || el.textContent || "").trim().slice(0, 200), ariaLabel: (el.getAttribute("aria-label") || "").trim().slice(0, 200), name: (el.getAttribute("name") || "").trim().slice(0, 120), formAction: (el.getAttribute("formaction") || form?.getAttribute("action") || "").trim().slice(0, 240), inForm: Boolean(form), hasPasswordInput: hasPw };
      }, sel);
      if (meta && meta.known) return meta;
    }
    if (/^(?:@|ref=|loc=)/i.test(target)) {
      const sub = String(await page.snapshot({ scope: "subtree", root: target }) || "").trim();
      if (sub) {
        const firstLine = sub.split(/\\r?\\n/, 1)[0] || "";
        const rm = /^\\s*(?:-\\s+)?([a-zA-Z_-]+)/.exec(firstLine);
        return { known: true, role: (rm?.[1] || "").toLowerCase(), innerText: firstLine.slice(0, 200), ariaLabel: sub.slice(0, 200), inForm: false, hasPasswordInput: /\\bpassword\\b|密码/i.test(sub) };
      }
    }
    return { known: false, reason: "uninspectable_target" };
  } catch (err) { return { known: false, reason: String(err?.message || err).slice(0, 120) }; }
};`

export function compileEgoScript(op: string, payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify({ op, ...payload }), 'utf8').toString('base64')
  return [
    `const ARGS = JSON.parse(Buffer.from("${b64}", "base64").toString("utf8"));`,
    HELPER_SCRIPT_PRELUDE,
    `try {`,
    `  if (ARGS.op === "open") { const t = await resolveSpace(ARGS.spaceName, true); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); await p.goto(ARGS.url); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { snapshot: await p.snapshot(snapshotOpts(ARGS.scope)) } }); }`,
    `  else if (ARGS.op === "snapshot") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { snapshot: await p.snapshot(snapshotOpts(ARGS.scope)) } }); }`,
    `  else if (ARGS.op === "screenshot") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); const saved = await p.screenshot({ path: ARGS.path }); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { path: saved || ARGS.path } }); }`,
    `  else if (ARGS.op === "inspect") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { meta: await inspectMeta(p, ARGS.target) } }); }`,
    `  else if (ARGS.op === "act") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); if (ARGS.action === "click") await p.click(ARGS.target); else if (ARGS.action === "dblclick") await p.dblclick(ARGS.target); else if (ARGS.action === "fill") await p.fill(ARGS.target, ARGS.value ?? ""); else if (ARGS.action === "selectOption") await p.selectOption(ARGS.target, ARGS.value ?? ""); else if (ARGS.action === "hover") await p.hover(ARGS.target); else if (ARGS.action === "focus") await p.focus(ARGS.target); else if (ARGS.action === "press") await p.press(ARGS.target, ARGS.value ?? "Enter"); else throw new Error("UNSUPPORTED_ACTION: " + ARGS.action); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { snapshot: await p.snapshot(snapshotOpts(ARGS.scope)) } }); }`,
    `  else if (ARGS.op === "upload") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); await p.setInputFiles(ARGS.target, ARGS.files); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { snapshot: await p.snapshot(snapshotOpts(ARGS.scope)) } }); }`,
    `  else if (ARGS.op === "handoff") { const t = await resolveSpace(ARGS.spaceName, false); await t.handOff(); emit({ ok: true, spaceName: ARGS.spaceName, data: { handedOff: true } }); }`,
    `  else if (ARGS.op === "takeover") { const e = (await listTaskSpaces()).find((s) => s.name === ARGS.spaceName); if (!e) { if (ARGS.ifExists) { emit({ ok: true, spaceName: ARGS.spaceName, data: { spaceMissing: true } }); } else throw new Error("EGO_USER_SPACE_FORBIDDEN: 拒绝接管用户空间 " + ARGS.spaceName); } else if (e.ownership === "user") throw new Error("EGO_USER_SPACE_FORBIDDEN: 拒绝接管用户空间 " + ARGS.spaceName); else { const t = e.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(ARGS.spaceName) : await useTaskSpace(ARGS.spaceName); const { page: p, label } = await ensureAgentTab(t, ARGS.tab); emit({ ok: true, spaceName: ARGS.spaceName, url: await p.url(), title: await p.title(), tab: label, data: { snapshot: await p.snapshot(snapshotOpts(ARGS.scope)) } }); } }`,
    `  else if (ARGS.op === "finish") { const t = await resolveSpace(ARGS.spaceName, false); const keep = await finishAgentOnly(t); emit({ ok: true, spaceName: ARGS.spaceName, data: { finished: true, keptUserTabs: keep } }); }`,
    `  else if (ARGS.op === "reset_blank") { const t = await resolveSpace(ARGS.spaceName, false); const { page: p } = await ensureAgentTab(t, ARGS.tab); await p.goto("about:blank"); emit({ ok: true, spaceName: ARGS.spaceName, url: "about:blank" }); }`,
    `  else if (ARGS.op === "cleanup") { const list = (await listTaskSpaces()).filter((s) => s.name && s.name.startsWith(ARGS.prefix) && s.ownership !== "user"); const cleaned = []; for (const s of list) { try { const t = await useTaskSpace(s.name); await finishAgentOnly(t); cleaned.push(s.name); } catch {} } emit({ ok: true, data: { cleaned } }); }`,
    `  else throw new Error("UNKNOWN_OP: " + ARGS.op);`,
    `} catch (err) { emit({ ok: false, error: String(err?.message || err) }); }`,
  ].join('\n')
}
