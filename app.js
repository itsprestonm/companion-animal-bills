/* National Companion Animal Bill Action Tracker - static front end. Decrypts data/tracker.enc.json in the browser after the password is entered. */
(function () {
  "use strict";

  var state = { stance: "all", stage: "all", jurisdiction: "all", issue: "all", flag: "all", triage: "inbox", q: "", sort: "updated-desc" };

  // ----- Flag / star important bills -----
  // Saved per browser as { billId: true | false }. A bill with no saved choice uses Boolean(bill.flagged) from the data.
  var FLAG_KEY = "tracker.flags.v1";
  var flagOverrides = {};
  try { flagOverrides = JSON.parse(localStorage.getItem(FLAG_KEY) || "{}") || {}; } catch (e) { flagOverrides = {}; }
  if (typeof flagOverrides !== "object" || Array.isArray(flagOverrides)) flagOverrides = {};

  function isFlagged(bill) {
    if (!bill) return false;
    if (Object.prototype.hasOwnProperty.call(flagOverrides, bill.id)) return flagOverrides[bill.id] === true;
    return bill.flagged === true;
  }

  function saveFlags() {
    try { localStorage.setItem(FLAG_KEY, JSON.stringify(flagOverrides)); } catch (e) { /* storage unavailable */ }
  }

  function setFlag(bill, on) {
    if (Boolean(bill.flagged) === on) delete flagOverrides[bill.id];
    else flagOverrides[bill.id] = on;
    saveFlags();
  }

  function flaggedCount() {
    return ((data && data.bills) || []).filter(isFlagged).length;
  }

  function updateFlagChip() {
    var chip = document.getElementById("flagged-chip");
    if (!chip) return;
    var n = flaggedCount();
    chip.innerHTML = (n ? "&#9733;" : "&#9734;") + " Flagged (" + n + ")";
  }

  function flagButtonHtml(bill) {
    var on = isFlagged(bill);
    var label = esc(bill.number || bill.id);
    return '<button type="button" class="flag-btn' + (on ? " flagged" : "") + '" data-flag-id="' + esc(bill.id) +
      '" aria-pressed="' + (on ? "true" : "false") + '" aria-label="' + (on ? "Unflag " : "Flag ") + label + '" title="' +
      (on ? "Unflag this bill" : "Flag this bill as important") + '"><span class="flag-star" aria-hidden="true">' +
      (on ? "&#9733;" : "&#9734;") + '</span><span class="flag-text">' + (on ? "Flagged" : "Flag") + "</span></button>";
  }

  // ----- Triage: Needs Triage / Priority Monitoring / Watch for Movement -----
  // Saved per browser as { billId: "inbox" | "priority" | "watch" }. A bill with no saved choice
  // uses bill.triage from the data when it is valid, otherwise "inbox".
  var TRIAGE_KEY = "tracker.triage.v1";
  var TRIAGE_VALUES = ["inbox", "priority", "watch"];
  var TRIAGE_LABELS = { inbox: "Home (Needs Triage)", priority: "Priority Monitoring", watch: "Watch for Movement or Changes" };
  var TRIAGE_SHORT = { inbox: "Home (Needs Triage)", priority: "Priority Monitoring", watch: "Watch for Movement" };
  var triageOverrides = {};
  try { triageOverrides = JSON.parse(localStorage.getItem(TRIAGE_KEY) || "{}") || {}; } catch (e) { triageOverrides = {}; }
  if (typeof triageOverrides !== "object" || Array.isArray(triageOverrides)) triageOverrides = {};

  function validTriage(v) { return TRIAGE_VALUES.indexOf(v) !== -1; }

  function dataTriage(bill) { return validTriage(bill && bill.triage) ? bill.triage : "inbox"; }

  function getTriage(bill) {
    if (!bill) return "inbox";
    var v = triageOverrides[bill.id];
    if (Object.prototype.hasOwnProperty.call(triageOverrides, bill.id) && validTriage(v)) return v;
    return dataTriage(bill);
  }

  function saveTriage() {
    try { localStorage.setItem(TRIAGE_KEY, JSON.stringify(triageOverrides)); } catch (e) { /* storage unavailable */ }
  }

  function setTriage(bill, value) {
    if (!validTriage(value)) return;
    if (dataTriage(bill) === value) delete triageOverrides[bill.id];
    else triageOverrides[bill.id] = value;
    saveTriage();
  }

  function findBillById(id) {
    return ((data && data.bills) || []).filter(function (x) { return x.id === id; })[0] || null;
  }

  function billShortName(bill) {
    return ((bill.jurisdiction ? bill.jurisdiction + " " : "") + (bill.number || bill.id)).trim();
  }

  function triageControlsHtml(bill) {
    var cur = getTriage(bill);
    var id = esc(bill.id);
    var name = esc(billShortName(bill));
    function btn(value, text, title) {
      var on = cur === value;
      return '<button type="button" class="triage-btn triage-' + value + (on ? " active" : "") + '" data-triage-id="' + id +
        '" data-triage-set="' + value + '" aria-pressed="' + (on ? "true" : "false") + '" title="' + esc(title) + '" aria-label="' +
        esc(title) + ": " + name + '">' + text + "</button>";
    }
    return '<div class="triage-controls" role="group" aria-label="Triage for ' + name + '">' +
      '<span class="triage-current triage-current-' + cur + '">' + esc(TRIAGE_LABELS[cur]) + "</span>" +
      '<span class="triage-btns">' +
      btn("priority", "Priority", "Move to Priority Monitoring") +
      btn("watch", "Watch", "Move to Watch for Movement or Changes") +
      btn("inbox", "Reset to Inbox", "Reset to Needs Triage") +
      "</span></div>";
  }

  function setTabState() {
    var btns = document.querySelectorAll("#triage-tabs [data-triage-tab]");
    Array.prototype.forEach.call(btns, function (b) {
      var on = b.getAttribute("data-triage-tab") === state.triage;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function updateTriageTabs() {
    var bills = (data && data.bills) || [];
    var counts = { inbox: 0, priority: 0, watch: 0, all: bills.length };
    bills.forEach(function (b) { counts[getTriage(b)]++; });
    TRIAGE_VALUES.concat(["all"]).forEach(function (k) {
      var el = document.querySelector('[data-triage-count="' + k + '"]');
      if (el) el.textContent = "(" + counts[k] + ")";
    });
    setTabState();
  }

  // Move a bill and offer Undo for about 5 seconds.
  function moveTriage(bill, value, withUndo) {
    if (!bill || !validTriage(value)) return;
    var prev = getTriage(bill);
    if (prev === value) {
      if (value !== "inbox") toast(billShortName(bill) + " is already in " + TRIAGE_SHORT[value]);
      return;
    }
    var leavesList = !!state.triage && state.triage !== "all" && value !== state.triage;
    var exitDir = value === "priority" ? "right" : (value === "watch" ? "left" : (prev === "priority" ? "left" : "right"));
    setTriage(bill, value);
    syncBillChange(bill, prev, value);
    function finish() {
      render();
      afterMove(bill, value, prev, withUndo);
    }
    if (leavesList) {
      updateTriageTabs();
      animateTriageExit(bill.id, exitDir, finish);
    } else {
      finish();
    }
  }

  // Smoothly slide and fade a card out of the current list (skipped when the user prefers reduced motion).
  var TRIAGE_EXIT_MS = 200;
  var exitSeq = 0;
  function prefersReducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) { return false; }
  }
  function findWrap(id) {
    var wraps = document.querySelectorAll("#bill-list .swipe-wrap");
    for (var i = 0; i < wraps.length; i++) if (wraps[i].getAttribute("data-bill-id") === id) return wraps[i];
    return null;
  }
  function animateTriageExit(id, dir, done) {
    var seq = ++exitSeq;
    var wrap = findWrap(id);
    if (!wrap || prefersReducedMotion()) { done(); return; }
    var cardEl = wrap.querySelector(".card");
    var h = wrap.offsetHeight;
    wrap.classList.add("triage-leaving", "triage-leaving-" + dir);
    wrap.style.height = h + "px";
    if (cardEl) {
      cardEl.style.transition = "";
      cardEl.style.transform = "";
      void wrap.offsetWidth;
      cardEl.style.transform = "translateX(" + (dir === "right" ? "" : "-") + "105%)";
      cardEl.style.opacity = "0";
    }
    requestAnimationFrame(function () {
      wrap.style.height = "0px";
      wrap.style.marginBottom = "-18px";
      wrap.style.opacity = "0";
    });
    setTimeout(function () { if (seq === exitSeq) done(); }, TRIAGE_EXIT_MS);
  }

  function focusBillSoon(id) {
    setTimeout(function () {
      var el = document.getElementById(id);
      if (!el) return;
      el.setAttribute("tabindex", "-1");
      try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    }, 0);
  }

  function afterMove(bill, value, prev, withUndo) {
    var msg = value === "inbox" ? "Moved " + billShortName(bill) + " back to Needs Triage" :
      "Moved " + billShortName(bill) + " to " + TRIAGE_SHORT[value];
    if (withUndo === false) { toast(msg); return; }
    undoToast(msg, function () {
      setTriage(bill, prev);
      syncBillChange(bill, value, prev);
      render();
      toast("Undone. " + billShortName(bill) + " is back in " + TRIAGE_SHORT[prev]);
      focusBillSoon(bill.id);
    });
  }

  function undoToast(msg, onUndo) {
    var t = document.getElementById("toast");
    t.textContent = "";
    var span = document.createElement("span");
    span.textContent = msg;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-undo";
    btn.textContent = "Undo";
    btn.addEventListener("click", function () {
      clearTimeout(toastTimer);
      t.classList.remove("show", "has-undo");
      onUndo();
    });
    t.appendChild(span);
    t.appendChild(btn);
    t.classList.add("show", "has-undo");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show", "has-undo"); }, 5000);
  }

  // Swipe gestures (touch, pen, and mouse drag). Horizontal intent only, so vertical scrolling stays smooth.
  var SWIPE_DEADZONE = 14;
  var SWIPE_COMMIT_MIN = 80;
  var swipe = null;
  var suppressClickUntil = 0;

  function swipeIgnore(target) {
    return !!(target && target.closest && target.closest("button, a, input, select, textarea, label, summary, [contenteditable]"));
  }

  function swipeThreshold(wrap) {
    return Math.max(SWIPE_COMMIT_MIN, Math.min(160, wrap.offsetWidth * 0.28));
  }

  function resetSwipeVisual(wrap) {
    var cardEl = wrap.querySelector(".card");
    if (cardEl) { cardEl.style.transition = "transform .18s ease"; cardEl.style.transform = ""; }
    wrap.classList.remove("swiping", "swipe-right", "swipe-left", "swipe-armed");
    setTimeout(function () { if (cardEl) cardEl.style.transition = ""; }, 200);
  }

  function bindSwipe() {
    var list = document.getElementById("bill-list");
    list.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      var wrap = e.target.closest(".swipe-wrap");
      if (!wrap || swipeIgnore(e.target)) return;
      swipe = { id: e.pointerId, wrap: wrap, x: e.clientX, y: e.clientY, dx: 0, axis: null, type: e.pointerType };
    });
    list.addEventListener("pointermove", function (e) {
      if (!swipe || e.pointerId !== swipe.id) return;
      var dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
      if (!swipe.axis) {
        if (Math.abs(dx) < SWIPE_DEADZONE && Math.abs(dy) < SWIPE_DEADZONE) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.2) {
          swipe.axis = "x";
          swipe.wrap.classList.add("swiping");
          try { list.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        } else {
          swipe.axis = "y";
          swipe = null;
          return;
        }
      }
      if (swipe.axis !== "x") return;
      if (e.cancelable) e.preventDefault();
      swipe.dx = dx;
      var cardEl = swipe.wrap.querySelector(".card");
      if (cardEl) { cardEl.style.transition = "none"; cardEl.style.transform = "translateX(" + dx + "px)"; }
      swipe.wrap.classList.toggle("swipe-right", dx > 0);
      swipe.wrap.classList.toggle("swipe-left", dx < 0);
      swipe.wrap.classList.toggle("swipe-armed", Math.abs(dx) >= swipeThreshold(swipe.wrap));
    });
    function endSwipe(e, cancelled) {
      if (!swipe || e.pointerId !== swipe.id) return;
      var s = swipe;
      swipe = null;
      try { list.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (s.axis !== "x") return;
      suppressClickUntil = Date.now() + 350;
      resetSwipeVisual(s.wrap);
      if (cancelled) return;
      if (Math.abs(s.dx) < swipeThreshold(s.wrap)) return;
      var bill = findBillById(s.wrap.getAttribute("data-bill-id"));
      if (!bill) return;
      moveTriage(bill, s.dx > 0 ? "priority" : "watch", true);
    }
    list.addEventListener("pointerup", function (e) { endSwipe(e, false); });
    list.addEventListener("pointercancel", function (e) { endSwipe(e, true); });
    list.addEventListener("click", function (e) {
      if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    list.addEventListener("dragstart", function (e) { if (swipe && swipe.axis === "x") e.preventDefault(); });
  }


  // ----- Notes & Thoughts on each bill card -----
  // Saved per browser as { billId: "note text" }.
  var NOTES_KEY = "tracker.notes.v1";
  var NOTES_DEBOUNCE_MS = 300;
  var notesStore = {};
  try { notesStore = JSON.parse(localStorage.getItem(NOTES_KEY) || "{}") || {}; } catch (e) { notesStore = {}; }
  if (typeof notesStore !== "object" || Array.isArray(notesStore)) notesStore = {};
  var noteTimers = {};
  var notePending = {};
  var noteSavedTimers = {};

  function getNotes(billOrId) {
    var id = typeof billOrId === "string" ? billOrId : (billOrId && billOrId.id);
    var v = id ? notesStore[id] : "";
    return typeof v === "string" ? v : "";
  }

  function saveNote(id, text) {
    if (!id) return;
    if (text && text.trim()) notesStore[id] = text;
    else delete notesStore[id];
    try { localStorage.setItem(NOTES_KEY, JSON.stringify(notesStore)); } catch (e) { /* storage unavailable */ }
  }

  // Write any notes still waiting on the debounce timer (used before the list re-renders).
  function flushNotes() {
    Object.keys(notePending).forEach(function (id) {
      clearTimeout(noteTimers[id]);
      saveNote(id, notePending[id]);
      delete notePending[id];
    });
  }

  function showNoteSaved(id) {
    var el = document.querySelector('[data-notes-saved="' + String(id).replace(/"/g, "") + '"]');
    if (!el) return;
    el.textContent = "Saved";
    el.classList.add("show");
    clearTimeout(noteSavedTimers[id]);
    noteSavedTimers[id] = setTimeout(function () { el.classList.remove("show"); }, 1800);
  }

  function notesHtml(bill) {
    var id = esc(bill.id);
    var name = esc(billShortName(bill));
    return '<div class="notes-block">' +
      '<div class="notes-head"><label class="notes-label" for="notes-' + id + '">Notes &amp; Thoughts</label>' +
      '<span class="notes-saved" data-notes-saved="' + id + '" aria-live="polite"></span></div>' +
      '<textarea class="notes-input" id="notes-' + id + '" data-notes-id="' + id + '" rows="3" maxlength="5000" ' +
      'placeholder="Jot down thoughts on this bill. Saved in this browser." aria-label="Notes and thoughts on ' + name + '">' +
      esc(getNotes(bill)) + "</textarea></div>";
  }

  function bindNotes() {
    var list = document.getElementById("bill-list");
    list.addEventListener("input", function (e) {
      var ta = e.target.closest && e.target.closest("textarea[data-notes-id]");
      if (!ta) return;
      var id = ta.getAttribute("data-notes-id");
      var text = ta.value;
      notePending[id] = text;
      clearTimeout(noteTimers[id]);
      noteTimers[id] = setTimeout(function () { delete notePending[id]; saveNote(id, text); showNoteSaved(id); }, NOTES_DEBOUNCE_MS);
    });
    list.addEventListener("focusout", function (e) {
      var ta = e.target.closest && e.target.closest("textarea[data-notes-id]");
      if (!ta) return;
      var id = ta.getAttribute("data-notes-id");
      clearTimeout(noteTimers[id]);
      delete notePending[id];
      saveNote(id, ta.value);
      showNoteSaved(id);
    });
  }

  // Shared sync: every bill move into or out of Priority Monitoring / Watch for Movement is sent to the
  // sync webhook. A move into Priority sends "priority", a move into Watch sends "watch", and a move out
  // of Priority or Watch back to Needs Triage sends "remove". This covers swipes, buttons, and Undo.
  function billSyncPayload(bill, action) {
    return {
      kind: "bill",
      action: action,
      dateAdded: todayCT(),
      billId: bill.id || "",
      jurisdiction: bill.jurisdiction || "",
      number: bill.number || "",
      title: bill.title || "",
      issue: bill.issue || "",
      stage: billStageText(bill),
      url: bill.official_url || "",
      notes: getNotes(bill) || ""
    };
  }

  function syncBillChange(bill, prev, next) {
    if (!bill || prev === next) return;
    var action = "";
    if (next === "priority") action = "priority";
    else if (next === "watch") action = "watch";
    else if (next === "inbox" && (prev === "priority" || prev === "watch")) action = "remove";
    if (!action) return;
    try { sendSyncWebhook(billSyncPayload(bill, action)); } catch (e) { /* sync errors must not break triage */ }
  }

  var data = null;
  var FYL = "https://www.congress.gov/members/find-your-member";

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function stanceClass(s) { return String(s || "").toLowerCase(); }

  function actionHeading(stance) {
    if (stance === "Support") return "How you can take action to help pass this proposal";
    if (stance === "Oppose") return "How you can take action to help stop this proposal";
    return "How you can take action on this proposal";
  }

  function realEmails(members) {
    return (members || []).map(function (m) { return m.email || ""; })
      .filter(function (e) { return e && e.indexOf("[") === -1 && e.indexOf("@") !== -1; });
  }

  function peopleList(members) {
    if (!members || !members.length) return '<p class="meta-line">Members not posted yet.</p>';
    return '<ul class="people">' + members.map(function (m) {
      var email = m.email || "";
      var isPlaceholder = !email || email.indexOf("[") !== -1;
      var emailHtml;
      if (!isPlaceholder) {
        emailHtml = '<a class="email" href="mailto:' + esc(email) + '">' + esc(email) + "</a>";
      } else if (m.contact_url) {
        emailHtml = '<a class="email" href="' + esc(m.contact_url) + '" target="_blank" rel="noopener">Official contact page</a>' +
          (email ? '<span class="email"> ' + esc(email) + "</span>" : "");
      } else {
        emailHtml = '<span class="email">' + esc(email || "No public email listed on the official page") + "</span>";
      }
      return "<li><strong>" + esc(m.name) + "</strong>" +
        (m.role ? '<span class="role">' + esc(m.role) + (m.party_district ? " &middot; " + esc(m.party_district) : "") + "</span>" : "") +
        emailHtml + "</li>";
    }).join("") + "</ul>";
  }

  function emailButtons(members, subject) {
    var emails = realEmails(members);
    var hasPlaceholders = (members || []).some(function (m) { return (m.email || "").indexOf("[") !== -1; });
    if (!emails.length) {
      return '<div class="btn-row"><button class="btn secondary" type="button" disabled>Copy all emails</button>' +
        '<span class="meta-line">' + (hasPlaceholders ? "No verified public email is listed yet. Use the official contact page where one is linked." : "No public email listed on the official page. Use the official contact page where one is linked.") + "</span></div>";
    }
    var joined = emails.join(", ");
    return '<div class="btn-row">' +
      '<button class="btn" type="button" data-copy="' + esc(joined) + '">Copy all emails</button>' +
      '<a class="btn secondary" href="mailto:?bcc=' + encodeURIComponent(emails.join(",")) + "&subject=" + encodeURIComponent(subject) + '">Email them (BCC)</a>' +
      "</div>";
  }

  function talking(points) {
    if (!points || !points.length) return "";
    return '<div class="talk"><h5>Here\'s what you could say (but use your own words)</h5><ul>' +
      points.map(function (p) { return "<li>" + esc(p) + "</li>"; }).join("") + "</ul></div>";
  }

  function hearingInfo(h, label) {
    if (!h) return "";
    var out = '<div class="info"><span class="k">' + esc(label) + ':</span> ' + esc(h.date_time || h.date_time_ct || "Not scheduled yet");
    if (h.location) out += " &middot; " + esc(h.location);
    if (h.meeting_url) out += ' &middot; <a href="' + esc(h.meeting_url) + '" target="_blank" rel="noopener">Meeting details</a>';
    if (h.note) out += '<div class="meta-line">' + esc(h.note) + "</div>";
    return out + "</div>";
  }

  function stageDetails(bill, key, label, isCurrent) {
    var s = bill.actions && bill.actions[key];
    if (!s) return "";
    var past = s.active === false;
    var body = "";
    var fylB = bill.find_legislator_url || FYL;
    var fylLabel = bill.find_legislator_label || "Find Your Legislator";
    function fylBlock(verb) {
      return '<p>' + verb + ' Use the official <a href="' + esc(fylB) + '" target="_blank" rel="noopener">' + esc(fylLabel) + '</a> tool for ' + esc(bill.jurisdiction || "your area") + '.</p>' +
        '<div class="btn-row"><a class="btn secondary" href="' + esc(fylB) + '" target="_blank" rel="noopener">' + esc(fylLabel) + '</a></div>';
    }
    if (key === "introduced") {
      if (s.status) body += '<div class="info"><span class="k">Status:</span> ' + esc(s.status) + "</div>";
      if (s.committee) body += '<p class="meta-line"><strong>Referred to:</strong> ' + esc(s.committee) + "</p>";
      body += "<h5>Sponsor</h5>";
      body += peopleList(s.sponsors);
      body += emailButtons(s.sponsors, bill.number + ": " + (bill.title || ""));
      body += fylBlock("You can also contact your own members of Congress.");
    } else if (key === "prefiled") {
      if (s.status) body += '<div class="info"><span class="k">Status:</span> ' + esc(s.status) + "</div>";
      body += "<h5>Sponsor</h5>";
      body += peopleList(s.sponsors);
      body += emailButtons(s.sponsors, bill.number + ": " + (bill.title || ""));
      body += fylBlock("You can also contact your own legislators.");
    } else if (key === "subcommittee" || key === "committee") {
      if (s.status && !s.pending) body += '<div class="info"><span class="k">Status:</span> ' + esc(s.status) + "</div>";
      if (s.pending) {
        body += '<div class="info">' + esc(s.pending) + "</div>";
        body += talking(s.talking_points);
        return stageWrap(label, isCurrent, past, body);
      }
      if (s.committee) body += '<p class="meta-line"><strong>Committee:</strong> ' + esc(s.committee) + "</p>";
      if (s.members && s.members.length) {
        body += "<h5>" + (key === "subcommittee" ? "Subcommittee members" : "Committee members and leadership") + "</h5>";
        body += peopleList(s.members);
      } else if (s.members_note) {
        body += '<p class="meta-line">' + esc(s.members_note) + "</p>";
      }
      if (s.sponsors && s.sponsors.length) {
        body += "<h5>Sponsor</h5>";
        body += peopleList(s.sponsors);
        body += emailButtons(s.sponsors, bill.number + ": " + (bill.title || ""));
      } else {
        body += emailButtons(s.members, bill.number + ": " + (bill.title || ""));
      }
      body += hearingInfo(s.hearing, key === "subcommittee" ? "Upcoming subcommittee hearing" : "Upcoming committee hearing or vote");
      body += fylBlock("You can also contact your own legislators.");
      if (key === "subcommittee" && s.public_comment) {
        var pc = s.public_comment;
        body += '<div class="info"><span class="k">Public comment:</span> ' + (pc.open ? "Open" : "Not open");
        if (pc.open && pc.url) body += ' &middot; <a href="' + esc(pc.url) + '" target="_blank" rel="noopener">Submit a public comment</a>';
        if (pc.note) body += '<div class="meta-line">' + esc(pc.note) + "</div>";
        body += "</div>";
      }
    } else if (key === "floor") {
      if (s.pending) {
        body += '<div class="info">' + esc(s.pending) + "</div>";
        body += talking(s.talking_points);
        return stageWrap(label, isCurrent, past, body);
      }
      body += '<div class="info"><span class="k">' + esc(s.chamber || bill.chamber || "") + ' floor status:</span> ' + esc(s.status || "Not on the floor yet") + "</div>";
      if (s.sponsors && s.sponsors.length) {
        body += "<h5>Sponsor</h5>";
        body += peopleList(s.sponsors);
        body += emailButtons(s.sponsors, bill.number + ": " + (bill.title || ""));
      }
      body += fylBlock("Contact your own legislators.");
    }
    body += talking(s.talking_points);
    return stageWrap(label, isCurrent, past, body);
  }

  function stageWrap(label, isCurrent, past, body) {
    return '<details class="stage' + (isCurrent ? " current" : "") + '"' + (isCurrent ? " open" : "") + ">" +
      "<summary>" + esc(label) + (isCurrent ? ' <span class="badge stage">Current stage</span>' : "") +
      (past ? ' <span class="past">(stage complete)</span>' : "") + "</summary>" +
      '<div class="stage-body">' + body + "</div></details>";
  }


  // ----- Dates, most recent update, and sorting -----
  var MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
  var MONTH_NAMES = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  function isoDate(bill, isoKey, textKey) {
    var iso = bill[isoKey];
    if (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    var m = /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})$/.exec(String(bill[textKey] || "").trim());
    if (m && MONTHS[m[1].toLowerCase()]) {
      var mo = MONTHS[m[1].toLowerCase()];
      return m[3] + "-" + (mo < 10 ? "0" : "") + mo + "-" + (Number(m[2]) < 10 ? "0" : "") + Number(m[2]);
    }
    return "";
  }

  function readableDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? MONTH_NAMES[Number(m[2])] + " " + Number(m[3]) + ", " + m[1] : "";
  }

  function recentUpdateHtml(bill) {
    var iso = isoDate(bill, "last_action_date_iso", "last_action_date");
    var filed = isoDate(bill, "filed_date", "");
    var html = '<p class="recent-update"><strong>Most recent update:</strong> ';
    if (iso) html += '<time datetime="' + esc(iso) + '">' + esc(readableDate(iso)) + "</time> (" + esc(iso) + ")";
    else html += "Date not posted";
    if (bill.last_action) html += " &middot; " + esc(bill.last_action);
    if (filed) html += '<span class="filed-date"> &middot; Filed: <time datetime="' + esc(filed) + '">' + esc(readableDate(filed)) + "</time></span>";
    return html + "</p>";
  }

  var STAGE_ORDER = { "Floor": 0, "Committee": 1, "Subcommittee": 2, "Introduced": 3, "Pre-filed": 4 };

  function billLabel(b) { return String(b.number || b.id || ""); }

  function sortBills(bills) {
    var mode = state.sort || "updated-desc";
    var list = bills.slice();
    list.sort(function (a, b) {
      var r = 0;
      if (mode === "flagged-first") {
        var ga = isFlagged(a) ? 0 : 1, gb = isFlagged(b) ? 0 : 1;
        if (ga !== gb) return ga - gb;
      }
      if (mode === "filed-desc" || mode === "filed-asc") {
        var fa = isoDate(a, "filed_date", ""), fb = isoDate(b, "filed_date", "");
        if (!fa && fb) return 1;
        if (fa && !fb) return -1;
        r = fa === fb ? 0 : (fa < fb ? -1 : 1);
        if (mode === "filed-desc") r = -r;
      } else if (mode === "status") {
        var sa = STAGE_ORDER.hasOwnProperty(a.stage) ? STAGE_ORDER[a.stage] : 9;
        var sb = STAGE_ORDER.hasOwnProperty(b.stage) ? STAGE_ORDER[b.stage] : 9;
        r = sa - sb;
        if (!r) {
          var ua = isoDate(a, "last_action_date_iso", "last_action_date"), ub = isoDate(b, "last_action_date_iso", "last_action_date");
          r = ua === ub ? 0 : (ua < ub ? 1 : -1);
        }
      } else {
        var na = isoDate(a, "last_action_date_iso", "last_action_date"), nb = isoDate(b, "last_action_date_iso", "last_action_date");
        if (!na && nb) return 1;
        if (na && !nb) return -1;
        r = na === nb ? 0 : (na < nb ? 1 : -1);
      }
      if (!r) {
        var ja = String(a.jurisdiction || ""), jb = String(b.jurisdiction || "");
        r = ja.localeCompare(jb);
      }
      return r || billLabel(a).localeCompare(billLabel(b), undefined, { numeric: true });
    });
    return list;
  }

  function card(bill) {
    var st = bill.stance || "Watch";
    var html = '<div class="swipe-wrap" data-bill-id="' + esc(bill.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-priority">&rarr; Priority Monitoring</span><span class="swipe-hint swipe-hint-watch">Watch for Movement &larr;</span></div>' +
      '<article class="card' + (isFlagged(bill) ? " is-flagged" : "") + ' triage-is-' + getTriage(bill) + '" id="' + esc(bill.id) + '">';
    html += '<div class="card-top">';
    if (bill.jurisdiction) html += '<span class="badge jurisdiction">' + esc(bill.jurisdiction) + "</span>";
    html += '<h2 class="bill-number">' + esc(bill.number) + "</h2>";
    html += '<span class="badge ' + stanceClass(st) + '">' + esc(st) + "</span>";
    if (bill.stage) html += '<span class="badge stage">' + esc(bill.stage) + "</span>";
    if (bill.chamber) html += '<span class="badge chamber">' + esc(bill.chamber) + "</span>";
    if (bill.issue) html += '<span class="badge issue">' + issueDotHtml(bill.issue) + esc(bill.issue) + "</span>";
    html += flagButtonHtml(bill);
    html += "</div>";
    html += '<h3 class="title">' + esc(bill.title) + "</h3>";
    html += '<p class="summary">' + esc(bill.summary) + "</p>";
    html += recentUpdateHtml(bill);
    html += '<p class="meta-line"><strong>Status:</strong> ' + esc(bill.status || "") + "</p>";
    if (bill.last_action) html += '<p class="meta-line"><strong>Last action:</strong> ' + esc(bill.last_action) + (bill.last_action_date ? " (" + esc(bill.last_action_date) + ")" : "") + "</p>";
    if (bill.official_url) {
      html += '<p class="meta-line"><a href="' + esc(bill.official_url) + '" target="_blank" rel="noopener">' + esc(bill.official_url_label || 'Official bill page') + '</a>' +
        (bill.official_url_note ? " <span>(" + esc(bill.official_url_note) + ")</span>" : "") + "</p>";
    }
    if (bill.stance_note) html += '<p class="meta-line">' + esc(bill.stance_note) + "</p>";
    html += '<details class="action-details"><summary class="action-summary"><span class="action-summary-text">' + esc(actionHeading(st)) + '</span><span class="action-chevron" aria-hidden="true"></span></summary><div class="action-block">';
    if (bill.actions && bill.actions.prefiled) html += stageDetails(bill, "prefiled", "Pre-filed", bill.stage === "Pre-filed");
    if (bill.actions && bill.actions.introduced) html += stageDetails(bill, "introduced", "Introduced", bill.stage === "Introduced");
    html += stageDetails(bill, "subcommittee", "Subcommittee", bill.stage === "Subcommittee");
    html += stageDetails(bill, "committee", "Committee", bill.stage === "Committee");
    html += stageDetails(bill, "floor", "Floor", bill.stage === "Floor");
    html += "</div></details>";
    html += notesHtml(bill);
    html += triageControlsHtml(bill);
    html += "</article></div>";
    return html;
  }

  // ----- Bills by issue chart (single-line horizontal stacked bar + legend) -----
  var ISSUE_ORDER = ["Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter", "Community Cats", "Cat Declawing", "BSL / Breed Laws", "Dog Bite & Dangerous Dog", "Companion Animals", "State Animal Agencies", "Misc"];
  var ISSUE_COLORS = {
    "Pet-Inclusive Housing": "#2f6fb0",
    "Vet Access to Care": "#1f6b4a",
    "Spay/Neuter": "#c2410c",
    "Community Cats": "#7b4fb3",
    "Cat Declawing": "#b83280",
    "BSL / Breed Laws": "#8a6a12",
    "Dog Bite & Dangerous Dog": "#b42318",
    "Companion Animals": "#0f766e",
    "State Animal Agencies": "#4338ca",
    "Misc": "#5f6b76"
  };
  function issueColor(issue) { return ISSUE_COLORS[issue] || ISSUE_COLORS.Misc; }
  function issueDotHtml(issue) { return '<span class="issue-dot" aria-hidden="true" style="background:' + issueColor(issue) + '"></span>'; }

  function issueCounts() {
    var counts = {};
    ISSUE_ORDER.forEach(function (n) { counts[n] = 0; });
    ((data && data.bills) || []).forEach(function (b) {
      if (!b.issue) return;
      counts[b.issue] = (counts[b.issue] || 0) + 1;
    });
    return counts;
  }

  var chartBuilt = false;
  function buildIssueChartOnce() {
    if (chartBuilt) return;
    var bar = document.getElementById("issue-bar");
    if (!bar) return;
    var counts = issueCounts();
    var total = ((data && data.bills) || []).length;
    var names = ISSUE_ORDER.slice();
    Object.keys(counts).forEach(function (n) { if (names.indexOf(n) === -1) names.push(n); });
    var segs = "", legend = "";
    names.forEach(function (n) {
      var c = counts[n] || 0;
      if (!c || !total) return;
      var pct = Math.round(c / total * 100);
      var label = n + ": " + c + " bill" + (c === 1 ? "" : "s") + " (" + pct + "%)";
      segs += '<button type="button" class="issue-seg" data-issue-pick="' + esc(n) + '" aria-pressed="false" aria-label="' + esc(label) + '. Filter by this issue." style="width:' + (c / total * 100).toFixed(3) + '%;background:' + issueColor(n) + '"></button>';
      legend += '<li><button type="button" class="issue-legend-item" data-issue-pick="' + esc(n) + '" aria-pressed="false" aria-label="' + esc(label) + '. Filter by this issue.">' +
        issueDotHtml(n) + '<span class="issue-legend-name">' + esc(n) + '</span> <span class="issue-legend-count">&middot; ' + c + ' <span class="issue-legend-pct">(' + pct + '%)</span></span></button></li>';
    });
    bar.innerHTML = segs;
    document.getElementById("issue-legend").innerHTML = legend;
    document.getElementById("issue-chart-total").textContent = total + " total bill" + (total === 1 ? "" : "s");
    chartBuilt = true;
  }

  function updateIssueChart() {
    buildIssueChartOnce();
    var chart = document.getElementById("issue-chart");
    if (!chart) return;
    var active = state.issue !== "all";
    chart.classList.toggle("has-selection", active);
    Array.prototype.forEach.call(chart.querySelectorAll("[data-issue-pick]"), function (el) {
      var on = active && el.getAttribute("data-issue-pick") === state.issue;
      el.classList.toggle("is-selected", on);
      el.classList.toggle("is-dimmed", active && !on);
      el.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function decorateIssueChips() {
    Array.prototype.forEach.call(document.querySelectorAll("#issue-chips .chip[data-issue]"), function (chip) {
      var n = chip.getAttribute("data-issue");
      if (n === "all" || chip.querySelector(".issue-dot")) return;
      chip.insertAdjacentHTML("afterbegin", issueDotHtml(n));
    });
  }

  // Tooltip for hover, keyboard focus, and tap
  var tipTimer = null;
  function showIssueTip(el) {
    var tip = document.getElementById("issue-tip");
    var chart = document.getElementById("issue-chart");
    if (!tip || !chart || !el) return;
    clearTimeout(tipTimer);
    var n = el.getAttribute("data-issue-pick");
    var counts = issueCounts();
    var total = ((data && data.bills) || []).length || 1;
    var c = counts[n] || 0;
    tip.innerHTML = issueDotHtml(n) + "<strong>" + esc(n) + "</strong>: " + c + " bill" + (c === 1 ? "" : "s") + " (" + Math.round(c / total * 100) + "%)";
    tip.hidden = false;
    var cr = chart.getBoundingClientRect(), er = el.getBoundingClientRect(), br = document.getElementById("issue-bar").getBoundingClientRect();
    var left = er.left + er.width / 2 - cr.left;
    var half = tip.offsetWidth / 2;
    left = Math.max(half + 2, Math.min(cr.width - half - 2, left));
    tip.style.left = left + "px";
    tip.style.top = (br.top - cr.top - 8) + "px";
  }
  function hideIssueTip() {
    clearTimeout(tipTimer);
    var tip = document.getElementById("issue-tip");
    if (tip) tip.hidden = true;
  }

  function bindIssueChart() {
    var chart = document.getElementById("issue-chart");
    if (!chart) return;
    decorateIssueChips();
    chart.addEventListener("click", function (e) {
      var el = e.target.closest("[data-issue-pick]"); if (!el) return;
      var n = el.getAttribute("data-issue-pick");
      state.issue = state.issue === n ? "all" : n;
      setChip("issue-chips", "data-issue", state.issue);
      render();
      if (el.classList.contains("issue-seg")) showIssueTip(el); else hideIssueTip();
    });
    chart.addEventListener("mouseover", function (e) {
      var el = e.target.closest("[data-issue-pick]"); if (el) showIssueTip(el);
    });
    chart.addEventListener("mouseout", function (e) {
      if (e.target.closest("[data-issue-pick]")) hideIssueTip();
    });
    chart.addEventListener("focusin", function (e) {
      var el = e.target.closest("[data-issue-pick]"); if (el) showIssueTip(el);
    });
    chart.addEventListener("focusout", function () { hideIssueTip(); });
  }

  function matches(bill) {
    if (state.stance !== "all" && bill.stance !== state.stance) return false;
    if (state.stage !== "all" && bill.stage !== state.stage) return false;
    if (state.jurisdiction !== "all" && bill.jurisdiction !== state.jurisdiction) return false;
    if (state.issue !== "all" && bill.issue !== state.issue) return false;
    if (state.flag === "flagged" && !isFlagged(bill)) return false;
    if (state.triage && state.triage !== "all" && getTriage(bill) !== state.triage) return false;
    if (state.q) {
      var hay = [bill.number, bill.title, bill.summary, bill.status, bill.stance, bill.stage, bill.chamber, bill.jurisdiction, bill.issue].join(" ").toLowerCase();
      if (hay.indexOf(state.q) === -1) return false;
    }
    return true;
  }

  function triageCounts() {
    var bills = (data && data.bills) || [];
    var counts = { inbox: 0, priority: 0, watch: 0, all: bills.length };
    bills.forEach(function (b) { counts[getTriage(b)]++; });
    return counts;
  }

  function caughtUpHtml() {
    var c = triageCounts();
    function jump(tab, label, cls) {
      return '<button type="button" class="btn secondary caught-up-jump ' + cls + '" data-triage-jump="' + tab + '">' +
        esc(label) + ' <span class="caught-up-count">(' + c[tab] + ')</span></button>';
    }
    return '<div class="empty caught-up" role="status">' +
      '<p class="caught-up-title">All caught up</p>' +
      '<p class="caught-up-text">You have triaged every bill currently on the tracker.</p>' +
      '<div class="caught-up-actions">' +
      jump("priority", "Priority Monitoring", "caught-up-priority") +
      jump("watch", "Watch for Movement", "caught-up-watch") +
      jump("all", "All Bills", "caught-up-all") +
      '</div></div>';
  }

  function render() {
    flushNotes();
    updateFlagChip();
    updateTriageTabs();
    updateIssueChart();
    var list = document.getElementById("bill-list");
    var bills = sortBills((data.bills || []).filter(matches));
    var inboxTotal = ((data && data.bills) || []).filter(function (b) { return getTriage(b) === "inbox"; }).length;
    list.innerHTML = bills.length ? bills.map(card).join("") :
      (state.triage === "inbox" && inboxTotal === 0 && ((data && data.bills) || []).length ? caughtUpHtml() :
      (state.triage && state.triage !== "all" ? '<div class="empty">No bills in ' + esc(TRIAGE_LABELS[state.triage]) + ' match these filters.' +
        (state.triage === "inbox" ? " Swipe a bill right for Priority Monitoring or left for Watch for Movement, or use the buttons on a bill card." : "") + '</div>' :
      state.flag === "flagged" ? '<div class="empty">No flagged bills match these filters. Use the Flag button on a bill card to flag it.</div>' :
        '<div class="empty">No bills match these filters.</div>'));
    var total = (data.bills || []).length;
    document.getElementById("result-count").textContent =
      "Showing " + bills.length + " of " + total + " bill" + (total === 1 ? "" : "s") +
      (state.triage && state.triage !== "all" ? " in " + TRIAGE_LABELS[state.triage] : "");
  }

  function setChip(groupId, attr, value) {
    var btns = document.querySelectorAll("#" + groupId + " .chip");
    Array.prototype.forEach.call(btns, function (b) {
      var on = b.getAttribute(attr) === value;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  var toastTimer = null;
  function toast(msg) {
    var t = document.getElementById("toast");
    t.classList.remove("has-undo");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2200);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", "");
      ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy") ? resolve() : reject(); } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }

  function buildJurisdictions() {
    var sel = document.getElementById("jurisdiction");
    var names = [];
    (data.bills || []).forEach(function (b) { if (b.jurisdiction && names.indexOf(b.jurisdiction) === -1) names.push(b.jurisdiction); });
    names.sort(function (a, b) { if (a === "Federal") return -1; if (b === "Federal") return 1; return a.localeCompare(b); });
    names.forEach(function (n) {
      var o = document.createElement("option"); o.value = n; o.textContent = n; sel.appendChild(o);
    });
  }

  function bind() {
    document.getElementById("stance-chips").addEventListener("click", function (e) {
      var b = e.target.closest(".chip"); if (!b) return;
      state.stance = b.getAttribute("data-stance"); setChip("stance-chips", "data-stance", state.stance); render();
    });
    document.getElementById("stage-chips").addEventListener("click", function (e) {
      var b = e.target.closest(".chip"); if (!b) return;
      state.stage = b.getAttribute("data-stage"); setChip("stage-chips", "data-stage", state.stage); render();
    });
    document.getElementById("jurisdiction").addEventListener("change", function (e) { state.jurisdiction = e.target.value; render(); });
    document.getElementById("issue-chips").addEventListener("click", function (e) {
      var b = e.target.closest(".chip"); if (!b) return;
      state.issue = b.getAttribute("data-issue"); setChip("issue-chips", "data-issue", state.issue); render();
    });
    document.getElementById("sort").addEventListener("change", function (e) { state.sort = e.target.value; render(); });
    document.getElementById("flag-chips").addEventListener("click", function (e) {
      var b = e.target.closest(".chip"); if (!b) return;
      state.flag = b.getAttribute("data-flag"); setChip("flag-chips", "data-flag", state.flag); render();
    });
    document.getElementById("search").addEventListener("input", function (e) { state.q = e.target.value.trim().toLowerCase(); render(); });
    document.getElementById("triage-tabs").addEventListener("click", function (e) {
      var tb = e.target.closest("[data-triage-tab]"); if (!tb) return;
      state.triage = tb.getAttribute("data-triage-tab"); render();
    });
    bindSwipe();
    bindNotes();
    bindIssueChart();
    document.getElementById("bill-list").addEventListener("click", function (e) {
      var tj = e.target.closest("[data-triage-jump]");
      if (tj) {
        state.triage = tj.getAttribute("data-triage-jump");
        render();
        var tabBtn = document.querySelector('#triage-tabs [data-triage-tab="' + state.triage + '"]');
        if (tabBtn) tabBtn.focus();
        return;
      }
      var tr = e.target.closest("[data-triage-set]");
      if (tr) {
        var tbill = findBillById(tr.getAttribute("data-triage-id"));
        if (tbill) moveTriage(tbill, tr.getAttribute("data-triage-set"), true);
        return;
      }
      var f = e.target.closest("[data-flag-id]");
      if (f) {
        var fid = f.getAttribute("data-flag-id");
        var fb = ((data && data.bills) || []).filter(function (x) { return x.id === fid; })[0];
        if (!fb) return;
        var nowOn = !isFlagged(fb);
        setFlag(fb, nowOn);
        render();
        var again = document.querySelector('[data-flag-id="' + fid + '"]');
        if (again) again.focus();
        toast(nowOn ? "Bill flagged" : "Flag removed");
        return;
      }
      var b = e.target.closest("[data-copy]"); if (!b) return;
      copyText(b.getAttribute("data-copy")).then(function () { toast("Emails copied"); }, function () { toast("Could not copy. Please copy manually."); });
    });
  }


  // ----- News & Updates + tab routing -----
  var news = null;
  var TABS = ["bills", "news"];

  function findBill(ref) {
    if (!ref || !data) return null;
    var needle = String(ref).trim().toLowerCase();
    var bills = data.bills || [];
    return bills.filter(function (b) { return String(b.id).toLowerCase() === needle; })[0] ||
      bills.filter(function (b) { return String(b.number || "").toLowerCase() === needle; })[0] ||
      bills.filter(function (b) { return String(b.prefile_id || "").toLowerCase() === needle; })[0] ||
      null;
  }

  function newsPost(p) {
    var html = '<article class="card post" id="post-' + esc(p.id) + '">';
    html += '<div class="post-meta">';
    if (p.date) html += "<time>" + esc(p.date) + "</time>";
    if (p.category) html += '<span class="badge category">' + esc(p.category) + "</span>";
    html += "</div>";
    html += '<h3 class="post-title">' + esc(p.title) + "</h3>";
    if (p.summary) html += '<p class="lede">' + esc(p.summary) + "</p>";
    (p.body || []).forEach(function (para) { html += "<p>" + esc(para) + "</p>"; });
    var links = "";
    var rel = p.related_bills || (p.related_bill ? [p.related_bill] : []);
    rel.forEach(function (ref) {
      var bill = findBill(ref);
      var label = bill ? (bill.jurisdiction && bill.jurisdiction !== "Federal" ? bill.jurisdiction + " " : "") + bill.number : ref;
      var href = bill ? "#bills/" + encodeURIComponent(bill.id) : "#bills";
      links += '<a class="btn secondary" href="' + esc(href) + '">View ' + esc(label) + " on the Bill Tracker</a>";
    });
    if (p.source && p.source.url) {
      links += '<a class="btn secondary" href="' + esc(p.source.url) + '" target="_blank" rel="noopener">Source: ' + esc(p.source.label || "Source") + "</a>";
    }
    if (links) html += '<div class="post-links">' + links + "</div>";
    html += "</article>";
    return html;
  }

  function renderNews() {
    var list = document.getElementById("news-list");
    if (!news) {
      list.innerHTML = '<div class="empty">Tracker changelog posts could not be loaded right now.</div>';
      return;
    }
    var posts = news.posts || [];
    list.innerHTML = posts.length ? posts.map(newsPost).join("") : '<div class="empty">No news posts yet. Check back soon.</div>';
    var cc = document.getElementById("changelog-count");
    if (cc) cc.textContent = "(" + posts.length + ")";
    var cl = document.getElementById("tracker-changelog");
    if (cl && !posts.length) cl.hidden = true;
    var nu = news.updated || news.updated_ct; if (nu) document.getElementById("news-updated").textContent = "News last updated: " + nu + ".";
  }

  function setCount(id, n, word) {
    var el = document.getElementById(id);
    el.textContent = String(n);
    el.hidden = false;
    el.setAttribute("aria-label", n + " " + word + (n === 1 ? "" : "s"));
  }

  function parseHash() {
    var h = (location.hash || "").replace(/^#/, "");
    try { h = decodeURIComponent(h); } catch (e) {}
    h = h.trim();
    if (h === "news" || h.indexOf("news/") === 0 || h.indexOf("post-") === 0) {
      return { tab: "news", bill: null, post: h.indexOf("post-") === 0 ? h.slice(5) : (h.indexOf("news/") === 0 ? h.slice(5) : null) };
    }
    if (h.indexOf("bills/") === 0) return { tab: "bills", bill: h.slice(6), post: null };
    if (h.indexOf("bill=") === 0) return { tab: "bills", bill: h.slice(5), post: null };
    if (h && data && document.getElementById(h) && findBill(h)) return { tab: "bills", bill: h, post: null };
    return { tab: "bills", bill: null, post: null };
  }

  function setTab(tab) {
    var onNews = tab === "news";
    TABS.forEach(function (t) {
      var el = document.getElementById("tab-" + t);
      var on = t === tab;
      el.classList.toggle("active", on);
      el.setAttribute("aria-selected", on ? "true" : "false");
      el.tabIndex = on ? 0 : -1;
    });
    document.getElementById("panel-bills").hidden = onNews;
    document.getElementById("panel-news").hidden = !onNews;
    document.title = onNews ? "News & Buzz | National Companion Animal Bill Action Tracker" : "National Companion Animal Bill Action Tracker";
  }

  function resetFilters() {
    state = { stance: "all", stage: "all", jurisdiction: "all", issue: "all", flag: "all", triage: "inbox", q: "", sort: state.sort };
    setChip("flag-chips", "data-flag", "all");
    setChip("stance-chips", "data-stance", "all");
    setChip("stage-chips", "data-stage", "all");
    document.getElementById("jurisdiction").value = "all";
    setChip("issue-chips", "data-issue", "all");
    document.getElementById("search").value = "";
  }

  function jumpToBill(ref) {
    var bill = findBill(ref);
    if (!bill) return;
    resetFilters();
    render();
    if (!document.getElementById(bill.id) && state.triage !== "all") { state.triage = "all"; render(); }
    var el = document.getElementById(bill.id);
    if (!el) return;
    el.classList.remove("highlight");
    void el.offsetWidth;
    el.classList.add("highlight");
    el.setAttribute("tabindex", "-1");
    el.scrollIntoView({ block: "start" });
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
  }

  function applyRoute() {
    var route = parseHash();
    setTab(route.tab);
    if (route.tab === "bills" && route.bill) {
      setTimeout(function () { jumpToBill(route.bill); }, 0);
    } else if (route.tab === "news" && route.post) {
      var el = document.getElementById("post-" + route.post);
      var cl = document.getElementById("tracker-changelog");
      if (el && cl) cl.open = true;
      if (el) el.scrollIntoView({ block: "start" });
    } else if (location.hash) {
      window.scrollTo(0, 0);
    }
  }

  function bindTabs() {
    window.addEventListener("hashchange", applyRoute);
    document.querySelector(".tablist").addEventListener("keydown", function (e) {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      var current = document.activeElement && document.activeElement.getAttribute("role") === "tab" ? document.activeElement : null;
      if (!current) return;
      e.preventDefault();
      var other = current.id === "tab-bills" ? document.getElementById("tab-news") : document.getElementById("tab-bills");
      other.focus();
      if (location.hash !== other.getAttribute("href")) location.hash = other.getAttribute("href");
      else applyRoute();
    });
  }

  // ----- Shared sync webhook (bills + news) -----
  // The URL lives only inside the encrypted payload (syncWebhookUrl). When it is empty, sends are a no-op.
  var syncWebhookUrl = "";
  function setSyncWebhookUrl(payload) {
    var u = "";
    if (payload && typeof payload.syncWebhookUrl === "string") u = payload.syncWebhookUrl;
    else if (payload && payload.config && typeof payload.config.syncWebhookUrl === "string") u = payload.config.syncWebhookUrl;
    u = String(u || "").trim();
    syncWebhookUrl = /^https:\/\//i.test(u) ? u : "";
  }
  function sendSyncWebhook(payload) {
    if (!syncWebhookUrl || !payload) return Promise.resolve(false);
    try {
      return fetch(syncWebhookUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      }).then(function () { return true; }, function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }
  function todayCT() {
    try {
      var parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
      var m = {};
      parts.forEach(function (p) { m[p.type] = p.value; });
      return m.year + "-" + m.month + "-" + m.day;
    } catch (e) {
      var d = new Date();
      return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
    }
  }
  function billStageText(bill) { return bill.stage || bill.status || ""; }

  // ----- News & Buzz: swipe to Save to Share / Skip -----
  // Saved per browser under national.newsTriage.v1 as { itemId: { "s": "saved" | "skipped", "d": "YYYY-MM-DD" } }.
  // Items with no saved choice are in Needs Review. "d" is the CT date the item was saved to share.
  var NEWS_TRIAGE_KEY = "national.newsTriage.v1";
  var NEWS_STATES = ["review", "saved", "skipped"];
  var NEWS_LABELS = { review: "Needs Review", saved: "Saved to Share", skipped: "Skipped" };
  var newsState = { tab: "review", issue: "all", q: "" };
  var newsTriage = {};
  try { newsTriage = JSON.parse(localStorage.getItem(NEWS_TRIAGE_KEY) || "{}") || {}; } catch (e) { newsTriage = {}; }
  if (typeof newsTriage !== "object" || Array.isArray(newsTriage)) newsTriage = {};

  function newsItems() { return (news && Array.isArray(news.items)) ? news.items : []; }
  function newsEntry(item) {
    var v = item && newsTriage[item.id];
    if (typeof v === "string") v = { s: v };
    return v && typeof v === "object" ? v : null;
  }
  function getNewsState(item) {
    var v = newsEntry(item);
    if (v && (v.s === "saved" || v.s === "skipped")) return v.s;
    if (item && (item.triage === "saved" || item.triage === "skipped")) return item.triage;
    return "review";
  }
  function getNewsSavedDate(item) {
    var v = newsEntry(item);
    return v && v.s === "saved" && typeof v.d === "string" ? v.d : "";
  }
  function saveNewsTriage() {
    try { localStorage.setItem(NEWS_TRIAGE_KEY, JSON.stringify(newsTriage)); } catch (e) { /* storage unavailable */ }
  }
  function snapshotNews(item) {
    var v = newsTriage[item.id];
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
  }
  function restoreNews(item, snap) {
    if (snap === null) delete newsTriage[item.id];
    else newsTriage[item.id] = snap;
    saveNewsTriage();
  }
  function setNewsState(item, value) {
    if (NEWS_STATES.indexOf(value) === -1) return;
    if (value === "review") { delete newsTriage[item.id]; saveNewsTriage(); return; }
    var entry = { s: value };
    if (value === "saved") {
      var prevDate = getNewsSavedDate(item);
      entry.d = prevDate || todayCT();
    }
    newsTriage[item.id] = entry;
    saveNewsTriage();
  }
  function findNewsById(id) {
    return newsItems().filter(function (x) { return x.id === id; })[0] || null;
  }
  function newsCounts() {
    var items = newsItems();
    var c = { review: 0, saved: 0, skipped: 0, all: items.length };
    items.forEach(function (it) { c[getNewsState(it)]++; });
    return c;
  }
  function updateNewsCounts() {
    var c = newsCounts();
    NEWS_STATES.concat(["all"]).forEach(function (k) {
      var el = document.querySelector('[data-news-count="' + k + '"]');
      if (el) el.textContent = "(" + c[k] + ")";
    });
    Array.prototype.forEach.call(document.querySelectorAll("#news-tabs [data-news-tab]"), function (b) {
      var on = b.getAttribute("data-news-tab") === newsState.tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    var count = document.getElementById("news-count");
    if (count) {
      count.textContent = String(c.review);
      count.hidden = false;
      count.setAttribute("aria-label", c.review + (c.review === 1 ? " item" : " items") + " waiting for review");
    }
  }
  function formatIsoDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return iso || "";
    return MONTH_NAMES[Number(m[2])] + " " + Number(m[3]) + ", " + m[1];
  }
  function newsMatches(it) {
    if (newsState.tab !== "all" && getNewsState(it) !== newsState.tab) return false;
    if (newsState.issue !== "all" && it.issue !== newsState.issue) return false;
    if (newsState.q) {
      var hay = [it.title, it.source, it.summary, it.issue, it.type].join(" ").toLowerCase();
      if (hay.indexOf(newsState.q) === -1) return false;
    }
    return true;
  }
  function newsControlsHtml(it) {
    var cur = getNewsState(it);
    var id = esc(it.id);
    var name = esc(it.title);
    function btn(value, text, title) {
      var on = cur === value;
      return '<button type="button" class="triage-btn news-btn news-btn-' + value + (on ? " active" : "") + '" data-news-id="' + id +
        '" data-news-set="' + value + '" aria-pressed="' + (on ? "true" : "false") + '" title="' + esc(title) + '" aria-label="' +
        esc(title) + ": " + name + '">' + text + "</button>";
    }
    var saved = getNewsSavedDate(it);
    return '<div class="triage-controls news-controls" role="group" aria-label="Review options for ' + name + '">' +
      '<span class="triage-current news-current-' + cur + '">' + esc(NEWS_LABELS[cur]) + (saved ? ' <span class="news-saved-date">&middot; Saved ' + esc(saved) + "</span>" : "") + "</span>" +
      '<span class="triage-btns">' +
      btn("saved", "Save to Share", "Save to Share") +
      btn("skipped", "Skip", "Skip this item") +
      (cur !== "review" ? btn("review", "Reset to Review", "Reset to Needs Review") : "") +
      "</span></div>";
  }
  function newsCard(it) {
    var cur = getNewsState(it);
    var type = it.type === "Social Buzz" ? "Social Buzz" : "News";
    var html = '<div class="swipe-wrap news-swipe" data-news-id="' + esc(it.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-saved">&rarr; Save to Share</span><span class="swipe-hint swipe-hint-skipped">Skip &larr;</span></div>' +
      '<article class="card news-card news-is-' + cur + '" id="news-' + esc(it.id) + '">';
    html += '<div class="card-top news-card-top">';
    html += '<span class="badge news-type news-type-' + (type === "Social Buzz" ? "social" : "news") + '">' + esc(type) + "</span>";
    if (it.issue) html += '<span class="badge issue">' + issueDotHtml(it.issue) + esc(it.issue) + "</span>";
    html += "</div>";
    html += '<h3 class="title news-title">' + (it.url ? '<a href="' + esc(it.url) + '" target="_blank" rel="noopener">' + esc(it.title) + "</a>" : esc(it.title)) + "</h3>";
    html += '<p class="meta-line news-meta">' + (it.source ? "<strong>" + esc(it.source) + "</strong>" : "") +
      (it.publishedDate ? (it.source ? " &middot; " : "") + '<time datetime="' + esc(it.publishedDate) + '">' + esc(formatIsoDate(it.publishedDate)) + "</time>" : "") + "</p>";
    if (it.summary) html += '<p class="summary">' + esc(it.summary) + "</p>";
    if (it.url) html += '<p class="meta-line"><a href="' + esc(it.url) + '" target="_blank" rel="noopener">Read the full ' + (type === "Social Buzz" ? "post" : "article") + "</a></p>";
    html += newsControlsHtml(it);
    html += "</article></div>";
    return html;
  }
  function newsCaughtUpHtml() {
    var c = newsCounts();
    function jump(tab, label, cls) {
      return '<button type="button" class="btn secondary caught-up-jump ' + cls + '" data-news-jump="' + tab + '">' +
        esc(label) + ' <span class="caught-up-count">(' + c[tab] + ")</span></button>";
    }
    return '<div class="empty caught-up" role="status">' +
      '<p class="caught-up-title">All caught up</p>' +
      '<p class="caught-up-text">You have reviewed every news item for now. New items will appear here as they are added.</p>' +
      '<div class="caught-up-actions">' +
      jump("saved", "Saved to Share", "caught-up-saved") +
      jump("skipped", "Skipped", "caught-up-skipped") +
      jump("all", "All", "caught-up-all") +
      "</div></div>";
  }
  function renderNewsBuzz() {
    var list = document.getElementById("news-buzz-list");
    if (!list) return;
    updateNewsCounts();
    var items = newsItems().filter(newsMatches).sort(function (a, b) {
      if (newsState.tab === "saved") {
        var r = String(getNewsSavedDate(b)).localeCompare(String(getNewsSavedDate(a)));
        if (r) return r;
      }
      return String(b.publishedDate || "").localeCompare(String(a.publishedDate || ""));
    });
    var counts = newsCounts();
    var html;
    if (items.length) html = items.map(newsCard).join("");
    else if (newsState.tab === "review" && counts.review === 0 && counts.all > 0 && newsState.issue === "all" && !newsState.q) html = newsCaughtUpHtml();
    else if (!counts.all) html = '<div class="empty">No news items yet. Check back soon.</div>';
    else html = '<div class="empty">No items in ' + esc(newsState.tab === "all" ? "All" : NEWS_LABELS[newsState.tab]) + " match these filters.</div>";
    list.innerHTML = html;
    var rc = document.getElementById("news-result-count");
    if (rc) rc.textContent = "Showing " + items.length + " of " + counts.all + " item" + (counts.all === 1 ? "" : "s") +
      (newsState.tab !== "all" ? " in " + NEWS_LABELS[newsState.tab] : "");
    var copyBtn = document.getElementById("copy-saved-news");
    if (copyBtn) copyBtn.hidden = newsState.tab !== "saved";
    var st = document.getElementById("copy-saved-status");
    if (st && newsState.tab !== "saved") st.textContent = "";
    decorateNewsIssueChips();
  }
  function decorateNewsIssueChips() {
    Array.prototype.forEach.call(document.querySelectorAll("#news-issue-chips .chip[data-news-issue]"), function (chip) {
      var n = chip.getAttribute("data-news-issue");
      if (n === "all" || chip.querySelector(".issue-dot")) return;
      chip.insertAdjacentHTML("afterbegin", issueDotHtml(n));
    });
  }
  function findNewsWrap(id) {
    var wraps = document.querySelectorAll("#news-buzz-list .swipe-wrap");
    for (var i = 0; i < wraps.length; i++) if (wraps[i].getAttribute("data-news-id") === id) return wraps[i];
    return null;
  }
  var newsExitSeq = 0;
  function animateNewsExit(id, dir, done) {
    var seq = ++newsExitSeq;
    var wrap = findNewsWrap(id);
    if (!wrap || prefersReducedMotion()) { done(); return; }
    var cardEl = wrap.querySelector(".card");
    var h = wrap.offsetHeight;
    wrap.classList.add("triage-leaving", "triage-leaving-" + dir);
    wrap.style.height = h + "px";
    if (cardEl) {
      cardEl.style.transition = "";
      cardEl.style.transform = "";
      void wrap.offsetWidth;
      cardEl.style.transform = "translateX(" + (dir === "right" ? "" : "-") + "105%)";
      cardEl.style.opacity = "0";
    }
    requestAnimationFrame(function () {
      wrap.style.height = "0px";
      wrap.style.marginBottom = "-18px";
      wrap.style.opacity = "0";
    });
    setTimeout(function () { if (seq === newsExitSeq) done(); }, TRIAGE_EXIT_MS);
  }

  // Shared sync: saving an item to share sends "save". Leaving Saved to Share (Undo, Skip, or Reset to
  // Review) sends "remove". Skipping or resetting an item that was not saved sends nothing.
  function newsSyncPayload(item, action) {
    return {
      kind: "news",
      action: action,
      dateAdded: todayCT(),
      id: item.id || "",
      title: item.title || "",
      source: item.source || "",
      issue: item.issue || "",
      publishedDate: item.publishedDate || "",
      url: item.url || "",
      summary: item.summary || "",
      type: item.type === "Social Buzz" ? "Social Buzz" : "News"
    };
  }

  function syncNewsChange(item, prev, next) {
    if (!item || prev === next) return;
    var action = "";
    if (next === "saved") action = "save";
    else if (prev === "saved") action = "remove";
    if (!action) return;
    try { sendSyncWebhook(newsSyncPayload(item, action)); } catch (e) { /* sync errors must not break review */ }
  }

  function moveNews(item, value) {
    if (!item || NEWS_STATES.indexOf(value) === -1) return;
    var prev = getNewsState(item);
    if (prev === value) {
      if (value !== "review") toast("This item is already in " + NEWS_LABELS[value]);
      return;
    }
    var snap = snapshotNews(item);
    var leavesList = newsState.tab !== "all" && value !== newsState.tab;
    var exitDir = value === "saved" ? "right" : (value === "skipped" ? "left" : (prev === "saved" ? "left" : "right"));
    setNewsState(item, value);
    syncNewsChange(item, prev, value);
    function finish() {
      renderNewsBuzz();
      var msg = value === "review" ? "Moved back to Needs Review: " + item.title :
        (value === "saved" ? "Saved to Share: " : "Skipped: ") + item.title;
      undoToast(msg, function () {
        restoreNews(item, snap);
        syncNewsChange(item, value, getNewsState(item));
        renderNewsBuzz();
        toast("Undone. The item is back in " + NEWS_LABELS[prev]);
        focusBillSoon("news-" + item.id);
      });
    }
    if (leavesList) {
      updateNewsCounts();
      animateNewsExit(item.id, exitDir, finish);
    } else {
      finish();
    }
  }

  function savedNewsList() {
    return newsItems().filter(function (it) { return getNewsState(it) === "saved"; }).sort(function (a, b) {
      return String(getNewsSavedDate(b)).localeCompare(String(getNewsSavedDate(a))) ||
        String(b.publishedDate || "").localeCompare(String(a.publishedDate || ""));
    });
  }
  function savedNewsText() {
    var list = savedNewsList();
    var lines = ["Saved to Share (" + list.length + ")", ""];
    list.forEach(function (it, i) {
      lines.push((i + 1) + ". " + (it.title || ""));
      lines.push("   Source: " + (it.source || "") + " | Issue: " + (it.issue || "") + " | Published: " + (it.publishedDate || "") +
        " | Date added: " + (getNewsSavedDate(it) || "") + " | Type: " + (it.type === "Social Buzz" ? "Social Buzz" : "News"));
      if (it.url) lines.push("   " + it.url);
      lines.push("");
    });
    return lines.join("\n").trim() + "\n";
  }
  function copySavedNews() {
    var n = savedNewsList().length;
    var st = document.getElementById("copy-saved-status");
    function say(msg) { if (st) st.textContent = msg; toast(msg); }
    if (!n) { say("No saved items to copy yet"); return; }
    copyText(savedNewsText()).then(function () {
      say("Copied " + n + " saved item" + (n === 1 ? "" : "s"));
    }, function () { say("Could not copy. Please copy manually."); });
  }

  var newsSwipe = null;
  function bindNewsBuzz() {
    var tabs = document.getElementById("news-tabs");
    if (!tabs) return;
    tabs.addEventListener("click", function (e) {
      var b = e.target.closest("[data-news-tab]"); if (!b) return;
      newsState.tab = b.getAttribute("data-news-tab");
      renderNewsBuzz();
    });
    document.getElementById("news-issue-chips").addEventListener("click", function (e) {
      var b = e.target.closest(".chip"); if (!b) return;
      newsState.issue = b.getAttribute("data-news-issue");
      setChip("news-issue-chips", "data-news-issue", newsState.issue);
      renderNewsBuzz();
    });
    document.getElementById("news-search").addEventListener("input", function (e) {
      newsState.q = e.target.value.trim().toLowerCase();
      renderNewsBuzz();
    });
    document.getElementById("copy-saved-news").addEventListener("click", copySavedNews);
    var list = document.getElementById("news-buzz-list");
    list.addEventListener("click", function (e) {
      if (Date.now() < suppressClickUntil && e.target.closest(".swipe-wrap")) { /* handled below in capture */ }
      var j = e.target.closest("[data-news-jump]");
      if (j) {
        newsState.tab = j.getAttribute("data-news-jump");
        renderNewsBuzz();
        var tb = document.querySelector('#news-tabs [data-news-tab="' + newsState.tab + '"]');
        if (tb) tb.focus();
        return;
      }
      var b = e.target.closest("[data-news-set]");
      if (!b) return;
      var it = findNewsById(b.getAttribute("data-news-id"));
      if (it) moveNews(it, b.getAttribute("data-news-set"));
    });
    // Swipe gestures, same rules as Bills triage: 14px horizontal-intent lock, ignore interactive elements.
    list.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      var wrap = e.target.closest(".swipe-wrap");
      if (!wrap || swipeIgnore(e.target)) return;
      newsSwipe = { id: e.pointerId, wrap: wrap, x: e.clientX, y: e.clientY, dx: 0, axis: null };
    });
    list.addEventListener("pointermove", function (e) {
      if (!newsSwipe || e.pointerId !== newsSwipe.id) return;
      var dx = e.clientX - newsSwipe.x, dy = e.clientY - newsSwipe.y;
      if (!newsSwipe.axis) {
        if (Math.abs(dx) < SWIPE_DEADZONE && Math.abs(dy) < SWIPE_DEADZONE) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.2) {
          newsSwipe.axis = "x";
          newsSwipe.wrap.classList.add("swiping");
          try { list.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        } else {
          newsSwipe.axis = "y";
          newsSwipe = null;
          return;
        }
      }
      if (newsSwipe.axis !== "x") return;
      if (e.cancelable) e.preventDefault();
      newsSwipe.dx = dx;
      var cardEl = newsSwipe.wrap.querySelector(".card");
      if (cardEl) { cardEl.style.transition = "none"; cardEl.style.transform = "translateX(" + dx + "px)"; }
      newsSwipe.wrap.classList.toggle("swipe-right", dx > 0);
      newsSwipe.wrap.classList.toggle("swipe-left", dx < 0);
      newsSwipe.wrap.classList.toggle("swipe-armed", Math.abs(dx) >= swipeThreshold(newsSwipe.wrap));
    });
    function endNewsSwipe(e, cancelled) {
      if (!newsSwipe || e.pointerId !== newsSwipe.id) return;
      var s = newsSwipe;
      newsSwipe = null;
      try { list.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (s.axis !== "x") return;
      suppressClickUntil = Date.now() + 350;
      resetSwipeVisual(s.wrap);
      if (cancelled) return;
      if (Math.abs(s.dx) < swipeThreshold(s.wrap)) return;
      var it = findNewsById(s.wrap.getAttribute("data-news-id"));
      if (!it) return;
      moveNews(it, s.dx > 0 ? "saved" : "skipped");
    }
    list.addEventListener("pointerup", function (e) { endNewsSwipe(e, false); });
    list.addEventListener("pointercancel", function (e) { endNewsSwipe(e, true); });
    list.addEventListener("click", function (e) {
      if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    list.addEventListener("dragstart", function (e) { if (newsSwipe && newsSwipe.axis === "x") e.preventDefault(); });
  }


  function startTracker(payload) {
    var app = document.getElementById("app-template");
    var frag = app.content.cloneNode(true);
    var lock = document.getElementById("lock-screen");
    if (lock) lock.remove();
    document.body.insertBefore(frag, document.getElementById("toast"));
    document.body.classList.remove("locked");
    document.title = "National Companion Animal Bill Action Tracker";
    var lockBtn = document.getElementById("lock-btn");
    if (lockBtn) lockBtn.addEventListener("click", lockNow);

    bindTabs();
    setSyncWebhookUrl(payload);
    try {
      data = payload.bills;
      var meta = data.meta || {};
      if (meta.last_updated) document.getElementById("updated").textContent = "Last updated: " + meta.last_updated + ".";
      bind();
      buildJurisdictions();
      render();
      setCount("bills-count", (data.bills || []).length, "bill");
    } catch (err) {
      document.getElementById("bill-list").innerHTML = '<div class="empty">Could not load bill data.</div>';
    }
    news = payload.news || null;
    renderNews();
    try { bindNewsBuzz(); renderNewsBuzz(); } catch (err) {
      var nb = document.getElementById("news-buzz-list");
      if (nb) nb.innerHTML = '<div class="empty">Could not load news items.</div>';
    }
    applyRoute();
  }

  /* ---------- Password protection (Web Crypto: PBKDF2-SHA-256 + AES-GCM-256) ---------- */
  var STORE_KEY = "tracker.unlock.v1";
  var AAD = new TextEncoder().encode("tracker.enc.json.v1");
  var envelopePromise = null;

  function b64ToBytes(s) {
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(buf) {
    var bytes = new Uint8Array(buf);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function loadEnvelope() {
    if (!envelopePromise) {
      envelopePromise = fetch("data/tracker.enc.json", { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
    }
    return envelopePromise;
  }
  function deriveKey(password, env) {
    return crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"])
      .then(function (base) {
        return crypto.subtle.deriveKey(
          { name: "PBKDF2", salt: b64ToBytes(env.salt), iterations: env.iterations, hash: "SHA-256" },
          base, { name: "AES-GCM", length: 256 }, true, ["decrypt"]);
      });
  }
  function importRawKey(b64) {
    return crypto.subtle.importKey("raw", b64ToBytes(b64), { name: "AES-GCM", length: 256 }, true, ["decrypt"]);
  }
  function decryptWith(key, env) {
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv), additionalData: AAD }, key, b64ToBytes(env.ct))
      .then(function (pt) { return JSON.parse(new TextDecoder().decode(pt)); });
  }
  function readStored() {
    var stores = [];
    try { stores.push(sessionStorage); } catch (e) { /* storage unavailable */ }
    try { stores.push(localStorage); } catch (e) { /* storage unavailable */ }
    for (var i = 0; i < stores.length; i++) {
      try {
        var v = stores[i].getItem(STORE_KEY);
        if (v) return JSON.parse(v);
      } catch (e) { /* ignore */ }
    }
    return null;
  }
  function saveStored(record, remember) {
    clearStored();
    try {
      (remember ? localStorage : sessionStorage).setItem(STORE_KEY, JSON.stringify(record));
    } catch (e) { /* storage unavailable; unlock still works for this page view */ }
  }
  function clearStored() {
    try { sessionStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
  }
  function lockNow() {
    clearStored();
    location.reload();
  }
  function setLockError(msg) {
    var el = document.getElementById("lock-error");
    if (el) el.textContent = msg || "";
  }
  function bindLockForm() {
    var form = document.getElementById("lock-form");
    if (!form) return;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var input = document.getElementById("lock-password");
      var btn = document.getElementById("unlock-btn");
      var remember = document.getElementById("lock-remember").checked;
      var password = input.value;
      setLockError("");
      if (!password) { setLockError("Incorrect password. Please try again."); input.focus(); return; }
      if (!window.crypto || !crypto.subtle) { setLockError("This browser cannot unlock this page. Please use a current browser."); return; }
      btn.disabled = true;
      var env;
      loadEnvelope().then(function (loaded) {
        env = loaded;
        return deriveKey(password, env);
      }).then(function (key) {
        return decryptWith(key, env).then(function (payload) {
          return crypto.subtle.exportKey("raw", key).then(function (raw) {
            saveStored({ salt: env.salt, key: bytesToB64(raw) }, remember);
            input.value = "";
            startTracker(payload);
          });
        });
      }).catch(function (err) {
        btn.disabled = false;
        if (err && /^HTTP|Failed to fetch|NetworkError/i.test(err.message || "")) {
          setLockError("Could not load the page data. Please refresh and try again.");
        } else {
          setLockError("Incorrect password. Please try again.");
        }
        input.select();
      });
    });
    var input = document.getElementById("lock-password");
    if (input) input.focus();
  }
  function init() {
    if (!window.crypto || !crypto.subtle) {
      bindLockForm();
      setLockError("This browser cannot unlock this page. Please use a current browser.");
      return;
    }
    var stored = readStored();
    if (!stored || !stored.key) { bindLockForm(); return; }
    loadEnvelope().then(function (env) {
      if (stored.salt !== env.salt) throw new Error("stale key");
      return importRawKey(stored.key).then(function (key) { return decryptWith(key, env); });
    }).then(function (payload) {
      startTracker(payload);
    }).catch(function () {
      clearStored();
      bindLockForm();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
