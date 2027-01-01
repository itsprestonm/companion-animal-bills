(function () {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Inline SVG US Hex/Grid Geographic Map (all 50 states + DC + US Congress)
  // Crisp inline SVG polygons positioned geographically so every state (incl. small NE states & DC)
  // is easy to tap on mobile and click on PC.
  var SVG_STATES = [
    ["AK","Alaska",0,0],["ME","Maine",10,0],
    ["VT","Vermont",9,1],["NH","New Hampshire",10,1],
    ["WA","Washington",0,2],["ID","Idaho",1,2],["MT","Montana",2,2],["ND","North Dakota",3,2],["MN","Minnesota",4,2],["IL","Illinois",5,2],["WI","Wisconsin",6,2],["MI","Michigan",7,2],["NY","New York",8,2],["MA","Massachusetts",9,2],["RI","Rhode Island",10,2],
    ["OR","Oregon",0,3],["NV","Nevada",1,3],["WY","Wyoming",2,3],["SD","South Dakota",3,3],["IA","Iowa",4,3],["IN","Indiana",5,3],["OH","Ohio",6,3],["PA","Pennsylvania",7,3],["NJ","New Jersey",8,3],["CT","Connecticut",9,3],
    ["CA","California",0,4],["UT","Utah",1,4],["CO","Colorado",2,4],["NE","Nebraska",3,4],["MO","Missouri",4,4],["KY","Kentucky",5,4],["WV","West Virginia",6,4],["VA","Virginia",7,4],["MD","Maryland",8,4],["DE","Delaware",9,4],
    ["AZ","Arizona",1,5],["NM","New Mexico",2,5],["KS","Kansas",3,5],["AR","Arkansas",4,5],["TN","Tennessee",5,5],["NC","North Carolina",6,5],["SC","South Carolina",7,5],["DC","District of Columbia",8,5],
    ["OK","Oklahoma",3,6],["LA","Louisiana",4,6],["MS","Mississippi",5,6],["AL","Alabama",6,6],["GA","Georgia",7,6],
    ["HI","Hawaii",0,7],["TX","Texas",3,7],["FL","Florida",7,7],["US","Federal",10,7]
  ];

  function renderSvgUsMap(el, countsByState, onStateClick) {
    if (!el) return;
    var maxPW = 1;
    Object.keys(countsByState).forEach(function (st) {
      var o = countsByState[st];
      var pw = (o.priority || 0) + (o.watch || 0);
      if (pw > maxPW) maxPW = pw;
    });
    var cellW = 52, cellH = 44, gap = 5, pad = 6;
    var w = 11 * (cellW + gap) + pad * 2;
    var h = 8 * (cellH + gap) + pad * 2;

    var rects = SVG_STATES.map(function (st) {
      var abbr = st[0], name = st[1], col = st[2], row = st[3];
      var x = pad + col * (cellW + gap);
      var y = pad + row * (cellH + gap);
      var o = countsByState[name] || { total: 0, priority: 0, watch: 0, inbox: 0, donttrack: 0 };
      var pw = (o.priority || 0) + (o.watch || 0);
      var fill = "#eef2f6", stroke = "#cbd5e1", txt = "#475569";
      if (pw > 0) {
        var ratio = pw / maxPW;
        if (ratio >= 0.65) { fill = "#1b365d"; stroke = "#0f2342"; txt = "#ffffff"; }
        else if (ratio >= 0.3) { fill = "#2563eb"; stroke = "#1d4ed8"; txt = "#ffffff"; }
        else { fill = "#93c5fd"; stroke = "#3b82f6"; txt = "#0f172a"; }
      } else if (o.total > 0) {
        fill = "#dbeafe"; stroke = "#93c5fd"; txt = "#1e3a8a";
      }
      var tip = name + ": " + pw + " Priority/Watch (" + (o.priority || 0) + " Priority, " + (o.watch || 0) + " Watch, " + (o.total || 0) + " total)";
      return '<g class="svg-state" role="button" tabindex="0" data-cc-state="' + esc(name) + '" aria-label="' + esc(tip) + '">' +
        '<title>' + esc(tip) + '</title>' +
        '<rect x="' + x + '" y="' + y + '" width="' + cellW + '" height="' + cellH + '" rx="7" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1.5"/>' +
        '<text x="' + (x + cellW / 2) + '" y="' + (y + 18) + '" text-anchor="middle" font-size="12" font-weight="700" fill="' + txt + '">' + abbr + '</text>' +
        '<text x="' + (x + cellW / 2) + '" y="' + (y + 34) + '" text-anchor="middle" font-size="11" font-weight="600" fill="' + txt + '">' + (pw > 0 ? pw : (o.total > 0 ? "(" + o.total + ")" : "")) + '</text>' +
      '</g>';
    }).join("");

    el.innerHTML = '<svg class="us-svg-map" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="Interactive US map colored by Priority and Watch bill count">' + rects + '</svg>';
  }

  function openModal(id, title, bodyHtml, extraClass) {
    var existing = document.getElementById("tf-modal-backdrop");
    if (existing) existing.remove();
    var div = document.createElement("div");
    div.id = "tf-modal-backdrop";
    div.className = "tf-modal-backdrop " + (extraClass || "");
    div.innerHTML =
      '<div class="tf-modal" role="dialog" aria-modal="true" aria-labelledby="tf-modal-title">' +
        '<div class="tf-modal-head"><h3 id="tf-modal-title">' + esc(title) + '</h3>' +
        '<button type="button" class="tf-modal-close" aria-label="Close">&times;</button></div>' +
        '<div class="tf-modal-body">' + bodyHtml + '</div>' +
      '</div>';
    document.body.appendChild(div);
    div.addEventListener("click", function (e) {
      if (e.target === div || e.target.closest(".tf-modal-close")) div.remove();
    });
    return div;
  }

  function closeModal() {
    var m = document.getElementById("tf-modal-backdrop");
    if (m) m.remove();
  }

  // Feature 1 & 5: Sponsor Profile Modal
  function openSponsorModal(sp, otherBills, onJumpBill) {
    var meta = [sp.state, sp.party ? "Party: " + sp.party : "", sp.chamber_role, sp.district ? "District " + sp.district : ""].filter(Boolean).join(" · ");
    var contactParts = [];
    if (sp.email) contactParts.push('<p><strong>Email:</strong> <a href="mailto:' + esc(sp.email) + '">' + esc(sp.email) + '</a></p>');
    if (sp.phone) contactParts.push('<p><strong>Phone:</strong> <a href="tel:' + esc(sp.phone) + '">' + esc(sp.phone) + '</a></p>');
    if (sp.office) contactParts.push('<p><strong>Office:</strong> ' + esc(sp.office) + '</p>');
    if (sp.url) contactParts.push('<p><a href="' + esc(sp.url) + '" target="_blank" rel="noopener">Official legislative profile &#8599;</a></p>');
    var contactHtml = contactParts.length
      ? '<div class="tf-section"><h4>Official Contact</h4>' + contactParts.join("") + '</div>'
      : '<div class="tf-section"><h4>Official Contact</h4><p class="detail-muted">Official contact card populates incrementally from Open States on the next sweep.</p></div>';

    var commHtml = (sp.committees && sp.committees.length)
      ? '<div class="tf-section"><h4>Committees</h4><ul class="detail-list">' + sp.committees.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join("") + '</ul></div>'
      : "";

    var vc = sp.vote_scorecard || null;
    var voteHtml = '<div class="tf-section"><h4>Legislator Vote Scorecard</h4>' +
      (vc && vc.total
        ? '<p><strong>Yea:</strong> ' + esc(vc.yea) + ' &middot; <strong>Nay:</strong> ' + esc(vc.nay) + ' &middot; <strong>NV/Absent:</strong> ' + esc((vc.nv || 0) + (vc.absent || 0)) + '</p>'
        : '<p class="detail-muted">No roll-call votes recorded on tracked 2027 animal bills yet.</p>') + '</div>';
    var billsHtml = '<div class="tf-section"><h4>Tracked Animal Bills (' + otherBills.length + ')</h4>' +
      (otherBills.length
        ? '<ul class="detail-list">' + otherBills.map(function (b) {
            return '<li><button type="button" class="jump-bill-btn" data-tf-jump="' + esc(b.bill_id || b.id) + '">' +
              esc((b.state || b.jurisdiction || "") + " " + (b.number || "")) + '</button> ' +
              (b.role ? '<span class="badge">' + esc(b.role) + '</span> ' : "") + esc(b.title || "") + '</li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No other tracked bills found.</p>') + '</div>';

    var modal = openModal("sponsor", sp.name || "Sponsor Profile",
      '<p class="detail-muted" style="margin-top:0">' + esc(meta) + '</p>' + contactHtml + commHtml + voteHtml + billsHtml
    );
    modal.addEventListener("click", function (e) {
      var j = e.target.closest("[data-tf-jump]");
      if (j && onJumpBill) { closeModal(); onJumpBill(j.dataset.tfJump); }
    });
  }

  // Feature 10: Printable One-Page Bill Brief (strictly from tracker data, zero AI prose)
  function openBillBrief(bill, bc, triageLabel, positionLabel, notes, readableDate) {
    var sponsors = (bc.sponsors || []).map(function (s) {
      return s.name + (s.party ? " (" + s.party + ")" : "") + (s.role === "Primary" ? " [Primary]" : "");
    }).join(", ") || "Not listed";
    var dls = (bc.deadlines || []).map(function (d) {
      return d.label + ": " + (readableDate(d.date) || d.date) + " (" + d.days_left + "d)";
    }).join(" · ");
    var hearings = (bc.hearings || []).map(function (h) {
      return "<li>" + esc((readableDate(h.date) || h.date) + (h.time ? " " + h.time : "") + (h.committee ? " — " + h.committee : "") + (h.location ? " (" + h.location + ")" : "")) + "</li>";
    }).join("");
    var votes = (bc.votes || []).map(function (v) {
      return "<li>" + esc((v.date || "") + " — " + (v.desc || "Roll call") + ": Yea " + (v.yea || 0) + ", Nay " + (v.nay || 0) + ", Absent " + (v.absent || 0)) + "</li>";
    }).join("");
    var tcs = (bc.text_changes || []).map(function (t) {
      return "<li><strong>" + esc(t.label || "Update") + "</strong> (" + esc(t.date || "") + "): " + esc(t.summary || "") + "</li>";
    }).join("");
    var sims = (bc.similar_bills || []).map(function (s) {
      return "<li>" + esc(s.jurisdiction + " " + s.number + " (" + (s.pct || Math.round((s.score || 0) * 100)) + "%) — " + s.title) + "</li>";
    }).join("");
    var news = (bc.related_news || []).map(function (n) {
      return "<li>" + esc(n.title + " (" + n.source + ", " + (n.publishedDate || "") + ")") + "</li>";
    }).join("");
    var hist = (Array.isArray(bill.actions) ? bill.actions : Object.keys(bill.actions || {}).map(function (k) { var a = bill.actions[k] || {}; return { date: a.date || "", action: a.status || a.action || k }; })).slice(-6).reverse().map(function (a) {
      return "<li>" + esc((a.date || "") + " — " + (a.action || a.description || "")) + "</li>";
    }).join("");

    var body =
      '<div class="brief-toolbar no-print"><button type="button" class="btn primary" id="tf-print-btn">Print / Save as PDF</button></div>' +
      '<div class="bill-brief-sheet">' +
        '<div class="brief-head">' +
          '<div class="brief-kicker">' + esc(bill.jurisdiction) + ' &middot; ' + esc(bill.issue || "") + (triageLabel ? ' &middot; ' + esc(triageLabel) : "") + (positionLabel ? ' &middot; Position: ' + esc(positionLabel) : "") + '</div>' +
          '<h2>' + esc(bill.jurisdiction + " " + bill.number) + ': ' + esc(bill.title) + '</h2>' +
          (bill.official_url ? '<p class="brief-url">' + esc(bill.official_url) + '</p>' : "") +
        '</div>' +
        '<div class="brief-grid">' +
          '<div><strong>Status:</strong> ' + esc(bill.status || bill.stage || "n/a") + '</div>' +
          '<div><strong>Last action:</strong> ' + esc((bill.last_action || "n/a") + (bill.last_action_date ? " (" + bill.last_action_date + ")" : "")) + '</div>' +
          (bc.passage_odds ? '<div><strong>Passage likelihood (heuristic):</strong> ' + esc(bc.passage_odds.tier.toUpperCase() + " (" + bc.passage_odds.score + "%)") + '</div>' : "") +
          (dls ? '<div><strong>2027 Deadlines:</strong> ' + esc(dls) + '</div>' : "") +
        '</div>' +
        '<div class="brief-sec"><h4>Official Description / Summary</h4><p>' + esc(bill.summary || bill.title || "") + '</p></div>' +
        (window.TrackerReference ? window.TrackerReference.block(bill, "brief") : "") +
        '<div class="brief-sec"><h4>Sponsors</h4><p>' + esc(sponsors) + '</p></div>' +
        (hearings ? '<div class="brief-sec"><h4>Hearings</h4><ul>' + hearings + '</ul></div>' : "") +
        (votes ? '<div class="brief-sec"><h4>Roll-Call Votes</h4><ul>' + votes + '</ul></div>' : "") +
        (tcs ? '<div class="brief-sec"><h4>Bill Text Changes</h4><ul>' + tcs + '</ul></div>' : "") +
        (hist ? '<div class="brief-sec"><h4>Recent History</h4><ul>' + hist + '</ul></div>' : "") +
        (sims ? '<div class="brief-sec"><h4>Similar / Model Bills</h4><ul>' + sims + '</ul></div>' : "") +
        (news ? '<div class="brief-sec"><h4>In the News</h4><ul>' + news + '</ul></div>' : "") +
        (notes ? '<div class="brief-sec"><h4>Notes</h4><p>' + esc(notes) + '</p></div>' : "") +
      '</div>';

    var modal = openModal("brief", "One-Page Bill Brief — " + bill.jurisdiction + " " + bill.number, body, "tf-modal-print");
    var pb = modal.querySelector("#tf-print-btn");
    if (pb) pb.addEventListener("click", function () { window.print(); });
  }

  // Feature 18: Side-by-Side Bill Comparison Modal
  function openCompareModal(billsList, getBillCampaign, getTriageLabel) {
    function tokSet(b) {
      return new Set(String((b.title || "") + " " + (b.summary || "")).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(function (w) { return w.length > 3; }));
    }
    function simPct(a, b) {
      var sa = tokSet(a), sb = tokSet(b), inter = 0;
      sa.forEach(function (w) { if (sb.has(w)) inter++; });
      var union = sa.size + sb.size - inter;
      return union ? Math.round((inter / union) * 100) : 0;
    }
    var pairs = [];
    for (var i = 0; i < billsList.length; i++) {
      for (var j = i + 1; j < billsList.length; j++) {
        pairs.push(billsList[i].jurisdiction + " " + billsList[i].number + " vs " + billsList[j].jurisdiction + " " + billsList[j].number + ": " + simPct(billsList[i], billsList[j]) + "% overlap");
      }
    }
    var cols = billsList.map(function (b) {
      var bc = getBillCampaign(b.id) || {};
      var sps = (bc.sponsors || []).slice(0, 5).map(function (s) { return s.name + (s.party ? " (" + s.party + ")" : ""); }).join(", ") || "—";
      var odds = bc.passage_odds ? (bc.passage_odds.tier.toUpperCase() + " (" + bc.passage_odds.score + "%)") : "—";
      var dl = (bc.deadlines && bc.deadlines[0]) ? (bc.deadlines[0].label + " (" + bc.deadlines[0].days_left + "d)") : "—";
      return '<div class="cmp-col">' +
        '<h4>' + esc(b.jurisdiction + " " + b.number) + '</h4>' +
        '<p class="cmp-title">' + esc(b.title) + '</p>' +
        '<dl class="cmp-dl">' +
          '<dt>Triage</dt><dd>' + esc(getTriageLabel(b)) + '</dd>' +
          '<dt>Topic</dt><dd>' + esc(b.issue || "—") + '</dd>' +
          '<dt>Stage / Status</dt><dd>' + esc((b.stage || "") + (b.status ? " — " + b.status : "")) + '</dd>' +
          '<dt>Last action</dt><dd>' + esc((b.last_action || "—") + (b.last_action_date ? " (" + b.last_action_date + ")" : "")) + '</dd>' +
          '<dt>Passage odds</dt><dd>' + esc(odds) + '</dd>' +
          '<dt>Next deadline</dt><dd>' + esc(dl) + '</dd>' +
          '<dt>Sponsors</dt><dd>' + esc(sps) + '</dd>' +
          '<dt>Summary</dt><dd>' + esc(b.summary || "—") + '</dd>' +
          (window.TrackerReference ? '<dt>Current state law</dt><dd>' + window.TrackerReference.block(b, "compare-law") + '</dd>' +
            '<dt>Polling</dt><dd>' + window.TrackerReference.block(b, "compare-poll") + '</dd>' : "") +
        '</dl>' +
      '</div>';
    }).join("");

    openModal("compare", "Side-by-Side Bill Comparison (" + billsList.length + " bills)",
      '<p class="cmp-sim-banner"><strong>Text / Topic Similarity:</strong> ' + esc(pairs.join(" · ")) + '</p>' +
      '<div class="cmp-grid">' + cols + '</div>',
      "tf-modal-wide"
    );
  }

  // Feature 12: Keyboard Shortcuts '?' Help Overlay
  function openShortcutsModal() {
    var rows = [
      ["J / ↓", "Next bill card"],
      ["K / ↑", "Previous bill card"],
      ["P", "Mark active bill Priority monitoring"],
      ["W", "Mark active bill Watch for movement"],
      ["D", "Mark active bill Don't track"],
      ["1 / 2 / 3 / 4 / 0", "Set Position (Support / Oppose / Neutral / Undecided / Clear)"],
      ["/", "Focus search box"],
      ["?", "Show / hide this shortcuts overlay"],
      ["Esc", "Close any open modal or clear focus"]
    ];
    var html = '<table class="tf-table"><thead><tr><th>Key</th><th>Action</th></tr></thead><tbody>' +
      rows.map(function (r) { return '<tr><td><kbd>' + esc(r[0]) + '</kbd></td><td>' + esc(r[1]) + '</td></tr>'; }).join("") +
      '</tbody></table><p class="detail-muted" style="margin-top:0.6rem">Shortcuts are disabled automatically while typing in search boxes, notes, or forms.</p>';
    openModal("shortcuts", "Keyboard Shortcuts", html);
  }

  // Command Center extra sections: Deadlines (8), Stale Priority (14), Governor's Desk (15), Committee Heat Map (17), State Scorecard (19)
  function renderCommandCenterExtras(ctx) {
    var data = ctx.data || {};
    var bills = data.bills || [];
    var camp = (data.meta && data.meta.campaign) || {};
    var cb = camp.bills || {};

    // 8. Upcoming Deadlines (Priority & tracked states)
    var dlEl = document.getElementById("cc-deadlines");
    if (dlEl) {
      var seen = {};
      var items = [];
      bills.forEach(function (b) {
        var tr = ctx.getTriage(b);
        if (tr !== "priority" && tr !== "watch") return;
        var bc = cb[b.id] || {};
        (bc.deadlines || []).forEach(function (d) {
          var k = b.jurisdiction + "|" + d.label + "|" + d.date;
          if (!seen[k]) {
            seen[k] = { state: b.jurisdiction, label: d.label, date: d.date, days_left: d.days_left, warn_14d: d.warn_14d, priority: 0, watch: 0 };
            items.push(seen[k]);
          }
          if (tr === "priority") seen[k].priority++; else seen[k].watch++;
        });
      });
      items.sort(function (a, b) { return a.days_left - b.days_left || b.priority - a.priority; });
      dlEl.innerHTML = items.length
        ? '<ul class="cc-list">' + items.slice(0, 12).map(function (it) {
            return '<li class="cc-list-item">' +
              '<span class="cc-list-main"><button type="button" class="cc-linkbtn" data-cc-state="' + esc(it.state) + '">' + esc(it.state + " — " + it.label) + '</button>' +
              '<span class="cc-list-sub">' + esc(ctx.readableDate(it.date) || it.date) + ' · ' + it.priority + ' Priority, ' + it.watch + ' Watch</span></span>' +
              '<span class="cc-count' + (it.warn_14d ? " is-soon" : "") + '">' + (it.days_left === 0 ? "Today" : it.days_left + "d") + '</span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No upcoming 2027 deadlines for tracked states.</p>';
    }

    // 14. Stale Priority Bills (30+ days without action)
    var stEl = document.getElementById("cc-stale");
    if (stEl) {
      var stale = bills.filter(function (b) {
        if (ctx.getTriage(b) !== "priority") return false;
        var bc = cb[b.id] || {};
        return bc.is_stale_priority || (bc.days_since_action >= 30);
      }).sort(function (a, b) { return ((cb[b.id] || {}).days_since_action || 0) - ((cb[a.id] || {}).days_since_action || 0); });
      stEl.innerHTML = stale.length
        ? '<ul class="cc-list">' + stale.slice(0, 10).map(function (b) {
            var d = (cb[b.id] || {}).days_since_action || 30;
            return '<li class="cc-list-item">' +
              '<span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(b.id) + '">' + esc(b.jurisdiction + " " + b.number) + '</button>' +
              '<span class="cc-list-sub">' + esc((b.title || "").slice(0, 85)) + '</span></span>' +
              '<span class="cc-count is-soon">' + d + 'd idle</span></li>';
          }).join("") + '</ul>' + (stale.length > 10 ? '<p class="cc-foot">Showing 10 of ' + stale.length + ' stale Priority bills.</p>' : "")
        : '<p class="detail-muted">No Priority bills have been idle for 30+ days.</p>';
    }

    // 15. Governor's Desk Watch
    var govEl = document.getElementById("cc-govdesk");
    if (govEl) {
      var govs = bills.filter(function (b) { return (cb[b.id] || {}).governor_desk; });
      govEl.innerHTML = govs.length
        ? '<ul class="cc-list">' + govs.map(function (b) {
            var g = cb[b.id].governor_desk;
            return '<li class="cc-list-item">' +
              '<span class="cc-list-main"><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(b.id) + '">' + esc(b.jurisdiction + " " + b.number) + '</button>' +
              '<span class="cc-list-sub">Deadline: ' + esc(ctx.readableDate(g.deadline_date) || g.deadline_date) + (g.pocket_veto ? " · Pocket veto state" : "") + '</span></span>' +
              '<span class="cc-count is-soon">' + g.days_left + 'd left</span></li>';
          }).join("") + '</ul>'
        : '<p class="detail-muted">No tracked bills are currently on a governor&rsquo;s desk.</p>';
    }

    // 17. Committee Heat Map
    var hmEl = document.getElementById("cc-committee-heatmap");
    if (hmEl) {
      var rows = camp.committee_heatmap || [];
      hmEl.innerHTML = rows.length
        ? '<div class="tf-table-wrap"><table class="tf-table"><thead><tr><th>State</th><th>Committee</th><th>Chair (Open States)</th><th>Priority</th><th>Watch</th><th>Total</th></tr></thead><tbody>' +
          rows.slice(0, 15).map(function (r) {
            var heat = r.priority >= 2 ? "heat-high" : (r.total >= 2 ? "heat-med" : "heat-low");
            return '<tr class="' + heat + '"><td><button type="button" class="cc-linkbtn" data-cc-state="' + esc(r.state) + '">' + esc(r.state) + '</button></td>' +
              '<td>' + esc(r.committee) + '</td><td>' + esc(r.chair || "—") + '</td>' +
              '<td><strong>' + r.priority + '</strong></td><td>' + r.watch + '</td><td>' + r.total + '</td></tr>';
          }).join("") + '</tbody></table></div>'
        : '<p class="detail-muted">Committee referrals will populate once bills are referred in 2027 sessions.</p>';
    }

    // 19. State Scorecard
    var scEl = document.getElementById("cc-state-scorecard");
    if (scEl) {
      var srows = camp.state_scorecard || [];
      scEl.innerHTML = srows.length
        ? '<div class="tf-table-wrap"><table class="tf-table"><thead><tr><th>State</th><th>Introduced</th><th>Active</th><th>Passed</th><th>Failed/Dead</th><th>Topics</th></tr></thead><tbody>' +
          srows.map(function (s) {
            var topics = Object.keys(s.by_topic || {}).sort(function (a, b) { return s.by_topic[b].introduced - s.by_topic[a].introduced; })
              .map(function (t) { return t + " (" + s.by_topic[t].introduced + ")"; }).join(", ");
            return '<tr><td><button type="button" class="cc-linkbtn" data-cc-state="' + esc(s.state) + '">' + esc(s.state) + '</button></td>' +
              '<td><strong>' + s.introduced + '</strong></td><td>' + s.active + '</td><td>' + s.passed + '</td><td>' + s.failed + '</td>' +
              '<td class="detail-muted">' + esc(topics) + '</td></tr>';
          }).join("") + '</tbody></table></div>'
        : '<p class="detail-muted">No active state bills tracked yet.</p>';
    }
  }

  window.TrackerFeatures = {
    renderSvgUsMap: renderSvgUsMap,
    openModal: openModal,
    openSponsorModal: openSponsorModal,
    openBillBrief: openBillBrief,
    openCompareModal: openCompareModal,
    openShortcutsModal: openShortcutsModal,
    renderCommandCenterExtras: renderCommandCenterExtras,
    closeModal: closeModal
  };
})();
