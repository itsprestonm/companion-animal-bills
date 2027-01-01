(function () {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // #27: 6-stage Bill Progress Bar HTML
  var STAGES = [
    { key: "filed", label: "Filed" },
    { key: "committee", label: "Committee" },
    { key: "floor", label: "Floor" },
    { key: "second_chamber", label: "2nd Chamber" },
    { key: "governor", label: "Governor" },
    { key: "enacted", label: "Enacted" }
  ];
  function progressBarHtml(prog) {
    if (!prog) return "";
    var isDead = prog.key === "dead";
    var step = typeof prog.step === "number" ? prog.step : 0;
    return '<div class="progress-track' + (isDead ? " is-dead" : "") + '" aria-label="Bill progress: ' + esc(prog.label || "") + '">' +
      STAGES.map(function (st, idx) {
        var cls = "pt-step";
        if (isDead && idx === 0) cls += " is-dead";
        else if (!isDead && idx < step) cls += " is-done";
        else if (!isDead && idx === step) cls += " is-cur";
        return '<span class="' + cls + '"><span class="pt-dot"></span><span class="pt-lbl">' + esc(st.label) + '</span></span>';
      }).join("") +
      (isDead ? '<span class="pt-dead-tag">Failed / Dead</span>' : "") +
    '</div>';
  }

  // #28: Pure inline SVG Filing Trends Chart (2027 vs 2026 vs 2025 by week, filterable by topic)
  function renderFilingTrends(el, trends, selectedTopic) {
    if (!el) return;
    var years = ["2025", "2026", "2027"];
    var colors = { "2025": "#94a3b8", "2026": "#60a5fa", "2027": "#1b365d" };
    var topics = {};
    years.forEach(function (y) {
      var ym = (trends && trends[y]) || {};
      Object.keys(ym).forEach(function (w) {
        Object.keys(ym[w] || {}).forEach(function (t) { topics[t] = true; });
      });
    });
    var topicList = Object.keys(topics).sort();
    var activeTopic = selectedTopic || "all";

    var maxW = 20, maxVal = 1;
    var series = {};
    years.forEach(function (y) {
      series[y] = [];
      var ym = (trends && trends[y]) || {};
      for (var w = 1; w <= 52; w++) {
        var tmap = ym[String(w)] || {};
        var v = activeTopic === "all"
          ? Object.keys(tmap).reduce(function (a, k) { return a + Number(tmap[k] || 0); }, 0)
          : Number(tmap[activeTopic] || 0);
        if (v > 0 && w > maxW) maxW = w;
        if (v > maxVal) maxVal = v;
        series[y].push({ w: w, v: v });
      }
    });
    maxW = Math.min(52, Math.max(12, maxW));
    var W = 680, H = 190, padL = 34, padR = 16, padT = 16, padB = 28;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    function sx(w) { return padL + ((w - 1) / Math.max(1, maxW - 1)) * plotW; }
    function sy(v) { return padT + plotH - (v / maxVal) * plotH; }

    var paths = years.map(function (y) {
      var pts = series[y].slice(0, maxW).map(function (p) { return sx(p.w).toFixed(1) + "," + sy(p.v).toFixed(1); }).join(" ");
      var hasAny = series[y].some(function (p) { return p.v > 0; });
      if (!hasAny) return "";
      return '<polyline fill="none" stroke="' + colors[y] + '" stroke-width="' + (y === "2027" ? "2.6" : "1.8") + '" points="' + pts + '"/>';
    }).join("");

    var xTicks = [1, Math.round(maxW / 4), Math.round(maxW / 2), Math.round(maxW * 3 / 4), maxW].map(function (w) {
      return '<text x="' + sx(w).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="10" fill="#64748b">W' + w + '</text>';
    }).join("");
    var yTicks = [0, Math.ceil(maxVal / 2), maxVal].map(function (v) {
      return '<line x1="' + padL + '" y1="' + sy(v).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + sy(v).toFixed(1) + '" stroke="#e2e8f0" stroke-dasharray="3,3"/>' +
        '<text x="' + (padL - 6) + '" y="' + (sy(v) + 3).toFixed(1) + '" text-anchor="end" font-size="10" fill="#64748b">' + v + '</text>';
    }).join("");

    var selectHtml = '<div class="ft-controls"><label>Topic: <select id="cc-trends-topic"><option value="all">All topics</option>' +
      topicList.map(function (t) { return '<option value="' + esc(t) + '"' + (t === activeTopic ? " selected" : "") + '>' + esc(t) + '</option>'; }).join("") +
      '</select></label><span class="ft-legend"><span style="color:#1b365d">■ 2027</span> <span style="color:#60a5fa">■ 2026</span> <span style="color:#94a3b8">■ 2025</span></span></div>';

    el.innerHTML = selectHtml +
      '<svg class="ft-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Bills filed per week by year">' +
      yTicks + paths + xTicks + '</svg>' +
      '<p class="cc-foot">2027 uses live tracker filed dates; 2025 &amp; 2026 curves populate incrementally from cached LegiScan bulk datasets.</p>';

    var sel = el.querySelector("#cc-trends-topic");
    if (sel) sel.addEventListener("change", function () { renderFilingTrends(el, trends, sel.value); });
  }

  // #32: Client-side Full-Text Search Index & Snippet Extractor
  var ftIndex = null;
  function buildSearchIndex(bills, campBills) {
    ftIndex = {};
    (bills || []).forEach(function (b) {
      var bc = (campBills && campBills[b.id]) || {};
      var text = [b.title || "", b.summary || "", bc.search_excerpt || ""].join(" ").replace(/\s+/g, " ").trim();
      ftIndex[b.id] = { raw: text, lower: text.toLowerCase() };
    });
  }
  function searchSnippet(billId, query) {
    if (!query || query.length < 3 || !ftIndex || !ftIndex[billId]) return "";
    var q = query.trim().toLowerCase();
    var entry = ftIndex[billId];
    var pos = entry.lower.indexOf(q);
    if (pos === -1) return "";
    var start = Math.max(0, pos - 45);
    var end = Math.min(entry.raw.length, pos + q.length + 75);
    var raw = (start > 0 ? "…" : "") + entry.raw.slice(start, end) + (end < entry.raw.length ? "…" : "");
    var safe = esc(raw);
    var re = new RegExp("(" + q.replace(/[.*+?^$()|[\]\\]/g, "\\$&") + ")", "ig");
    return safe.replace(re, "<mark>$1</mark>");
  }

  // #31: Red-Flag Passage Viewer Modal (flags only, never stances)
  function openRedFlagModal(bill, flags) {
    var html = '<p class="detail-muted" style="margin-top:0">Automated keyword/regex flags only (not a policy stance). Edit rules in <code>scripts/red_flag_rules.json</code>.</p>' +
      (flags || []).map(function (f) {
        return '<div class="rf-item"><strong>' + esc(f.label) + '</strong><blockquote>' + esc(f.snippet) + '</blockquote></div>';
      }).join("");
    if (window.TrackerFeatures && window.TrackerFeatures.closeModal) {
      var existing = document.getElementById("tf-modal-backdrop");
      if (existing) existing.remove();
    }
    var div = document.createElement("div");
    div.id = "tf-modal-backdrop";
    div.className = "tf-modal-backdrop";
    div.innerHTML = '<div class="tf-modal" role="dialog" aria-modal="true"><div class="tf-modal-head"><h3>Red-Flag Passages — ' + esc(bill.jurisdiction + " " + bill.number) + '</h3><button type="button" class="tf-modal-close">&times;</button></div><div class="tf-modal-body">' + html + '</div></div>';
    document.body.appendChild(div);
    div.addEventListener("click", function (e) { if (e.target === div || e.target.closest(".tf-modal-close")) div.remove(); });
  }

  // Render all Batch 3 Command Center panels:
  // #22 Testimony deadlines, #23 Past champions, #24 Local ordinances, #28 Filing trends,
  // #31 Red-flag watch, #34 Enacted-law library, #38 Interim studies, #39 Ballot measures, #40 Sponsor turnover
  function renderBatch3CommandCenter(ctx) {
    var data = ctx.data || {};
    var news = ctx.news || {};
    var bills = data.bills || [];
    var camp = (data.meta && data.meta.campaign) || {};
    var cb = camp.bills || {};

    buildSearchIndex(bills, cb);

    // #28 Filing trends chart
    renderFilingTrends(document.getElementById("cc-filing-trends"), camp.filing_trends || {}, "all");

    // #31 Red-flag watch list
    var rfEl = document.getElementById("cc-red-flags");
    if (rfEl) {
      var flagged = bills.filter(function (b) { return ((cb[b.id] || {}).red_flags || []).length > 0; });
      rfEl.innerHTML = flagged.length
        ? '<ul class="cc-list">' + flagged.slice(0, 10).map(function (b) {
            var fs = cb[b.id].red_flags;
            return '<li class="cc-list-item"><span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(b.id) + '">' + esc(b.jurisdiction + " " + b.number) + '</button>' +
              '<span class="cc-list-sub">' + esc(fs.map(function (x) { return x.label; }).join(" · ")) + '</span></span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No red-flag passages detected in currently cached bill texts or summaries.</p>';
    }

    // #23 Past champions (2025-2026)
    var pcEl = document.getElementById("cc-past-champions");
    if (pcEl) {
      var pc = camp.past_champions || {};
      var zeroStates = pc.zero_2027_states || [];
      var bySt = pc.by_state || {};
      var stKeys = Object.keys(bySt).sort();
      var zeroHtml = zeroStates.length
        ? '<p class="detail-muted"><strong>States with no 2027 bills filed yet (' + zeroStates.length + '):</strong> ' + esc(zeroStates.slice(0, 18).join(", ")) + (zeroStates.length > 18 ? "…" : "") + '</p>'
        : "";
      if (stKeys.length) {
        pcEl.innerHTML = zeroHtml + '<div class="tf-table-wrap"><table class="tf-table"><thead><tr><th>State</th><th>Top 2025–2026 Sponsors</th></tr></thead><tbody>' +
          stKeys.slice(0, 15).map(function (st) {
            var list = (bySt[st] || []).slice(0, 4).map(function (ch) {
              return ch.name + (ch.party ? " (" + ch.party + ")" : "") + " [" + (ch.bills || []).length + "]";
            }).join(", ");
            return '<tr><td><strong>' + esc(st) + '</strong></td><td>' + esc(list) + '</td></tr>';
          }).join("") + '</tbody></table></div>';
      } else {
        pcEl.innerHTML = zeroHtml + '<p class="detail-muted">Past champions populate automatically from LegiScan 2025–2026 bulk datasets on the next 50-state sweep (cached 30 days, ~5 datasets/run).</p>';
      }
    }

    // #34 Enacted-law library
    var enEl = document.getElementById("cc-enacted-laws");
    if (enEl) {
      var laws = camp.enacted_laws || [];
      enEl.innerHTML = laws.length
        ? '<ul class="cc-list">' + laws.map(function (l) {
            return '<li class="cc-list-item"><span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(l.bill_id) + '">' + esc(l.state + " " + l.number) + '</button>' +
              '<span class="cc-list-sub">' + esc(l.title) + '</span></span><span class="cc-count">Eff: ' + esc(l.effective_date) + '</span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No tracked 2027 bills have been enacted yet. Effective dates will appear here and in your ICS feeds as bills become law.</p>';
    }

    // #40 Sponsor turnover alerts
    var toEl = document.getElementById("cc-sponsor-turnover");
    if (toEl) {
      var alerts = camp.sponsor_turnover || [];
      toEl.innerHTML = alerts.length
        ? '<ul class="cc-list">' + alerts.slice(0, 10).map(function (a) {
            return '<li class="cc-list-item"><span class="cc-list-main"><strong>' + esc(a.name) + '</strong> (' + esc(a.state) + ')<span class="cc-list-sub">' + esc(a.change) + '</span></span><span class="cc-count">' + esc(a.detected_at) + '</span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No sponsor retirements, party/chamber shifts, or committee changes detected yet.</p>';
    }

    // #24 Local ordinances, #38 Interim studies, #39 Ballot measures
    function renderWatchList(elId, items, emptyMsg) {
      var el = document.getElementById(elId);
      if (!el) return;
      el.innerHTML = (items && items.length)
        ? '<ul class="cc-list">' + items.slice(0, 10).map(function (it) {
            var also = (it.also_covered_by && it.also_covered_by.length)
              ? ' · Also: ' + it.also_covered_by.map(function (o) { return o.source; }).join(", ")
              : "";
            return '<li class="cc-list-item"><span class="cc-list-main"><a href="' + esc(it.url) + '" target="_blank" rel="noopener">' + esc(it.title) + ' &#8599;</a>' +
              '<span class="cc-list-sub">' + esc(it.source || "") + (it.publishedDate ? " · " + esc(it.publishedDate) : "") + esc(also) + '</span></span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">' + esc(emptyMsg) + '</p>';
    }
    renderWatchList("cc-local-ordinances", news.local_ordinances, "US city/county animal ordinances populate on the next daily news refresh.");
    renderWatchList("cc-interim-studies", news.interim_studies, "US interim committee & study items populate on the next daily news refresh.");
    renderWatchList("cc-ballot-measures", news.ballot_measures, "US state & local animal ballot measures populate on the next daily news refresh.");
  }

  window.TrackerBatch3 = {
    progressBarHtml: progressBarHtml,
    searchSnippet: searchSnippet,
    openRedFlagModal: openRedFlagModal,
    renderBatch3CommandCenter: renderBatch3CommandCenter
  };
})();
