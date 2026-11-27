// Safe rendering for the screen. Every value that comes from a record is hostile: it is escaped as text by the
// html tag, and the result is turned into elements by an inert parser, never by innerHTML. Loaded before the other scripts.
(function () {
  class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };
  const esc = (v) => String(v ?? "").replace(/[&<>"'`]/g, (c) => ESC[c]);
  const part = (v) => (v instanceof Safe ? v.s : Array.isArray(v) ? v.map(part).join("") : esc(v));
  /** Template tag: every interpolated value is escaped unless it is itself the result of this tag. */
  function html(strings, ...vals) {
    let out = strings[0];
    vals.forEach((v, i) => { out += part(v) + strings[i + 1]; });
    return new Safe(out);
  }
  /** Joins safe fragments with a constant separator. */
  function joinSafe(list, sep) { return new Safe(list.map(part).join(sep)); }
  /** Replaces the children of el with the elements the safe fragment describes. ctx names the parent a fragment needs (tbody for table rows). */
  function mount(el, safe, ctx) {
    if (!(safe instanceof Safe)) throw new Error("mount takes the result of the html tag");
    const wrapped = ctx === "tbody" ? `<table><tbody>${safe.s}</tbody></table>` : `<body>${safe.s}</body>`;
    const doc = new DOMParser().parseFromString(wrapped, "text/html");
    const root = ctx === "tbody" ? doc.querySelector("tbody") : doc.body;
    el.replaceChildren(...Array.from(root.childNodes, (n) => document.importNode(n, true)));
  }
  window.OBSDOM = { html, mount, joinSafe, esc, Safe };

  // Clicks are wired here, not in attributes, so the page needs no inline script.
  const ACTS = new Set(["setView", "setMode", "toggleHelp", "toggleSidebar", "resumeSingleScroll"]);
  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const act = t.closest("[data-act]");
    if (act) {
      const name = act.getAttribute("data-act");
      if (name === "closeHelpOnBackdrop") { if (e.target === act && typeof window.toggleHelp === "function") window.toggleHelp(); return; }
      if (ACTS.has(name) && typeof window[name] === "function") window[name](act.getAttribute("data-arg") ?? undefined);
      return;
    }
    const copy = t.closest("[data-copy-event]");
    if (copy) { e.stopPropagation(); window.OBS?.copyEvent?.(copy.getAttribute("data-copy-event")); return; }
    const wrap = t.closest("[data-wrap-toggle]");
    if (wrap) {
      e.stopPropagation();
      const p = wrap.parentElement?.querySelector("pre");
      if (p) { p.style.whiteSpace = p.style.whiteSpace === "pre-wrap" ? "pre" : "pre-wrap"; wrap.textContent = p.style.whiteSpace === "pre-wrap" ? "↩" : "→"; }
      return;
    }
    const close = t.closest("[data-lane-close]");
    if (close) { e.stopPropagation(); window.__swimlaneToggle?.(close.getAttribute("data-lane-close")); }
  }, true);
})();
