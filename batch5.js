(function () {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function readJson(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function writeJson(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  function ctx() { return window.TrackerBatch5Ctx || null; }
  function todayIso() {
    var c = ctx();
    if (c && c.todayCT) return c.todayCT();
    return new Date().toISOString().slice(0, 10);
  }
  function fmtDate(iso) {
    var c = ctx();
    if (c && c.readableDate && iso) return c.readableDate(iso) || iso;
    return iso || "";
  }
  function camp() {
    var c = ctx();
    var d = c && c.getData && c.getData();
    return (d && d.meta && d.meta.campaign) || {};
  }
  function bills() {
    var c = ctx();
    var d = c && c.getData && c.getData();
    return (d && d.bills) || [];
  }
  function billById(id) { return bills().find(function (b) { return b.id === id; }) || null; }
  function bc(id) { return (camp().bills || {})[id] || {}; }
  function triage(b) { var c = ctx(); return c && c.getTriage ? c.getTriage(b) : "inbox"; }
  function companions(b) {
    var raw = b.companion_bills || b.companions || b.companion_bill || "";
    return Array.isArray(raw) ? raw.filter(Boolean) : (raw ? [String(raw)] : []);
  }
  function normNum(n) { return String(n || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^([A-Z]+)0+(\d)/, "$1$2"); }
  // Group companion bills (House/Senate cross-filings) so each pair counts once.
  function companionGroups(list) {
    var byKey = {};
    list.forEach(function (b) { byKey[(b.jurisdiction || "") + "|" + normNum(b.number)] = b; });
    var parent = {};
    function find(x) { while (parent[x] && parent[x] !== x) x = parent[x]; return x; }
    list.forEach(function (b) { parent[b.id] = b.id; });
    list.forEach(function (b) {
      companions(b).forEach(function (cn) {
        var other = byKey[(b.jurisdiction || "") + "|" + normNum(cn)];
        if (other && other.id !== b.id) {
          var ra = find(b.id), rb = find(other.id);
          if (ra !== rb) parent[ra] = rb;
        }
      });
    });
    var groups = {};
    list.forEach(function (b) { var r = find(b.id); (groups[r] = groups[r] || []).push(b); });
    return Object.keys(groups).map(function (k) { return groups[k]; });
  }
  function groupLabel(g) {
    return g.map(function (b) { return (b.jurisdiction || "") + " " + (b.number || ""); }).join(" / ");
  }

  // ---------- Modal helper ----------
  function openModal(title, html, wide) {
    var old = document.getElementById("b5-modal-backdrop");
    if (old) old.remove();
    var div = document.createElement("div");
    div.id = "b5-modal-backdrop";
    div.className = "tf-modal-backdrop b5-modal-backdrop";
    div.innerHTML = '<div class="tf-modal' + (wide ? " tf-modal-wide" : "") + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<div class="tf-modal-head no-print"><h3>' + esc(title) + '</h3><button type="button" class="tf-modal-close" aria-label="Close">&times;</button></div>' +
      '<div class="tf-modal-body">' + html + '</div></div>';
    document.body.appendChild(div);
    div.addEventListener("click", function (e) { if (e.target === div || e.target.closest(".tf-modal-close")) div.remove(); });
    return div;
  }

  function syncPost(payload) {
    var c = ctx();
    var cfg = c && c.syncConfig ? c.syncConfig() : {};
    if (!cfg.url) return Promise.resolve({ ok: false, error: "Sync URL not configured" });
    return fetch(cfg.url, { method: "POST", body: JSON.stringify(Object.assign({ token: cfg.token || "" }, payload)) })
      .then(function (r) { return r.json(); })
      .catch(function (err) { return { ok: false, error: String(err) }; });
  }

  function download(name, text, mime) {
    var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  // ================= #41 Focus mode =================
  var FOCUS_KEY = "cab_cc_layout_v1";
  var FOCUS_PRESET = ["cc-movers-title", "cc-next-title", "cc-deadlines-title", "cc-stale-title", "cc-fiscal-title", "cc-sessiontoday-title"];
  function ccSections() {
    return Array.prototype.slice.call(document.querySelectorAll("#panel-command .cc-card[aria-labelledby]"));
  }
  function sectionTitle(sec) {
    var h = document.getElementById(sec.getAttribute("aria-labelledby"));
    return h ? h.textContent.trim() : sec.getAttribute("aria-labelledby");
  }
  function loadLayout() { return readJson(FOCUS_KEY, { hidden: {}, preset: "all" }); }
  function saveLayout(l) { writeJson(FOCUS_KEY, l); }
  function applyLayout() {
    var l = loadLayout();
    ccSections().forEach(function (sec) {
      var id = sec.getAttribute("aria-labelledby");
      sec.classList.toggle("b5-collapsed", !!l.hidden[id]);
      var btn = sec.querySelector(".b5-collapse-btn");
      if (btn) {
        btn.setAttribute("aria-expanded", String(!l.hidden[id]));
        btn.innerHTML = l.hidden[id] ? "&#9656; Show" : "&#9662; Hide";
      }
    });
    document.querySelectorAll("[data-b5-preset]").forEach(function (b) {
      b.classList.toggle("active", b.dataset.b5Preset === (l.preset || "all"));
      b.setAttribute("aria-pressed", String(b.dataset.b5Preset === (l.preset || "all")));
    });
  }
  function setupFocusMode() {
    var panel = document.getElementById("panel-command");
    if (!panel || document.getElementById("b5-focus-bar")) return;
    ccSections().forEach(function (sec) {
      var head = sec.querySelector(".cc-card-head") || sec;
      if (head.querySelector(".b5-collapse-btn")) return;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "b5-collapse-btn no-print";
      btn.dataset.b5Section = sec.getAttribute("aria-labelledby");
      btn.setAttribute("aria-expanded", "true");
      btn.innerHTML = "&#9662; Hide";
      head.appendChild(btn);
    });
    var bar = document.createElement("div");
    bar.id = "b5-focus-bar";
    bar.className = "b5-focus-bar no-print";
    bar.innerHTML = '<span class="b5-focus-label">Layout:</span>' +
      '<button type="button" class="chip" data-b5-preset="all">All sections</button>' +
      '<button type="button" class="chip" data-b5-preset="focus" title="Priority movers, upcoming hearings/deadlines, stale Priority, fiscal notes, in session today">Focus</button>' +
      '<details class="b5-sections-menu"><summary>Show / hide sections</summary><div class="b5-sections-list">' +
      ccSections().map(function (sec) {
        var id = sec.getAttribute("aria-labelledby");
        return '<label><input type="checkbox" data-b5-toggle="' + esc(id) + '" checked> ' + esc(sectionTitle(sec)) + '</label>';
      }).join("") + '</div></details>';
    var anchor = panel.querySelector(".cc-kpis");
    if (anchor) panel.insertBefore(bar, anchor); else panel.appendChild(bar);
    bar.addEventListener("click", function (e) {
      var p = e.target.closest("[data-b5-preset]");
      if (!p) return;
      var l = loadLayout();
      l.preset = p.dataset.b5Preset;
      l.hidden = {};
      if (l.preset === "focus") {
        ccSections().forEach(function (sec) {
          var id = sec.getAttribute("aria-labelledby");
          if (FOCUS_PRESET.indexOf(id) === -1) l.hidden[id] = true;
        });
      }
      saveLayout(l); syncMenu(); applyLayout(); lazyRenderVisible();
    });
    bar.addEventListener("change", function (e) {
      var t = e.target.closest("[data-b5-toggle]");
      if (!t) return;
      var l = loadLayout();
      l.hidden[t.dataset.b5Toggle] = !t.checked;
      l.preset = "custom";
      saveLayout(l); applyLayout(); lazyRenderVisible();
    });
    panel.addEventListener("click", function (e) {
      var b = e.target.closest(".b5-collapse-btn");
      if (!b) return;
      var l = loadLayout();
      var id = b.dataset.b5Section;
      l.hidden[id] = !l.hidden[id];
      l.preset = "custom";
      saveLayout(l); syncMenu(); applyLayout(); lazyRenderVisible();
    });
    syncMenu();
    applyLayout();
  }
  function syncMenu() {
    var l = loadLayout();
    document.querySelectorAll("[data-b5-toggle]").forEach(function (cb) { cb.checked = !l.hidden[cb.dataset.b5Toggle]; });
  }

  // Lazy rendering: heavy Command Center sections render only when visible (and not collapsed).
  var lazyPending = {};
  var lazyObserver = null;
  function isHeavy(id) {
    return ["cc-map-title", "cc-heatmap-title", "cc-scorecard-title", "cc-trends-title", "cc-champions-title",
      "cc-calendar-card", "cc-topics-title", "cc-ordinances-title", "cc-interim-title", "cc-ballot-title"].indexOf(id) !== -1;
  }
  function sectionVisible(sec) {
    if (sec.classList.contains("b5-collapsed")) return false;
    var panel = document.getElementById("panel-command");
    if (panel && panel.hidden) return false;
    var r = sec.getBoundingClientRect();
    return r.bottom > -200 && r.top < (window.innerHeight || 800) + 600;
  }
  function lazyRenderVisible() {
    Object.keys(lazyPending).forEach(function (id) {
      var sec = lazyPending[id];
      if (sec && sectionVisible(sec)) {
        var fn = sec.__b5Render;
        delete lazyPending[id];
        if (lazyObserver) lazyObserver.unobserve(sec);
        if (fn) fn();
      }
    });
  }
  // Called by app.js before rendering a heavy section. Returns true if rendering was deferred.
  function deferSection(id, renderFn) {
    var h = document.getElementById(id);
    var sec = h ? h.closest(".cc-card") : null;
    if (!sec || !isHeavy(id)) return false;
    if (sec.classList.contains("b5-collapsed")) { sec.__b5Render = renderFn; lazyPending[id] = sec; return true; }
    if (sectionVisible(sec)) return false;
    sec.__b5Render = renderFn;
    lazyPending[id] = sec;
    if ("IntersectionObserver" in window) {
      if (!lazyObserver) {
        lazyObserver = new IntersectionObserver(function () { lazyRenderVisible(); }, { rootMargin: "600px 0px" });
      }
      lazyObserver.observe(sec);
    }
    return true;
  }

  // ================= #43 Saved views =================
  var VIEWS_KEY = "cab_saved_views_v1";
  var remoteViews = null;
  function presets() {
    return [
      { name: "Priority + hearing this week", preset: true, filters: { special: "priority-hearing-week" } },
      { name: "Stale Priority", preset: true, filters: { special: "stale-priority" } },
      { name: "Red flags", preset: true, filters: { special: "red-flags" } },
      { name: "Fiscal notes", preset: true, filters: { special: "fiscal-notes" } }
    ];
  }
  function savedViews() { var v = readJson(VIEWS_KEY, []); return Array.isArray(v) ? v : []; }
  function setRemoteViews(v) { if (Array.isArray(v)) { remoteViews = v; if (v.length) writeJson(VIEWS_KEY, v); renderViewsBar(); } }
  function persistViews(list) {
    writeJson(VIEWS_KEY, list);
    syncPost({ op: "saved_views_put", views: list }).then(function () { /* local copy is the fallback */ });
    renderViewsBar();
  }
  function renderViewsBar() {
    var bar = document.getElementById("b5-views-bar");
    if (!bar) return;
    var all = presets().concat(savedViews());
    bar.innerHTML = '<span class="b5-focus-label">Saved views:</span>' + all.map(function (v, i) {
      return '<span class="b5-view-chip"><button type="button" class="chip" data-b5-view="' + i + '">' + esc(v.name) + '</button>' +
        (v.preset ? "" : '<button type="button" class="b5-view-del" data-b5-view-del="' + i + '" aria-label="Delete view ' + esc(v.name) + '">&times;</button>') + '</span>';
    }).join("") + '<button type="button" class="btn secondary b5-small" id="b5-save-view">+ Save current view</button>' +
      '<button type="button" class="btn secondary b5-small" id="b5-clear-view" hidden>Clear view</button>';
    bar.__views = all;
  }
  function setupViews() {
    var tabs = document.getElementById("triage-tabs");
    if (!tabs || document.getElementById("b5-views-bar")) return;
    var bar = document.createElement("div");
    bar.id = "b5-views-bar";
    bar.className = "b5-views-bar no-print";
    tabs.parentNode.insertBefore(bar, tabs);
    renderViewsBar();
    bar.addEventListener("click", function (e) {
      var c = ctx();
      var vb = e.target.closest("[data-b5-view]");
      if (vb && c) {
        var v = bar.__views[Number(vb.dataset.b5View)];
        if (v) { c.applyView(v.filters || {}); var cl = document.getElementById("b5-clear-view"); if (cl) cl.hidden = false; }
        return;
      }
      var del = e.target.closest("[data-b5-view-del]");
      if (del) {
        var idx = Number(del.dataset.b5ViewDel) - presets().length;
        var list = savedViews();
        list.splice(idx, 1);
        persistViews(list);
        return;
      }
      if (e.target.closest("#b5-save-view") && c) {
        var name = window.prompt("Name this view (current search, filters, and sort):", "");
        if (!name) return;
        var list2 = savedViews().filter(function (x) { return x.name !== name.trim(); });
        list2.push({ name: name.trim().slice(0, 80), filters: c.getView(), updatedAt: new Date().toISOString() });
        persistViews(list2);
        return;
      }
      if (e.target.closest("#b5-clear-view") && c) {
        c.applyView({ reset: true });
        e.target.closest("#b5-clear-view").hidden = true;
      }
    });
  }
  function viewPredicate(special, b) {
    var c = bc(b.id);
    var tr = triage(b);
    if (special === "stale-priority") return tr === "priority" && !!c.is_stale_priority;
    if (special === "red-flags") return (c.red_flags || []).length > 0;
    if (special === "fiscal-notes") return (c.fiscal_notes || []).length > 0;
    if (special === "priority-hearing-week") {
      if (tr !== "priority") return false;
      var t = todayIso();
      var end = new Date(t + "T00:00:00Z"); end.setUTCDate(end.getUTCDate() + 7);
      var endIso = end.toISOString().slice(0, 10);
      return (c.hearings || []).some(function (h) { return h.date && h.date >= t && h.date <= endIso; });
    }
    return true;
  }

  // ================= #44 Redline viewer =================
  function diffWords(a, b) {
    var A = a.split(/(\s+)/).filter(function (x) { return x !== ""; });
    var B = b.split(/(\s+)/).filter(function (x) { return x !== ""; });
    var n = A.length, m = B.length;
    if (n * m > 4000000) return [{ t: "del", s: a }, { t: "add", s: b }];
    var dp = [];
    for (var i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
    for (i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    var out = []; i = 0; j = 0;
    function push(t, s) { var last = out[out.length - 1]; if (last && last.t === t) last.s += s; else out.push({ t: t, s: s }); }
    while (i < n && j < m) {
      if (A[i] === B[j]) { push("same", A[i]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { push("del", A[i]); i++; }
      else { push("add", B[j]); j++; }
    }
    while (i < n) { push("del", A[i]); i++; }
    while (j < m) { push("add", B[j]); j++; }
    return out;
  }
  function splitLines(t) { return String(t || "").replace(/\r/g, "").split("\n").map(function (l) { return l.replace(/\s+$/, ""); }); }
  function diffLines(aLines, bLines) {
    var n = aLines.length, m = bLines.length;
    var dp = [];
    for (var i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
    for (i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        dp[i][j] = aLines[i] === bLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    var ops = []; i = 0; j = 0;
    while (i < n && j < m) {
      if (aLines[i] === bLines[j]) { ops.push({ t: "same", a: aLines[i], b: bLines[j] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "del", a: aLines[i] }); i++; }
      else { ops.push({ t: "add", b: bLines[j] }); j++; }
    }
    while (i < n) { ops.push({ t: "del", a: aLines[i] }); i++; }
    while (j < m) { ops.push({ t: "add", b: bLines[j] }); j++; }
    // pair adjacent del/add blocks as changed lines for word-level highlight
    var rows = [];
    for (var k = 0; k < ops.length; k++) {
      if (ops[k].t === "del") {
        var dels = [], adds = [];
        while (k < ops.length && ops[k].t === "del") { dels.push(ops[k].a); k++; }
        while (k < ops.length && ops[k].t === "add") { adds.push(ops[k].b); k++; }
        k--;
        var len = Math.max(dels.length, adds.length);
        for (var q = 0; q < len; q++) rows.push({ t: "chg", a: dels[q], b: adds[q] });
      } else if (ops[k].t === "add") rows.push({ t: "add", b: ops[k].b });
      else rows.push(ops[k]);
    }
    return rows;
  }
  function wordHtml(a, b, side) {
    if (a == null) return side === "b" ? '<ins>' + esc(b) + '</ins>' : "";
    if (b == null) return side === "a" ? '<del>' + esc(a) + '</del>' : "";
    var parts = diffWords(a, b);
    return parts.map(function (p) {
      if (p.t === "same") return esc(p.s);
      if (p.t === "del") return side === "a" ? '<del>' + esc(p.s) + '</del>' : "";
      return side === "b" ? '<ins>' + esc(p.s) + '</ins>' : "";
    }).join("");
  }
  function renderRedline(container, va, vb, mode) {
    var rows = diffLines(splitLines(va.text), splitLines(vb.text));
    var added = rows.filter(function (r) { return r.t === "add" || (r.t === "chg" && r.b != null); }).length;
    var removed = rows.filter(function (r) { return r.t === "del" || (r.t === "chg" && r.a != null); }).length;
    var html = '<p class="detail-muted">' + esc(va.label + (va.date ? " (" + va.date + ")" : "")) + ' &rarr; ' + esc(vb.label + (vb.date ? " (" + vb.date + ")" : "")) +
      ' &middot; ' + added + ' line(s) added/changed &middot; ' + removed + ' line(s) removed/changed</p>';
    if (mode === "inline") {
      html += '<div class="rl-inline">' + rows.map(function (r) {
        if (r.t === "same") return '<div class="rl-line">' + esc(r.a) + '</div>';
        if (r.t === "add") return '<div class="rl-line rl-add"><ins>' + esc(r.b) + '</ins></div>';
        if (r.t === "del") return '<div class="rl-line rl-del"><del>' + esc(r.a) + '</del></div>';
        return (r.a != null ? '<div class="rl-line rl-del">' + wordHtml(r.a, r.b, "a") + '</div>' : "") +
          (r.b != null ? '<div class="rl-line rl-add">' + wordHtml(r.a, r.b, "b") + '</div>' : "");
      }).join("") + '</div>';
    } else {
      html += '<div class="rl-side"><div class="rl-col-head">' + esc(va.label) + '</div><div class="rl-col-head">' + esc(vb.label) + '</div>' + rows.map(function (r) {
        if (r.t === "same") return '<div class="rl-cell">' + esc(r.a) + '</div><div class="rl-cell">' + esc(r.b) + '</div>';
        if (r.t === "add") return '<div class="rl-cell rl-empty"></div><div class="rl-cell rl-add"><ins>' + esc(r.b) + '</ins></div>';
        if (r.t === "del") return '<div class="rl-cell rl-del"><del>' + esc(r.a) + '</del></div><div class="rl-cell rl-empty"></div>';
        return '<div class="rl-cell' + (r.a != null ? " rl-del" : " rl-empty") + '">' + (r.a != null ? wordHtml(r.a, r.b, "a") : "") + '</div>' +
          '<div class="rl-cell' + (r.b != null ? " rl-add" : " rl-empty") + '">' + (r.b != null ? wordHtml(r.a, r.b, "b") : "") + '</div>';
      }).join("") + '</div>';
    }
    container.innerHTML = html;
  }
  function openRedline(billId) {
    var b = billById(billId);
    if (!b) return;
    var versions = (camp().text_versions || {})[billId] || [];
    var title = "Redline — " + (b.jurisdiction || "") + " " + (b.number || "");
    if (versions.length < 2) {
      var known = (bc(billId).texts_count || 0);
      openModal(title, '<p class="detail-muted">Cached text versions for this bill: ' + versions.length + (known ? " (LegiScan lists " + known + " text version(s), but their text is only downloaded and cached when a new version or amendment appears on a Priority bill)" : "") + '.</p>' +
        '<p>The redline viewer compares any two cached text versions side by side or inline, with additions in green and deletions in red. It fills in automatically once two versions of a Priority bill are cached. Text versions are kept only inside the encrypted data and only for Priority bills.</p>' +
        (versions.length === 1 ? '<h4>' + esc(versions[0].label) + '</h4><pre class="rl-single">' + esc(versions[0].text.slice(0, 20000)) + '</pre>' : ""));
      return;
    }
    var opts = versions.map(function (v, i) { return '<option value="' + i + '">' + esc(v.label + (v.date ? " (" + v.date + ")" : "")) + '</option>'; }).join("");
    var modal = openModal(title, '<div class="rl-controls no-print"><label>From <select id="rl-a">' + opts + '</select></label> <label>To <select id="rl-b">' + opts + '</select></label> ' +
      '<button type="button" class="chip active" data-rl-mode="side">Side by side</button> <button type="button" class="chip" data-rl-mode="inline">Inline</button></div><div id="rl-out"></div>', true);
    var sa = modal.querySelector("#rl-a"), sb = modal.querySelector("#rl-b");
    sa.value = String(versions.length - 2); sb.value = String(versions.length - 1);
    var mode = "side";
    function draw() { renderRedline(modal.querySelector("#rl-out"), versions[Number(sa.value)], versions[Number(sb.value)], mode); }
    sa.addEventListener("change", draw); sb.addEventListener("change", draw);
    modal.addEventListener("click", function (e) {
      var m = e.target.closest("[data-rl-mode]");
      if (!m) return;
      mode = m.dataset.rlMode;
      modal.querySelectorAll("[data-rl-mode]").forEach(function (x) { x.classList.toggle("active", x === m); });
      draw();
    });
    draw();
  }

  // ================= #45 Your criteria checklist =================
  function checklistHtml(cl, compact) {
    if (!cl || !cl.criteria) return "";
    return '<div class="pc-box"><div class="pc-head"><strong>Your criteria checklist</strong> <span class="detail-muted">(keyword checklist, not a recommendation)</span></div>' +
      '<ul class="pc-list">' + cl.criteria.map(function (c) {
        var cls = "pc-" + String(c.result || "Unclear").toLowerCase();
        var ps = (!compact && c.passages && c.passages.length) ? '<div class="pc-passages">' + c.passages.map(function (p) { return '<blockquote>' + esc(p.snippet) + '</blockquote>'; }).join("") + '</div>' : "";
        return '<li><span class="pc-result ' + cls + '">' + esc(c.result) + '</span> ' + esc(c.label) + (c.note ? ' <span class="detail-muted">— ' + esc(c.note) + '</span>' : "") + ps + '</li>';
      }).join("") + '</ul></div>';
  }
  function checklistBadges(cl) {
    if (!cl || !cl.criteria) return "";
    return '<span class="badge pc-badge" title="Your criteria checklist (not a recommendation)">Checklist: ' + cl.criteria.map(function (c) {
      return '<span class="pc-mini pc-' + String(c.result).toLowerCase() + '" title="' + esc(c.label + ": " + c.result) + '">' + esc(String(c.result).charAt(0)) + '</span>';
    }).join("") + '</span>';
  }

  // ================= #46 In session today =================
  var ABBR = { Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT", Delaware: "DE", Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN", Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY", Federal: "US" };
  function sessionBoard(dateIso) {
    var c = camp();
    var sts = (c.session_deadlines && c.session_deadlines.states) || {};
    var flags = c.session_flags || {};
    var breaks = c.session_breaks || [];
    var out = { in_session: [], on_break: [], adjourned: [], not_convened: [] };
    Object.keys(sts).sort().forEach(function (st) {
      var v = sts[st] || {};
      var name = st === "Federal" ? "Congress" : st;
      var fl = flags[ABBR[st]] || {};
      var rec = { state: st, name: name, start: v.start_date, end: v.end_date };
      var br = breaks.find(function (x) { return x.state === st && x.start <= dateIso && dateIso <= x.end; });
      if (v.end_date && dateIso > v.end_date) { rec.note = "Adjourned " + fmtDate(v.end_date); out.adjourned.push(rec); }
      else if (fl.sine_die && v.start_date && dateIso >= v.start_date) { rec.note = "LegiScan marks session adjourned (sine die)"; out.adjourned.push(rec); }
      else if (br) { rec.note = (br.label || "Scheduled break") + " through " + fmtDate(br.end); out.on_break.push(rec); }
      else if (v.start_date && dateIso < v.start_date) { rec.note = "Convenes " + fmtDate(v.start_date); out.not_convened.push(rec); }
      else { rec.note = "Adjourns " + fmtDate(v.end_date); out.in_session.push(rec); }
    });
    return out;
  }
  function renderSessionBoard() {
    var el = document.getElementById("cc-session-today");
    if (!el) return;
    var d = todayIso();
    var sb = sessionBoard(d);
    function col(title, list, cls) {
      return '<div class="sb-col ' + cls + '"><h4>' + title + ' <span class="cc-count">' + list.length + '</span></h4>' +
        (list.length ? '<ul class="sb-list">' + list.map(function (r) {
          return '<li><button type="button" class="cc-linkbtn" data-cc-state="' + esc(r.state) + '">' + esc(r.name) + '</button> <span class="detail-muted">' + esc(r.note || "") + '</span></li>';
        }).join("") + '</ul>' : '<p class="detail-muted">None</p>') + '</div>';
    }
    el.innerHTML = '<p class="detail-muted" style="margin-top:0">As of ' + esc(fmtDate(d)) + '. Based on the verified 2027 session calendar, LegiScan sine die flags, and any scheduled breaks listed in <code>scripts/session_breaks_2027.json</code>.</p>' +
      '<div class="sb-grid">' + col("In session", sb.in_session, "sb-in") + col("On break", sb.on_break, "sb-break") +
      col("Adjourned", sb.adjourned, "sb-adj") + col("Not yet convened", sb.not_convened, "sb-pre") + '</div>';
  }

  // ================= #47 Hearing agenda links =================
  function decorateHearings() {
    var list = document.getElementById("hearings-list");
    if (!list) return;
    list.querySelectorAll("article.hearing-card").forEach(function (card) {
      if (card.dataset.b5Agenda) return;
      var jb = card.querySelector("[data-jump-bill]");
      if (!jb) return;
      var bid = jb.dataset.jumpBill;
      var b = billById(bid);
      if (!b) return;
      card.dataset.b5Agenda = "1";
      if (triage(b) !== "priority") return;
      var dateTxt = (card.querySelector(".hearing-date") || {}).textContent || "";
      var hs = bc(bid).hearings || [];
      var h = hs.find(function (x) { return fmtDate(x.date) && dateTxt.indexOf(fmtDate(x.date)) === 0; }) || hs[0];
      var extra = "";
      if (h && h.agenda_url) extra += ' <a class="agenda-link" href="' + esc(h.agenda_url) + '" target="_blank" rel="noopener">Committee agenda &#8599;</a>';
      else if (b.official_url) extra += ' <a class="agenda-link" href="' + esc(b.official_url) + '" target="_blank" rel="noopener">Bill page (agenda not linked yet) &#8599;</a>';
      var ch = bc(bid).agenda_changes || [];
      ch.forEach(function (c) {
        extra += ' <span class="badge agenda-' + esc(c.kind) + '">' + (c.kind === "added" ? "Added to agenda" : "Removed from agenda") + (c.date ? " (" + esc(fmtDate(c.date)) + ")" : "") + '</span>';
      });
      if (extra) {
        var p = document.createElement("p");
        p.className = "agenda-row";
        p.innerHTML = extra;
        card.appendChild(p);
      }
    });
  }
  function renderAgendaChanges() {
    var el = document.getElementById("cc-agenda-changes");
    if (!el) return;
    var ch = camp().agenda_changes || [];
    el.innerHTML = ch.length ? '<ul class="cc-list">' + ch.slice(0, 12).map(function (c) {
      return '<li class="cc-list-item"><span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(c.bill_id) + '">' + esc((c.state || "") + " " + (c.number || "")) + '</button>' +
        '<span class="cc-list-sub">' + (c.kind === "added" ? "Added to" : "Removed from") + ' agenda' + (c.committee ? ": " + esc(c.committee) : "") + (c.date ? " · " + esc(fmtDate(c.date)) : "") +
        (c.agenda_url ? ' · <a href="' + esc(c.agenda_url) + '" target="_blank" rel="noopener">Agenda &#8599;</a>' : "") + '</span></span></li>';
    }).join("") + '</ul>' : '<p class="detail-muted">No Priority bills were added to or removed from a committee agenda between the last two sweeps.</p>';
  }

  // Fiscal notes list on Command Center (used by Focus preset)
  function renderFiscalNotes() {
    var el = document.getElementById("cc-fiscal-notes");
    if (!el) return;
    var rows = bills().filter(function (b) { return (bc(b.id).fiscal_notes || []).length; });
    el.innerHTML = rows.length ? '<ul class="cc-list">' + rows.slice(0, 15).map(function (b) {
      var fn = bc(b.id).fiscal_notes[0];
      return '<li class="cc-list-item"><span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(b.id) + '">' + esc(b.jurisdiction + " " + b.number) + '</button>' +
        '<span class="cc-list-sub">' + esc(b.title) + '</span></span>' + (fn.url ? '<a href="' + esc(fn.url) + '" target="_blank" rel="noopener">Fiscal note &#8599;</a>' : "") + '</li>';
    }).join("") + '</ul>' : '<p class="detail-muted">No fiscal notes have been posted for tracked bills yet.</p>';
  }

  // ================= #48 Reports (end-of-session + year-to-date) =================
  function statusBucket(b, asOf) {
    var c = bc(b.id);
    var key = (c.progress && c.progress.key) || "";
    var txt = ((b.status || "") + " " + (b.last_action || "") + " " + (c.last_action || "")).toLowerCase();
    if (/carr(y|ied)[- ]?over|carryover/.test(txt)) return "carried_over";
    if (key === "enacted") return "enacted";
    if (key === "dead") return "dead";
    if (key === "governor" || c.governor_desk) return "governor";
    if (key === "second_chamber") return "passed_chamber";
    if (key === "committee" || key === "floor") return "committee";
    return "filed";
  }
  var STATUS_LABELS = { filed: "Filed", committee: "In committee", passed_chamber: "Passed a chamber", governor: "On the governor's desk", enacted: "Enacted", dead: "Dead", carried_over: "Carried over" };
  var STATUS_ORDER = ["filed", "committee", "passed_chamber", "governor", "enacted", "dead", "carried_over"];
  function billLine(g) {
    var b = g[0];
    return groupLabel(g) + " — " + (b.title || "") + (companions(b).length && g.length === 1 ? " (companion: " + companions(b).join(", ") + ")" : "");
  }
  function billsAsOf(asOf) {
    return bills().filter(function (b) {
      var f = (b.filed_date || "").slice(0, 10);
      return !f || !asOf || f <= asOf;
    });
  }
  function buildYtdReport(asOf) {
    var list = billsAsOf(asOf);
    var groups = companionGroups(list);
    var c = ctx();
    var sections = [];
    var byStatus = {};
    STATUS_ORDER.forEach(function (k) { byStatus[k] = []; });
    groups.forEach(function (g) { byStatus[statusBucket(g[0], asOf)].push(g); });
    sections.push({ heading: "Totals", items: [groups.length + " tracked bills (companion bills counted once; " + list.length + " bill records)"]
      .concat(STATUS_ORDER.map(function (k) { return STATUS_LABELS[k] + ": " + byStatus[k].length; })) });
    STATUS_ORDER.forEach(function (k) {
      if (byStatus[k].length) sections.push({ heading: STATUS_LABELS[k] + " (" + byStatus[k].length + ")", items: byStatus[k].map(billLine) });
    });
    var byState = {};
    groups.forEach(function (g) { var s = g[0].jurisdiction || "Unknown"; (byState[s] = byState[s] || []).push(g); });
    sections.push({ heading: "By state", items: Object.keys(byState).sort().map(function (s) {
      var counts = {};
      byState[s].forEach(function (g) { var k = statusBucket(g[0]); counts[k] = (counts[k] || 0) + 1; });
      return s + ": " + byState[s].length + " (" + STATUS_ORDER.filter(function (k) { return counts[k]; }).map(function (k) { return STATUS_LABELS[k] + " " + counts[k]; }).join(", ") + ")";
    }) });
    var byTopic = {};
    groups.forEach(function (g) { var s = g[0].issue || "Misc"; (byTopic[s] = byTopic[s] || []).push(g); });
    sections.push({ heading: "By topic", items: Object.keys(byTopic).sort().map(function (s) {
      var counts = {};
      byTopic[s].forEach(function (g) { var k = statusBucket(g[0]); counts[k] = (counts[k] || 0) + 1; });
      return s + ": " + byTopic[s].length + " (" + STATUS_ORDER.filter(function (k) { return counts[k]; }).map(function (k) { return STATUS_LABELS[k] + " " + counts[k]; }).join(", ") + ")";
    }) });
    var pr = groups.filter(function (g) { return g.some(function (b) { return triage(b) === "priority"; }); });
    sections.push({ heading: "Priority highlights (" + pr.length + ")", items: pr.length ? pr.map(function (g) {
      var b = g[0];
      var pos = c && c.getPosition ? g.map(function (x) { return c.getPosition(x); }).filter(Boolean)[0] : "";
      return billLine(g) + " — " + STATUS_LABELS[statusBucket(b)] + (b.last_action ? "; last action: " + b.last_action + (b.last_action_date ? " (" + b.last_action_date + ")" : "") : "") + (pos ? "; position: " + pos : "");
    }) : ["No Priority bills."] });
    var held = [], upcoming = [], votes = [], fiscals = [];
    groups.forEach(function (g) {
      g.forEach(function (b) {
        var cb = bc(b.id);
        (cb.hearings || []).forEach(function (h) {
          var line = groupLabel(g) + " — " + fmtDate(h.date) + (h.committee ? " — " + h.committee : "");
          if (h.date && h.date <= asOf) held.push(line); else upcoming.push(line);
        });
        (cb.votes || []).forEach(function (v) {
          if (!v.date || v.date <= asOf) votes.push(groupLabel(g) + " — " + (v.date || "") + " " + (v.desc || "Roll call") + ": Yea " + (v.yea || 0) + ", Nay " + (v.nay || 0) + (v.passed ? " (passed)" : ""));
        });
        (cb.fiscal_notes || []).forEach(function (f) { fiscals.push(groupLabel(g) + " — " + (f.title || f.type || "Fiscal note") + (f.url ? " " + f.url : "")); });
      });
    });
    sections.push({ heading: "Hearings held (" + held.length + ")", items: held.length ? held : ["None recorded through this date."] });
    sections.push({ heading: "Upcoming hearings (" + upcoming.length + ")", items: upcoming.length ? upcoming : ["None scheduled."] });
    sections.push({ heading: "Roll-call votes (" + votes.length + ")", items: votes.length ? votes : ["No roll-call votes recorded yet."] });
    sections.push({ heading: "Fiscal notes (" + fiscals.length + ")", items: fiscals.length ? fiscals : ["No fiscal notes posted yet."] });
    var nd = c && c.getNews ? c.getNews() : null;
    var items = (nd && nd.items) || [];
    var newsCount = items.filter(function (n) { var d = (n.publishedDate || n.date || "").slice(0, 10); return !d || d <= asOf; }).length;
    var linked = 0;
    list.forEach(function (b) { linked += (bc(b.id).related_news || []).length; });
    sections.push({ heading: "News", items: ["News & Buzz items through this date: " + newsCount, "News items linked to tracked bills: " + linked,
      "Local ordinance watch items: " + ((nd && nd.local_ordinances) || []).length, "Interim study items: " + ((nd && nd.interim_studies) || []).length, "Ballot measure items: " + ((nd && nd.ballot_measures) || []).length] });
    return { title: "Year-to-date report — 2027 companion animal bills (as of " + fmtDate(asOf) + ")", sections: sections };
  }
  function eosBucket(b) {
    var k = statusBucket(b);
    if (k === "enacted") return "passed";
    if (k === "dead") return "died";
    if (k === "carried_over") return "carried";
    return "pending";
  }
  function buildEosReport(stateName) {
    var dl = ((camp().session_deadlines || {}).states || {})[stateName] || {};
    var list = bills().filter(function (b) { return stateName === "all" || b.jurisdiction === stateName; });
    var groups = companionGroups(list);
    var buckets = { passed: [], died: [], carried: [], pending: [] };
    groups.forEach(function (g) {
      var k = eosBucket(g[0]);
      // carryover sessions: pending bills in a carryover state carry over
      if (k === "pending" && dl.carryover_2027_to_2028 && stateName !== "all") k = "carried";
      buckets[k].push(g);
    });
    var labels = { passed: "Passed / enacted", died: "Died", carried: "Carried over", pending: "Pending" };
    var sections = [{ heading: "Summary", items: ["Tracked bills: " + groups.length + " (companion bills counted once)"]
      .concat(Object.keys(labels).map(function (k) { return labels[k] + ": " + buckets[k].length; }))
      .concat(dl.end_date ? ["Scheduled adjournment: " + fmtDate(dl.end_date)] : []) }];
    if (stateName === "all") {
      var byState = {};
      groups.forEach(function (g) { var s = g[0].jurisdiction; (byState[s] = byState[s] || []).push(g); });
      sections.push({ heading: "By state", items: Object.keys(byState).sort().map(function (s) {
        var cnt = { passed: 0, died: 0, carried: 0, pending: 0 };
        var sd = ((camp().session_deadlines || {}).states || {})[s] || {};
        byState[s].forEach(function (g) { var k = eosBucket(g[0]); if (k === "pending" && sd.carryover_2027_to_2028) k = "carried"; cnt[k]++; });
        return s + ": " + byState[s].length + " (passed " + cnt.passed + ", died " + cnt.died + ", carried over " + cnt.carried + ", pending " + cnt.pending + ")";
      }) });
    }
    Object.keys(labels).forEach(function (k) {
      sections.push({ heading: labels[k] + " (" + buckets[k].length + ")", items: buckets[k].length ? buckets[k].map(billLine) : ["None"] });
    });
    var nm = stateName === "all" ? "All states + Congress" : (stateName === "Federal" ? "Congress" : stateName);
    return { title: "End-of-session report — " + nm + " (2027)", sections: sections };
  }
  function reportHtml(rep) {
    return '<div class="report-sheet"><h2>' + esc(rep.title) + '</h2><p class="detail-muted">Generated deterministically from tracker data. Companion bills are combined and counted once.</p>' +
      rep.sections.map(function (s) {
        return '<div class="brief-sec"><h4>' + esc(s.heading) + '</h4><ul>' + s.items.map(function (i) { return '<li>' + esc(i) + '</li>'; }).join("") + '</ul></div>';
      }).join("") + '</div>';
  }
  var currentReport = null;
  function showReport(rep) {
    currentReport = rep;
    var modal = openModal(rep.title, '<div class="brief-toolbar no-print"><button type="button" class="btn primary" id="b5-report-print">Print / Save as PDF</button> ' +
      '<button type="button" class="btn secondary" id="b5-report-drive">Save to Drive (Drafts)</button> <span id="b5-report-status" class="detail-muted" role="status"></span></div>' + reportHtml(rep), true);
    modal.querySelector("#b5-report-print").addEventListener("click", function () { document.body.classList.add("b5-printing"); window.print(); setTimeout(function () { document.body.classList.remove("b5-printing"); }, 500); });
    modal.querySelector("#b5-report-drive").addEventListener("click", function () {
      var st = modal.querySelector("#b5-report-status");
      st.textContent = "Creating Google Doc…";
      syncPost({ op: "create_brief_doc", docTitle: rep.title, subtitle: "Generated from the National Companion Animal Bill Action Tracker", sections: rep.sections }).then(function (res) {
        if (res && res.docUrl) st.innerHTML = 'Saved: <a href="' + esc(res.docUrl) + '" target="_blank" rel="noopener">Open in Drive &#8599;</a>';
        else st.textContent = (res && res.error) || "Could not save (Sync Bridge unavailable).";
      });
    });
  }
  function setupReports() {
    var panel = document.getElementById("panel-command");
    if (!panel || document.getElementById("cc-reports-title")) return;
    var states = Array.from(new Set(bills().map(function (b) { return b.jurisdiction; }).filter(Boolean))).sort();
    var sec = document.createElement("section");
    sec.className = "cc-card cc-ops-card";
    sec.setAttribute("aria-labelledby", "cc-reports-title");
    sec.innerHTML = '<div class="cc-card-head"><h3 class="cc-card-title" id="cc-reports-title">Reports &amp; export</h3><span class="cc-card-meta">Deterministic; view, print, or save to Drive Drafts</span></div>' +
      '<div class="b5-report-row"><label>End-of-session report <select id="b5-eos-state"><option value="all">All states + Congress</option>' +
      states.map(function (s) { return '<option value="' + esc(s) + '">' + esc(s === "Federal" ? "Congress" : s) + '</option>'; }).join("") + '</select></label> ' +
      '<button type="button" class="btn secondary" id="b5-eos-btn">Generate</button></div>' +
      '<div class="b5-report-row"><label>Year-to-date report as of <input type="date" id="b5-ytd-date" value="' + esc(todayIso()) + '"></label> ' +
      '<button type="button" class="btn secondary" id="b5-ytd-btn">Generate</button></div>' +
      '<div class="b5-report-row"><span>Full export (bills + your notes, tags, positions, triage, coalitions, follow-ups):</span> ' +
      '<button type="button" class="btn secondary" id="b5-export-csv">Download CSV</button> <button type="button" class="btn secondary" id="b5-export-json">Download JSON backup</button></div>';
    var grid = panel.querySelector(".cc-grid");
    if (grid) grid.appendChild(sec); else panel.appendChild(sec);
    sec.addEventListener("click", function (e) {
      if (e.target.closest("#b5-eos-btn")) showReport(buildEosReport(document.getElementById("b5-eos-state").value));
      if (e.target.closest("#b5-ytd-btn")) showReport(buildYtdReport(document.getElementById("b5-ytd-date").value || todayIso()));
      if (e.target.closest("#b5-export-csv")) exportAll("csv");
      if (e.target.closest("#b5-export-json")) exportAll("json");
    });
  }

  // ================= #49 Full export =================
  function exportRows() {
    var c = ctx();
    return bills().map(function (b) {
      var rec = c && c.getExportFields ? c.getExportFields(b) : {};
      var cb = bc(b.id);
      return {
        bill_id: b.id, state: b.jurisdiction || "", bill: b.number || "", companion_bills: companions(b).join("; "),
        title: b.title || "", topic: b.issue || "", stage: b.stage || "", status: b.status || "",
        last_action: b.last_action || "", last_action_date: b.last_action_date || "", filed_date: b.filed_date || "",
        official_url: b.official_url || "",
        triage: c && c.triageLabel ? c.triageLabel(rec.triage) : (rec.triage || "inbox"),
        position: rec.position || "", notes: rec.notes || "",
        tags: rec.tags || "", follow_up: rec.followup || "", partners: rec.partners || "", opponents: rec.opponents || "",
        discuss_monday: rec.discussMonday ? "Yes" : "", important: rec.important ? "Yes" : "", snoozed_until: rec.snoozed || "",
        progress: (cb.progress && cb.progress.label) || "",
        sponsors: (cb.sponsors || []).map(function (s) { return s.name; }).join("; "),
        fiscal_notes: (cb.fiscal_notes || []).length,
        red_flags: (cb.red_flags || []).map(function (f) { return f.label; }).join("; ")
      };
    });
  }
  function csvCell(v) { var s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  var exportChain = Promise.resolve();
  var exportsQueued = 0;
  function exportAll(kind) {
    var c = ctx();
    if (!c || !c.getData()) return;
    exportsQueued++;
    var syncPromise = c.prepareExport();
    syncPromise.catch(function () {});
    exportChain = exportChain.then(async function () {
      try {
        if (exportsQueued && c.toast) c.toast("Syncing before export…");
        var status = await syncPromise;
        if (!document.getElementById("b5-export-csv") || !c.getData()) return;
        if (!status.synced && !status.local) {
          c.toast(status.timeout ? "Sheet sync timed out; export cancelled. Try again once synced." : "Could not sync with the Google Sheet; export cancelled. Try again once synced.");
          return;
        }
        writeExport(kind, status);
      } catch (err) {
        if (c.toast) c.toast("Export failed: " + String(err && err.message || err));
      } finally {
        exportsQueued--;
      }
    });
    return exportChain;
  }
  function writeExport(kind, status) {
    var rows = exportRows();
    var stamp = todayIso();
    if (kind === "csv") {
      var cols = Object.keys(rows[0] || { bill_id: "" });
      var csv = [cols.join(",")].concat(rows.map(function (r) { return cols.map(function (k) { return csvCell(r[k]); }).join(","); })).join("\r\n");
      download("companion-animal-bills-export-" + stamp + ".csv", "\ufeff" + csv, "text/csv;charset=utf-8");
    } else {
      var c = ctx();
      var backup = { exported_at: new Date().toISOString(), source: "National Companion Animal Bill Action Tracker", bills: rows,
        saved_views: savedViews(), command_center_layout: loadLayout(), synced_at: c && c.getSyncedAt ? c.getSyncedAt() : "", news_state: c && c.getNewsStore ? c.getNewsStore() : undefined };
      download("companion-animal-bills-backup-" + stamp + ".json", JSON.stringify(backup, null, 2), "application/json");
    }
    if (ctx() && ctx().toast) ctx().toast("Export downloaded");
  }

  // ================= Card decoration (#44, #45) + brief additions (#29 fix, #45) =================
  function decorateCards() {
    document.querySelectorAll("#bill-list article[data-card-id], #not-tracking-list article[data-card-id]").forEach(function (card) {
      if (card.dataset.b5) return;
      card.dataset.b5 = "1";
      var id = card.dataset.cardId;
      var cb = bc(id);
      var top = card.querySelector(".card-top");
      if (top && cb.policy_checklist) top.insertAdjacentHTML("beforeend", checklistBadges(cb.policy_checklist));
      var anchor = card.querySelector(".b3-meta-row");
      var extra = "";
      if (cb.policy_checklist) extra += checklistHtml(cb.policy_checklist, false);
      var tv = (camp().text_versions || {})[id] || [];
      var bb = billById(id);
      if ((cb.texts_count || 0) > 0 || tv.length || (cb.text_changes || []).length || (bb && triage(bb) === "priority")) {
        extra += '<p class="b5-redline-row"><button type="button" class="btn secondary b5-small" data-b5-redline="' + esc(id) + '">Redline versions' + (tv.length ? ' (' + tv.length + ')' : '') + '</button></p>';
      }
      if (extra) {
        if (anchor) anchor.insertAdjacentHTML("beforebegin", extra); else card.insertAdjacentHTML("beforeend", extra);
      }
    });
  }

  function briefSections(bill) {
    var cb = bc(bill.id);
    var c = ctx();
    var rec = c && c.getRecord ? (c.getRecord(bill.id) || {}) : {};
    var secs = [
      { heading: "Status", text: (bill.stage || "") + (bill.status ? " — " + bill.status : "") },
      { heading: "Last action", text: (bill.last_action || "n/a") + (bill.last_action_date ? " (" + bill.last_action_date + ")" : "") },
      { heading: "Summary", text: bill.summary || bill.title || "" },
      { heading: "Sponsors", text: (cb.sponsors || []).map(function (s) { return s.name + (s.party ? " (" + s.party + ")" : ""); }).join(", ") || "Not listed" }
    ];
    if (window.TrackerReference) secs = secs.concat(window.TrackerReference.docSections(bill));
    if ((cb.hearings || []).length) secs.push({ heading: "Hearings", items: cb.hearings.map(function (h) { return (h.date || "") + (h.time ? " " + h.time : "") + (h.committee ? " — " + h.committee : ""); }) });
    if ((cb.fiscal_notes || []).length) secs.push({ heading: "Fiscal notes", items: cb.fiscal_notes.map(function (f) { return (f.title || "Fiscal note") + (f.url ? " " + f.url : ""); }) });
    if (cb.policy_checklist) secs.push({ heading: "Your criteria checklist (not a recommendation)", items: cb.policy_checklist.criteria.map(function (x) { return x.label + ": " + x.result + (x.passages && x.passages.length ? ' — "' + x.passages[0].snippet + '"' : ""); }) });
    if (rec.tags) secs.push({ heading: "Tags", text: rec.tags });
    if (rec.partners || rec.opponents) secs.push({ heading: "Coalition", text: "Partners: " + (rec.partners || "—") + "; Opponents: " + (rec.opponents || "—") });
    var notes = c && c.getNotes ? c.getNotes(bill.id) : "";
    if (notes) secs.push({ heading: "Notes", text: notes });
    return secs;
  }
  function decorateBrief() {
    var modal = document.getElementById("tf-modal-backdrop");
    if (!modal || modal.dataset.b5) return;
    var h = modal.querySelector(".tf-modal-head h3");
    if (!h || h.textContent.indexOf("One-Page Bill Brief") !== 0) return;
    modal.dataset.b5 = "1";
    var label = h.textContent.replace(/^One-Page Bill Brief\s+—\s+/, "").trim();
    var bill = bills().find(function (b) { return ((b.jurisdiction || "") + " " + (b.number || "")).trim() === label; });
    var toolbar = modal.querySelector(".brief-toolbar");
    if (toolbar && !toolbar.querySelector("#tf-brief-drive")) {
      toolbar.insertAdjacentHTML("beforeend", ' <button type="button" class="btn secondary" id="tf-brief-drive">Save to Drive (Drafts)</button> <span id="tf-brief-drive-status" class="detail-muted" role="status"></span>');
      toolbar.querySelector("#tf-brief-drive").addEventListener("click", function () {
        var st = toolbar.querySelector("#tf-brief-drive-status");
        if (!bill) { st.textContent = "Bill not found."; return; }
        st.textContent = "Creating Google Doc…";
        syncPost({ op: "create_brief_doc", docTitle: label + " — Bill Brief", subtitle: bill.title || "", url: bill.official_url || "", sections: briefSections(bill) }).then(function (res) {
          if (res && res.docUrl) st.innerHTML = 'Saved: <a href="' + esc(res.docUrl) + '" target="_blank" rel="noopener">Open in Drive &#8599;</a>';
          else st.textContent = (res && res.error) || "Could not save (Sync Bridge unavailable).";
        });
      });
    }
    if (bill && bc(bill.id).policy_checklist) {
      var sheet = modal.querySelector(".bill-brief-sheet");
      if (sheet) sheet.insertAdjacentHTML("beforeend", checklistHtml(bc(bill.id).policy_checklist, false));
    }
  }

  // ================= lifecycle =================
  var scheduled = false;
  function refreshDom() {
    scheduled = false;
    if (!ctx() || !ctx().getData || !ctx().getData()) return;
    setupFocusMode();
    setupViews();
    setupReports();
    decorateCards();
    decorateHearings();
    decorateBrief();
  }
  function schedule() { if (!scheduled) { scheduled = true; setTimeout(refreshDom, 30); } }
  function startObserver() {
    var root = document.getElementById("app-root") || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
    new MutationObserver(schedule).observe(document.body, { childList: true });
    document.addEventListener("click", function (e) {
      var r = e.target.closest("[data-b5-redline]");
      if (r) openRedline(r.dataset.b5Redline);
    });
    window.addEventListener("scroll", function () { lazyRenderVisible(); }, { passive: true });
    schedule();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObserver); else startObserver();

  function renderCommandCenter() {
    renderSessionBoard();
    renderAgendaChanges();
    renderFiscalNotes();
    setupReports();
    applyLayout();
    setTimeout(lazyRenderVisible, 50);
  }

  window.TrackerBatch5 = {
    deferSection: deferSection,
    renderCommandCenter: renderCommandCenter,
    viewPredicate: viewPredicate,
    setRemoteViews: setRemoteViews,
    companionGroups: companionGroups,
    buildYtdReport: buildYtdReport,
    buildEosReport: buildEosReport,
    diffLines: diffLines
  };
})();
