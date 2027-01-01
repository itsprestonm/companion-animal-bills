(function () {
  "use strict";

  var DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1LEmsoGx-yE4UaXsZ3N_YVqPwbS72O-CfVfWGhvsrxVw/edit";

  // Local cache of the synced state (v3 = solo format). Older keys are read once for migration and never deleted.
  var STATE_KEY = "tracker.soloState.v3";
  var TEAM_STATE_KEY = "tracker.teamState.v2";
  var PENDING_KEY = "tracker.pendingQueue.v3";
  var TEAM_PENDING_KEY = "tracker.pendingQueue.v2";
  var LEGACY_DONE_KEY = "tracker.soloMigrated.v3";
  var LEGACY_TRIAGE_KEY = "tracker.triage.v1";
  var LEGACY_FLAGS_KEY = "tracker.flags.v1";
  var LEGACY_NOTES_KEY = "tracker.notes.v1";
  var LEGACY_NEWS_KEY = "national.newsTriage.v1";
  var PENDING_POSITIONS_KEY = "tracker.pendingPositions.v1";
  var POSITIONS = ["support", "oppose", "neutral", "undecided"];
  var POSITION_LABELS = { support: "Support", oppose: "Oppose", neutral: "Neutral", undecided: "Undecided" };
  var POSITION_KEYS = { "1": "support", "2": "oppose", "3": "neutral", "4": "undecided", "0": "" };
  var SYNC_URL_OVERRIDE_KEY = "tracker.syncUrlOverride.v1";
  var STORE_KEY = "tracker.unlock.v1";
  var AAD = new TextEncoder().encode("tracker.enc.json.v1");

  var BILL_TRIAGE = ["inbox", "priority", "watch", "donttrack"];
  var NEWS_STATES = ["review", "saved", "skipped"];
  var BILL_LABELS = { inbox: "Needs Triage", priority: "Priority monitoring", watch: "Watch for movement", donttrack: "Don't track" };
  var NEWS_LABELS = { review: "Needs Review", saved: "Share", skipped: "Skip" };

  var data = null;
  var news = null;
  var bulkMode = false, bulkSelected = {};
  var syncWebhookUrl = "";
  var syncToken = "";
  var sheetUrl = DEFAULT_SHEET_URL;
  var currentTab = "bills";
  var kbActiveId = "";
  var noteTimers = {};
  var legacyChecked = false;

  var store = { bills: {}, news: {}, syncedAt: "" };
  // Freshest local change per item, so a stale read never overwrites a change made moments ago.
  var localMutationAt = {};

  var state = {
    search: "", jurisdiction: "all",
    tagFilter: "",
    coalitionFilter: "", issue: "all", discussOnly: false, flaggedOnly: false,
    stance: "all", position: "all", positionTrackedOnly: false, stage: "all", sort: "updated-desc", triageTab: "inbox",
    special: ""
  };
  var newsFilter = { search: "", issue: "all", tab: "review" };
  var hearingsFilter = { state: "all", pwOnly: true };
  var legFilter = { search: "", state: "all", party: "all", votesOnly: false };

  var ISSUE_ORDER = [
    "Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter",
    "Community Cats", "Cat Declawing", "BSL / Breed Laws",
    "Dog Bite & Dangerous Dog", "Companion Animals", "State Animal Agencies", "Misc"
  ];
  var ISSUE_COLORS = {
    "Pet-Inclusive Housing": "#2f6fb0",
    "Vet Access to Care": "#2a8c6c",
    "Spay/Neuter": "#d97706",
    "Community Cats": "#7c5cbf",
    "Cat Declawing": "#c94c6d",
    "BSL / Breed Laws": "#b85c38",
    "Dog Bite & Dangerous Dog": "#c2410c",
    "Companion Animals": "#3b82a6",
    "State Animal Agencies": "#4f6d7a",
    "Misc": "#6b7280"
  };
  var MONTHS = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
  };
  var MONTH_NAMES = ["", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];
  var STAGE_ORDER = { "Floor": 0, "Committee": 1, "Subcommittee": 2, "Introduced": 3, "Pre-filed": 4 };

  // ----- Helpers -----
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function cssEscape(s) {
    if (window.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/["\\]/g, "\\$&");
  }
  function nowCT() {
    try {
      var parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
      }).formatToParts(new Date());
      var m = {};
      parts.forEach(function (p) { m[p.type] = p.value; });
      var hh = m.hour === "24" ? "00" : m.hour;
      return m.year + "-" + m.month + "-" + m.day + "T" + hh + ":" + m.minute + ":" + m.second + "-06:00";
    } catch (e) {
      return new Date().toISOString();
    }
  }
  function todayCT() { return nowCT().slice(0, 10); }
  function tsMillis(ts) {
    if (!ts) return 0;
    var t = Date.parse(ts);
    return isNaN(t) ? 0 : t;
  }
  function companionBillsText(bill) {
    if (!bill) return "";
    var raw = bill.companion_bills || bill.companions || bill.companion_bill || "";
    if (Array.isArray(raw)) return raw.filter(Boolean).join(", ");
    return String(raw || "").trim();
  }
  function billShortName(bill) {
    return ((bill.jurisdiction || "") + " " + (bill.number || "")).trim() || bill.id || "Bill";
  }
  function billStatusLatest(bill) {
    var parts = [];
    if (bill.stage) parts.push(bill.stage);
    if (bill.last_action) parts.push(bill.last_action + (bill.last_action_date ? " (" + bill.last_action_date + ")" : ""));
    else if (bill.status) parts.push(bill.status);
    return parts.join(" — ");
  }
  function readJson(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }

  // ----- Local cache & offline queue -----
  function normalizeBillRec(billId, r) {
    r = r || {};
    var triage = "inbox";
    if (BILL_TRIAGE.indexOf(r.triage) !== -1) triage = r.triage;
    else if (r.votes && typeof r.votes === "object") {
      // Older team-format record: use the most recent choice.
      var votes = Object.keys(r.votes).map(function (k) { return r.votes[k]; })
        .filter(function (v) { return v && (v.decision === "priority" || v.decision === "watch"); })
        .sort(function (a, b) { return String(a.timestamp || "").localeCompare(String(b.timestamp || "")); });
      if (votes.length) triage = votes[votes.length - 1].decision;
    }
    var notes = typeof r.notes === "string" ? r.notes : "";
    if (!notes && Array.isArray(r.comments) && r.comments.length) {
      notes = r.comments.map(function (c) { return c && c.text ? String(c.text) : ""; }).filter(Boolean).join("\n");
    }
    return {
      billId: billId,
      triage: triage,
      triagedAt: r.triagedAt || "",
      discussMonday: !!r.discussMonday,
      important: !!r.important,
      notes: notes,
      notesAt: r.notesAt || "",
      position: normalizePosition(r.position),
      tags: String(r.tags || ""),
      followup: String(r.followup || ""),
      partners: String(r.partners || ""),
      opponents: String(r.opponents || ""),
      snoozed: String(r.snoozed || "")
    };
  }
  function normalizeNewsRec(articleId, r) {
    r = r || {};
    var st = "review";
    if (NEWS_STATES.indexOf(r.state) !== -1) st = r.state;
    else if (r.votes && typeof r.votes === "object") {
      var votes = Object.keys(r.votes).map(function (k) { return r.votes[k]; })
        .filter(function (v) { return v && (v.decision === "saved" || v.decision === "skipped"); })
        .sort(function (a, b) { return String(a.timestamp || "").localeCompare(String(b.timestamp || "")); });
      if (votes.length) st = votes[votes.length - 1].decision;
    }
    var notes = typeof r.notes === "string" ? r.notes : "";
    if (!notes && Array.isArray(r.comments) && r.comments.length) {
      notes = r.comments.map(function (c) { return c && c.text ? String(c.text) : ""; }).filter(Boolean).join("\n");
    }
    return { articleId: articleId, state: st, dateAdded: r.dateAdded || "", notes: notes, notesAt: r.notesAt || "" };
  }

  function loadLocalState() {
    var parsed = readJson(STATE_KEY, null);
    var fromTeam = false;
    if (!parsed) { parsed = readJson(TEAM_STATE_KEY, null); fromTeam = !!parsed; }
    if (parsed && typeof parsed === "object") {
      Object.keys(parsed.bills || {}).forEach(function (id) { store.bills[id] = normalizeBillRec(id, parsed.bills[id]); });
      Object.keys(parsed.news || {}).forEach(function (id) { store.news[id] = normalizeNewsRec(id, parsed.news[id]); });
      store.syncedAt = parsed.syncedAt || "";
    }
    // Carry over anything still queued by the team version.
    var teamPending = readJson(TEAM_PENDING_KEY, []);
    if (Array.isArray(teamPending) && teamPending.length) {
      var q = loadPending();
      teamPending.forEach(function (p) {
        var c = convertTeamOp(p);
        if (c) { applyOpLocally(c); q.push(c); }
      });
      savePending(q);
      try { localStorage.removeItem(TEAM_PENDING_KEY); } catch (e) { /* ignore */ }
    }
    if (fromTeam) saveLocalState();
  }
  function convertTeamOp(p) {
    if (!p || !p.op) return null;
    var c = Object.assign({}, p);
    delete c.person;
    if (c.op === "bill_comment") { c.op = "bill_note"; c.notes = c.text || ""; }
    if (c.op === "news_comment") { c.op = "news_note"; c.notes = c.text || ""; }
    if (c.op === "roster_add" || c.op === "roster_rename") return null;
    delete c.assignee;
    return c;
  }
  function saveLocalState() {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(store)); } catch (e) { /* ignore */ }
  }
  function loadPending() {
    var arr = readJson(PENDING_KEY, []);
    return Array.isArray(arr) ? arr : [];
  }
  function savePending(list) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify(list || [])); } catch (e) { /* ignore */ }
  }
  function enqueuePending(opPayload) {
    var list = loadPending();
    list.push(opPayload);
    savePending(list);
  }
  function getActiveSyncUrl() {
    try {
      var ov = (localStorage.getItem(SYNC_URL_OVERRIDE_KEY) || "").trim();
      if (ov && (/^https?:\/\//i.test(ov))) return ov;
    } catch (e) { /* ignore */ }
    return syncWebhookUrl;
  }
  function updateSyncBadge(mode, text) {
    var btn = document.getElementById("sync-status-btn");
    var lbl = document.getElementById("sync-status-text");
    if (btn) btn.className = "sync-pill sync-" + mode;
    if (lbl) lbl.textContent = text;
    if (btn) {
      var pend = loadPending().length;
      var pendPos = Object.keys(loadPendingPositions()).length;
      btn.title = "Click to sync with Google Sheets" + (pendPos ? " · " + pendPos + " position change(s) saved on this device, waiting for sheet sync" : "") + (store.syncedAt ? " · Last synced " + store.syncedAt.replace("T", " ").slice(0, 16) + " CT" : "") + (pend ? " · " + pend + " change(s) waiting to sync" : "");
    }
  }

  // ----- State accessors -----
  function ensureBillRec(billId) {
    if (!store.bills[billId]) store.bills[billId] = normalizeBillRec(billId, {});
    return store.bills[billId];
  }
  function getTriage(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    var rec = store.bills[id];
    return rec && BILL_TRIAGE.indexOf(rec.triage) !== -1 ? rec.triage : "inbox";
  }
  function isFlagged(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    return !!(store.bills[id] && store.bills[id].important);
  }
  function isDiscussMonday(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    return !!(store.bills[id] && store.bills[id].discussMonday);
  }
  function getBillNotes(billId) { return (store.bills[billId] && store.bills[billId].notes) || ""; }
  function getBillTags(billId) { return (store.bills[billId] && store.bills[billId].tags) || ""; }
  function getBillFollowup(billId) { return (store.bills[billId] && store.bills[billId].followup) || ""; }
  function getBillPartners(billId) { return (store.bills[billId] && store.bills[billId].partners) || ""; }
  function getBillOpponents(billId) { return (store.bills[billId] && store.bills[billId].opponents) || ""; }
  function ensureNewsRec(articleId) {
    if (!store.news[articleId]) store.news[articleId] = normalizeNewsRec(articleId, {});
    return store.news[articleId];
  }
  function getNewsState(item) {
    var id = typeof item === "string" ? item : item.id;
    var rec = store.news[id];
    return rec && NEWS_STATES.indexOf(rec.state) !== -1 ? rec.state : "review";
  }
  function getNewsNotes(articleId) { return (store.news[articleId] && store.news[articleId].notes) || ""; }

  // ----- Apply operations locally -----
  function applyOpLocally(op) {
    var ts = op.timestamp || nowCT();
    if (op.op === "bill_triage" && op.billId) {
      var rec = ensureBillRec(op.billId);
      rec.triage = BILL_TRIAGE.indexOf(op.decision) !== -1 ? op.decision : "inbox";
      rec.triagedAt = rec.triage === "inbox" ? "" : ts;
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_meta" && op.billId) {
      var brec = ensureBillRec(op.billId);
      if (op.discussMonday !== undefined) brec.discussMonday = !!op.discussMonday;
      if (op.important !== undefined) brec.important = !!op.important;
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_position" && op.billId) {
      var prec = ensureBillRec(op.billId);
      prec.position = normalizePosition(op.position);
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_note" && op.billId) {
      var nrec = ensureBillRec(op.billId);
      nrec.notes = String(op.notes == null ? "" : op.notes);
      nrec.notesAt = ts;
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_tags" && op.billId) {
      var trec = ensureBillRec(op.billId);
      trec.tags = String(op.tags == null ? "" : op.tags);
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_followup" && op.billId) {
      var frec = ensureBillRec(op.billId);
      frec.followup = String(op.followup == null ? "" : op.followup);
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bill_coalition" && op.billId) {
      var crec = ensureBillRec(op.billId);
      crec.partners = String(op.partners == null ? "" : op.partners);
      crec.opponents = String(op.opponents == null ? "" : op.opponents);
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
    } else if (op.op === "bulk_bill_triage" && Array.isArray(op.items)) {
      op.items.forEach(function (it) {
        if (!it || !it.billId) return;
        var br = ensureBillRec(it.billId);
        br.triage = BILL_TRIAGE.indexOf(op.decision) !== -1 ? op.decision : "inbox";
        br.triagedAt = br.triage === "inbox" ? "" : ts;
        localMutationAt["bill:" + it.billId] = Math.max(localMutationAt["bill:" + it.billId] || 0, tsMillis(ts));
      });
    } else if (op.op === "news_triage" && op.articleId) {
      var arec = ensureNewsRec(op.articleId);
      arec.state = NEWS_STATES.indexOf(op.decision) !== -1 ? op.decision : "review";
      if (arec.state !== "review" && !arec.dateAdded) arec.dateAdded = op.dateAdded || todayCT();
      localMutationAt["news:" + op.articleId] = Math.max(localMutationAt["news:" + op.articleId] || 0, tsMillis(ts));
    } else if (op.op === "news_note" && op.articleId) {
      var nnrec = ensureNewsRec(op.articleId);
      nnrec.notes = String(op.notes == null ? "" : op.notes);
      nnrec.notesAt = ts;
      localMutationAt["news:" + op.articleId] = Math.max(localMutationAt["news:" + op.articleId] || 0, tsMillis(ts));
    }
    saveLocalState();
  }

  function applyRemoteState(remote) {
    if (!remote || !remote.ok) return;
    if (remote.savedViews && window.TrackerBatch5 && window.TrackerBatch5.setRemoteViews) window.TrackerBatch5.setRemoteViews(remote.savedViews);
    var remoteSyncedMs = tsMillis(remote.syncedAt);
    function merge(remoteMap, localMap, prefix, normalize) {
      var next = {};
      remoteMap = remoteMap || {};
      Object.keys(remoteMap).forEach(function (id) { next[id] = normalize(id, remoteMap[id]); });
      Object.keys(localMap).forEach(function (id) {
        var localTs = localMutationAt[prefix + id] || 0;
        if (localTs && (!remoteSyncedMs || localTs > remoteSyncedMs)) next[id] = localMap[id];
      });
      return next;
    }
    var localBillsBefore = store.bills;
    store.bills = merge(remote.bills, store.bills, "bill:", normalizeBillRec);
    // Older Apps Script deployments do not return positions; keep the ones saved on this device.
    if (!supportsPositions(remote)) {
      Object.keys(localBillsBefore).forEach(function (id) {
        var lp = localBillsBefore[id] && localBillsBefore[id].position;
        if (lp) ensureBillRec(id).position = normalizePosition(lp);
      });
    }
    ["tags", "followup", "partners", "opponents", "snoozed"].forEach(function (field) {
      Object.keys(remote.bills || {}).forEach(function (id) {
        var rr = remote.bills[id];
        var lp = localBillsBefore[id];
        if (rr && typeof rr === "object" && rr[field] === undefined && lp && lp[field] && store.bills[id]) {
          store.bills[id][field] = lp[field];
        }
      });
    });
    store.news = merge(remote.news, store.news, "news:", normalizeNewsRec);
    store.syncedAt = remote.syncedAt || nowCT();
    loadPending().forEach(function (p) { applyOpLocally(p); });
    var pendingPos = loadPendingPositions();
    Object.keys(pendingPos).forEach(function (id) { applyOpLocally(pendingPos[id]); });
    if (Array.isArray(remote.manualAdds)) {
      saveManualState(remote.manualAdds, loadManualState().queue);
    }
    saveLocalState();
  }

  // ----- Sync engine (serialized) -----
  var syncChain = Promise.resolve();
  function enqueueSync(task) {
    syncChain = syncChain.then(task, task);
    return syncChain;
  }
  async function postAction(payload) {
    var url = getActiveSyncUrl();
    if (!url) throw new Error("No sync URL");
    var res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({}, payload, { token: syncToken }))
    });
    var json = await res.json();
    if (!json || !json.ok) throw new Error((json && json.error) || "Sync error");
    return json;
  }
  async function flushPending() {
    if (!getActiveSyncUrl()) return null;
    var lastData = null;
    var list = loadPending();
    while (list.length) {
      lastData = await postAction(list[0]);
      list = loadPending();
      list.shift();
      savePending(list);
    }
    var ids = Object.keys(loadPendingPositions());
    if (!ids.length) return lastData;
    // Positions are queued separately so an older deployment never blocks or drops them.
    if (!lastData || !lastData.bills) lastData = await fetchRemote();
    if (!lastData || !lastData.ok) throw new Error((lastData && lastData.error) || "Sync error");
    if (!supportsPositions(lastData)) return lastData;
    var pending = loadPendingPositions();
    ids = Object.keys(pending);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var op = loadPendingPositions()[id];
      if (!op) continue;
      lastData = await postAction(op);
      if (!supportsPositions(lastData)) break;
      var current = loadPendingPositions();
      if (current[id] && (current[id].opId === op.opId)) {
        delete current[id];
        savePendingPositions(current);
      }
    }
    return lastData;
  }
  async function fetchRemote() {
    var url = getActiveSyncUrl();
    var getUrl = url + (url.indexOf("?") !== -1 ? "&" : "?") + "token=" + encodeURIComponent(syncToken) + "&_=" + Date.now();
    var res = await fetch(getUrl, { method: "GET" });
    return res.json();
  }
  async function pullFromGoogle(silent, waitForPaint) {
    if (!getActiveSyncUrl()) { updateSyncBadge("local", "Local"); return; }
    return enqueueSync(async function () {
      if (waitForPaint) await waitForPaint;
      updateSyncBadge("syncing", "Syncing…");
      try {
        flushNoteTimers();
        var posted = await flushPending();
        var json = posted && posted.bills ? posted : await fetchRemote();
        if (json && json.ok) {
          json = await flushManualAdds(json);
          var beforeSync = JSON.stringify([store.bills, store.news, loadManualState()]);
          applyRemoteState(json);
          migrateLegacyLocal();
          updateSyncBadge("live", "Synced");
          if (renderDeferred || beforeSync !== JSON.stringify([store.bills, store.news, loadManualState()])) renderAll();
          if (!silent) toast("Synced with Google Sheets");
        } else {
          throw new Error((json && json.error) || "Sync error");
        }
      } catch (err) {
        migrateLegacyLocal();
        var pend = loadPending().length;
        updateSyncBadge(pend ? "waiting" : "local", pend ? ("Waiting (" + pend + ")") : "Offline");
        if (!silent) toast("Could not reach the Google Sheet sync. Changes are saved on this device.");
      }
    });
  }
  async function pushAction(opPayload) {
    opPayload.timestamp = opPayload.timestamp || nowCT();
    applyOpLocally(opPayload);
    enqueuePending(opPayload);
    renderAll();
    if (!getActiveSyncUrl()) { updateSyncBadge("local", "Local"); return; }
    return enqueueSync(async function () {
      updateSyncBadge("syncing", "Saving");
      try {
        var json = await flushPending();
        if (json && json.ok) {
          if (json.bills || json.news) applyRemoteState(json);
          updateSyncBadge("live", "Synced");
          renderAll();
        }
      } catch (err) {
        updateSyncBadge("waiting", "Waiting (" + loadPending().length + ")");
      }
    });
  }

  // ----- One-time migration of older choices saved only in this browser -----
  function migrateLegacyLocal() {
    if (legacyChecked) return;
    legacyChecked = true;
    try { if (localStorage.getItem(LEGACY_DONE_KEY)) return; } catch (e) { /* ignore */ }
    var ops = [];
    var triage = readJson(LEGACY_TRIAGE_KEY, {});
    var flags = readJson(LEGACY_FLAGS_KEY, {});
    var notes = readJson(LEGACY_NOTES_KEY, {});
    var newsT = readJson(LEGACY_NEWS_KEY, {});
    ((data && data.bills) || []).forEach(function (b) {
      var rec = store.bills[b.id];
      var base = billPayload(b);
      var lt = triage && triage[b.id];
      if ((lt === "priority" || lt === "watch") && getTriage(b) === "inbox") {
        ops.push(Object.assign({ op: "bill_triage", decision: lt }, base));
      }
      if (flags && flags[b.id] && !(rec && rec.important)) ops.push(Object.assign({ op: "bill_meta", important: true }, base));
      var ln = notes && typeof notes[b.id] === "string" ? notes[b.id].trim() : "";
      if (ln && !getBillNotes(b.id)) ops.push(Object.assign({ op: "bill_note", notes: ln }, base));
    });
    newsItems().forEach(function (it) {
      var entry = newsT && newsT[it.id];
      var v = entry && typeof entry === "object" ? entry.state : entry;
      if ((v === "saved" || v === "skipped") && getNewsState(it) === "review") {
        ops.push(Object.assign({ op: "news_triage", decision: v }, newsPayload(it)));
      }
    });
    try { localStorage.setItem(LEGACY_DONE_KEY, "1"); } catch (e) { /* ignore */ }
    ops.forEach(function (op) {
      op.timestamp = nowCT();
      applyOpLocally(op);
      enqueuePending(op);
    });
    if (ops.length) {
      renderAll();
      enqueueSync(async function () {
        try {
          var json = await flushPending();
          if (json && json.ok && (json.bills || json.news)) applyRemoteState(json);
          updateSyncBadge("live", "Synced");
          renderAll();
        } catch (e) {
          updateSyncBadge("waiting", "Waiting (" + loadPending().length + ")");
        }
      });
    }
  }

  // ----- Dates, sorting & filtering -----
  function isoDate(bill, isoKey, textKey) {
    if (bill[isoKey] && /^\d{4}-\d{2}-\d{2}/.test(bill[isoKey])) return bill[isoKey].slice(0, 10);
    var t = String(bill[textKey] || "").trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
    var m = t.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
    if (m && MONTHS[m[1].toLowerCase()]) {
      return m[3] + "-" + ("0" + MONTHS[m[1].toLowerCase()]).slice(-2) + "-" + ("0" + m[2]).slice(-2);
    }
    return "";
  }
  function readableDate(iso) {
    if (!iso || iso.length < 10) return iso || "";
    var p = iso.split("-");
    var mo = MONTH_NAMES[parseInt(p[1], 10)] || p[1];
    return mo + " " + parseInt(p[2], 10) + ", " + p[0];
  }
  function recentUpdateHtml(bill) {
    var updIso = isoDate(bill, "last_action_date_iso", "last_action_date");
    var filedIso = isoDate(bill, "filed_date", "filed_date");
    var bits = [];
    if (updIso) bits.push("Updated " + readableDate(updIso));
    if (filedIso) bits.push("Filed " + readableDate(filedIso));
    if (!bits.length) return "";
    return '<p class="recent-update">' + esc(bits.join(" · ")) + "</p>";
  }
  function billLabel(b) { return String(b.number || b.id || ""); }
  function sortBills(bills) {
    var list = bills.slice();
    list.sort(function (a, b) {
      var r = 0;
      if (state.sort === "updated-desc") {
        var da = isoDate(a, "last_action_date_iso", "last_action_date") || isoDate(a, "filed_date", "filed_date");
        var db = isoDate(b, "last_action_date_iso", "last_action_date") || isoDate(b, "filed_date", "filed_date");
        r = db.localeCompare(da);
      } else if (state.sort === "filed-desc") {
        r = isoDate(b, "filed_date", "filed_date").localeCompare(isoDate(a, "filed_date", "filed_date"));
      } else if (state.sort === "filed-asc") {
        r = (isoDate(a, "filed_date", "filed_date") || "9999").localeCompare(isoDate(b, "filed_date", "filed_date") || "9999");
      } else if (state.sort === "status") {
        var sa = STAGE_ORDER[a.stage] != null ? STAGE_ORDER[a.stage] : 9;
        var sb = STAGE_ORDER[b.stage] != null ? STAGE_ORDER[b.stage] : 9;
        r = sa - sb;
      } else if (state.sort === "discuss-first") {
        r = (isDiscussMonday(b) ? 1 : 0) - (isDiscussMonday(a) ? 1 : 0);
      } else if (state.sort === "flagged-first") {
        r = (isFlagged(b) ? 1 : 0) - (isFlagged(a) ? 1 : 0);
      }
      return r || billLabel(a).localeCompare(billLabel(b), undefined, { numeric: true });
    });
    return list;
  }
  function billMatchesFilters(bill) {
    if (state.jurisdiction !== "all" && bill.jurisdiction !== state.jurisdiction) return false;
    if (state.issue !== "all" && bill.issue !== state.issue) return false;
    if (state.stance !== "all" && (bill.stance || "Watch") !== state.stance) return false;
    if (state.position !== "all" && (getPosition(bill) || "unset") !== state.position) return false;
    if (state.positionTrackedOnly && getTriage(bill) !== "priority" && getTriage(bill) !== "watch") return false;
    if (state.stage !== "all" && bill.stage !== state.stage) return false;
      if (state.tagFilter && getBillTags(bill.id).toLowerCase().indexOf(state.tagFilter.toLowerCase()) === -1) return false;
      if (state.coalitionFilter) {
        var coalHay = (getBillPartners(bill.id) + " " + getBillOpponents(bill.id)).toLowerCase();
        if (coalHay.indexOf(state.coalitionFilter.toLowerCase()) === -1) return false;
      }
    if (state.special && window.TrackerBatch5 && !window.TrackerBatch5.viewPredicate(state.special, bill)) return false;
    if (state.discussOnly && !isDiscussMonday(bill)) return false;
    if (state.flaggedOnly && !isFlagged(bill)) return false;
    if (state.search) {
      var q = state.search.toLowerCase();
      var hay = [
        bill.jurisdiction, bill.number, bill.title, bill.summary, bill.issue,
        bill.status, bill.last_action, companionBillsText(bill), getBillNotes(bill.id)
      ].join(" ").toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  }
  function mainBills() {
    return ((data && data.bills) || []).filter(function (b) { return getTriage(b) !== "donttrack"; });
  }

  // ----- Issue stacked bar chart (excludes Don't track bills) -----
  function issueColor(issue) { return ISSUE_COLORS[issue] || ISSUE_COLORS.Misc; }
  function issueDotHtml(issue) { return '<span class="issue-dot" aria-hidden="true" style="background:' + issueColor(issue) + '"></span>'; }
  function buildIssueChart() {
    var bar = document.getElementById("issue-bar");
    var leg = document.getElementById("issue-legend");
    var tot = document.getElementById("issue-chart-total");
    if (!bar || !leg) return;
    var counts = {};
    ISSUE_ORDER.forEach(function (iss) { counts[iss] = 0; });
    var bills = mainBills();
    bills.forEach(function (b) {
      var iss = Object.prototype.hasOwnProperty.call(counts, b.issue) ? b.issue : "Misc";
      counts[iss] += 1;
    });
    var total = bills.length;
    var hidden = ((data && data.bills) || []).length - total;
    if (tot) tot.textContent = total + " bills" + (hidden ? " (" + hidden + " reviewed, not tracking)" : "");
    bar.innerHTML = "";
    leg.innerHTML = "";
    ISSUE_ORDER.forEach(function (iss) {
      var n = counts[iss] || 0;
      if (!n) return;
      var pct = total ? (n / total * 100) : 0;
      var seg = document.createElement("button");
      seg.type = "button";
      seg.className = "issue-seg";
      seg.dataset.chartIssue = iss;
      seg.style.width = pct.toFixed(2) + "%";
      seg.style.background = issueColor(iss);
      seg.setAttribute("aria-label", iss + ": " + n + " bills (" + Math.round(pct) + "%)");
      seg.title = iss + ": " + n + " (" + Math.round(pct) + "%)";
      bar.appendChild(seg);
      var li = document.createElement("li");
      li.innerHTML = '<button type="button" class="issue-legend-btn" data-chart-issue="' + esc(iss) + '">' +
        issueDotHtml(iss) + "<span>" + esc(iss) + " (" + n + ")</span></button>";
      leg.appendChild(li);
    });
    updateIssueChartActive();
  }
  function updateIssueChartActive() {
    document.querySelectorAll("[data-chart-issue]").forEach(function (el) {
      var iss = el.dataset.chartIssue;
      var isAll = state.issue === "all";
      el.classList.toggle("is-active", !isAll && state.issue === iss);
      el.classList.toggle("is-dim", !isAll && state.issue !== iss);
    });
  }

  // ----- Cards -----
  function notesHtml(kind, itemId, value) {
    var id = "notes-" + kind + "-" + itemId;
    return '<div class="notes-box">' +
      '<label class="notes-label" for="' + esc(id) + '">Notes</label>' +
      '<textarea id="' + esc(id) + '" class="notes-input" rows="2" maxlength="4000" placeholder="Add notes…" data-notes-kind="' + esc(kind) + '" data-notes-id="' + esc(itemId) + '">' + esc(value) + "</textarea>" +
      '<span class="notes-status" aria-live="polite"></span></div>';
  }

  // ----- Campaign features (hearings, sponsors, committees, deadlines, similar, news, votes, legislators) -----
  function getCampaign() {
    return (data && data.meta && data.meta.campaign) || {};
  }

  function getBillCampaign(billId) {
    var c = getCampaign();
    return (c.bills && c.bills[billId]) || {};
  }

  function getStateDeadlineInfo(jurisdiction) {
    var c = getCampaign();
    var sd = c.session_deadlines || {};
    var st = (sd.states && sd.states[jurisdiction]) || null;
    if (!st) return null;
    return { state: st, lastVerified: sd.last_verified || "", source: sd.source || "" };
  }

  function daysBetweenIso(fromIso, toIso) {
    if (!fromIso || !toIso) return null;
    var a = new Date(fromIso + "T12:00:00");
    var b = new Date(toIso + "T12:00:00");
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return null;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function nextDeadlineForBill(bill) {
    var info = getStateDeadlineInfo(bill.jurisdiction);
    if (!info) return null;
    var st = info.state;
    var today = todayCT();
    var candidates = [
      { label: "2027 session convenes", date: st.session_start },
      { label: "House intro deadline", date: st.intro_house },
      { label: "Senate intro deadline", date: st.intro_senate },
      { label: "crossover deadline", date: st.crossover },
      { label: "session adjournment", date: st.session_end }
    ];
    var best = null;
    for (var i = 0; i < candidates.length; i++) {
      var d = candidates[i];
      if (!d.date) continue;
      var diff = daysBetweenIso(today, d.date);
      if (diff !== null && diff >= 0) {
        if (!best || diff < best.days) {
          best = { label: d.label, date: d.date, days: diff, verified: info.lastVerified };
        }
      }
    }
    return best;
  }

  function sponsorOtherBillsMap() {
    var c = getCampaign();
    var map = {};
    (c.legislators || []).forEach(function (l) {
      map[l.id] = l.sponsored || [];
    });
    return map;
  }

  var SNOOZE_LOCAL_KEY = "tracker.snooze.v1";
  var compareIds = [];
  var snoozeFilterOnly = false;
  function loadLocalSnooze() { try { return JSON.parse(localStorage.getItem(SNOOZE_LOCAL_KEY) || "{}"); } catch (e) { return {}; } }
  function saveLocalSnooze(m) { try { localStorage.setItem(SNOOZE_LOCAL_KEY, JSON.stringify(m)); } catch (e) {} }
  function currentBillActionToken(bill) {
    var bc = getBillCampaign(bill.id) || {};
    return (bc.last_action_date || bill.last_action_date_iso || bill.last_action_date || "") + "|" + (bc.change_hash || "");
  }
  function getSnoozeToken(bill) {
    var remote = (store && store.bills && store.bills[bill.id] && store.bills[bill.id].snoozed) || "";
    var local = loadLocalSnooze()[bill.id] || "";
    return remote || local || "";
  }
  function isBillSnoozed(bill) {
    var tok = getSnoozeToken(bill);
    if (!tok) return false;
    // Auto-wake if last_action_date or change_hash has changed since snooze!
    return tok === currentBillActionToken(bill);
  }
  function toggleBillSnooze(bill) {
    var local = loadLocalSnooze();
    var currently = isBillSnoozed(bill);
    var nextVal = currently ? "" : currentBillActionToken(bill);
    if (nextVal) local[bill.id] = nextVal; else delete local[bill.id];
    saveLocalSnooze(local);
    if (store && store.bills) {
      store.bills[bill.id] = Object.assign({}, store.bills[bill.id] || { billId: bill.id }, { snoozed: nextVal });
    }
    pushAction(Object.assign({ op: "bill_snooze", snoozed: nextVal }, billPayload(bill)));
    toast(nextVal ? "Snoozed until next action" : "Unsnoozed bill");
    renderBills();
  }
  function updateCompareBar() {
    var bar = document.getElementById("compare-bar");
    var txt = document.getElementById("compare-bar-text");
    if (!bar || !txt) return;
    bar.hidden = compareIds.length < 2;
    txt.textContent = compareIds.length + " bill" + (compareIds.length === 1 ? "" : "s") + " selected to compare (max 3)";
  }

  function campaignStripHtml(bill) {
    var bc = getBillCampaign(bill.id);
    var parts = [];
    var today = todayCT();
    var upcoming = (bc.hearings || []).filter(function (h) { return !h.date || h.date >= today; });
    if (upcoming.length) {
      var h = upcoming[0];
      parts.push('<span class="hearing-pill">&#128197; Hearing ' + esc(readableDate(h.date) || h.date) +
        (h.time ? " " + esc(h.time) : "") + (h.committee ? " &middot; " + esc(h.committee) : "") + "</span>");
    }
    var nd = nextDeadlineForBill(bill);
    if (nd) {
      var soon = nd.days <= 14 ? " is-soon" : "";
      var dayTxt = nd.days === 0 ? "Today" : (nd.days === 1 ? "1 day" : nd.days + " days");
      parts.push('<span class="deadline-note' + soon + '" title="Verified ' + esc(nd.verified || "2026-12-30") + '">' +
        esc(dayTxt) + " until " + esc(nd.label) + " (" + esc(readableDate(nd.date) || nd.date) + ")</span>");
    }
    return parts.length ? '<div class="bill-campaign-strip">' + parts.join("") + "</div>" : "";
  }

  function billDetailsHtml(bill) {
    var c = getCampaign();
    var bc = getBillCampaign(bill.id);
    var sponsors = bc.sponsors || [];
    var hearings = bc.hearings || [];
    var committee = bc.committee || null;
    var roster = (bc.committee_key && c.committees && c.committees[bc.committee_key]) || null;
    var votes = bc.votes || [];
    var similar = bc.similar_bills || [];
    var relNews = bc.related_news || [];
    var dlInfo = getStateDeadlineInfo(bill.jurisdiction);

    var counts = [];
    if (sponsors.length) counts.push(sponsors.length + " sponsor" + (sponsors.length === 1 ? "" : "s"));
    if (committee) counts.push(roster ? "committee + roster" : "committee");
    if (hearings.length) counts.push(hearings.length + " hearing" + (hearings.length === 1 ? "" : "s"));
    if (votes.length) counts.push(votes.length + " vote" + (votes.length === 1 ? "" : "s"));
    if (similar.length) counts.push(similar.length + " similar");
    if (relNews.length) counts.push(relNews.length + " news");
    if (dlInfo) counts.push("2027 deadlines");
    if (!counts.length) counts.push("position");

    var otherMap = sponsorOtherBillsMap();
    var body = '<div class="detail-section"><h4>Position</h4>' + positionControlHtml(bill, "details") +
      '<p class="detail-muted position-hint">Keyboard on a selected bill: <kbd>1</kbd> Support · <kbd>2</kbd> Oppose · <kbd>3</kbd> Neutral · <kbd>4</kbd> Undecided · <kbd>0</kbd> Clear. Independent of triage.</p></div>';

    // 1. Hearings
    if (hearings.length) {
      body += '<div class="detail-section"><h4>Upcoming hearings &amp; calendar</h4><ul class="detail-list">';
      hearings.forEach(function (h) {
        body += "<li><strong>" + esc(readableDate(h.date) || h.date) + (h.time ? " at " + esc(h.time) : "") + "</strong>" +
          (h.committee ? " &mdash; " + esc(h.committee) : "") +
          (h.location ? " (" + esc(h.location) + ")" : "") +
          (h.description && h.description !== h.committee ? " &middot; " + esc(h.description) : "") +
          "</li>";
      });
      body += "</ul></div>";
    }

    // 2. Sponsors
    if (sponsors.length) {
      body += '<div class="detail-section"><h4>Sponsors (' + sponsors.length + ')</h4><ul class="detail-list">';
      sponsors.forEach(function (sp) {
        var meta = [sp.party, sp.chamber_role, sp.district ? "Dist. " + sp.district : ""].filter(Boolean).join(" &middot; ");
        var nameHtml = '<button type="button" class="cc-linkbtn sponsor-profile-btn" data-sponsor-modal="' + esc(sp.id || sp.name) + '" data-sponsor-bill="' + esc(bill.id) + '">' + esc(sp.name) + "</button>" +
          (sp.email ? ' <a class="contact-mini" href="mailto:' + esc(sp.email) + '" title="Email ' + esc(sp.name) + '">Email</a>' : "") +
          (sp.phone ? ' <a class="contact-mini" href="tel:' + esc(sp.phone) + '" title="Call ' + esc(sp.name) + '">' + esc(sp.phone) + '</a>' : "");
        var others = (otherMap[sp.id] || []).filter(function (ob) { return ob.bill_id !== bill.id; });
        var othersHtml = "";
        if (others.length) {
          othersHtml = '<span class="sponsor-other-bills">Other tracked animal bills: ' +
            others.slice(0, 5).map(function (ob) {
              return '<button type="button" class="jump-bill-btn" data-jump-bill="' + esc(ob.bill_id) + '">' + esc(ob.number) + "</button>";
            }).join(", ") +
            (others.length > 5 ? " +" + (others.length - 5) + " more" : "") + "</span>";
        }
        var roleCls = sp.role === "Primary" ? " is-primary" : "";
        body += '<li class="sponsor-item"><span class="sponsor-role' + roleCls + '">' + esc(sp.role || "Sponsor") + "</span> " +
          nameHtml + (meta ? " <span>(" + meta + ")</span>" : "") + " " + othersHtml + "</li>";
      });
      body += "</ul></div>";
    }

    // 3. Committee & Roster
    if (committee && committee.name) {
      body += '<div class="detail-section"><h4>Referred committee</h4>';
      body += '<p class="detail-muted"><strong>' + esc(committee.name) + "</strong>" +
        (committee.chamber ? " (" + esc(committee.chamber) + ")" : "") + "</p>";
      if (roster && roster.members && roster.members.length) {
        body += '<div class="roster-grid">';
        roster.members.forEach(function (m) {
          var cls = m.is_chair ? "roster-chip is-chair" : "roster-chip";
          var lbl = m.name + (m.party ? " (" + m.party + ")" : "") + (m.is_chair ? " — " + (m.role || "Chair") : "");
          body += '<span class="' + cls + '">' + esc(lbl) + "</span>";
        });
        body += "</div>";
      } else {
        body += '<p class="detail-muted">Committee member roster not yet published by Open States.</p>';
      }
      body += "</div>";
    }

    // 4. Session Calendar & Deadlines
    if (dlInfo) {
      var st = dlInfo.state;
      body += '<div class="detail-section"><h4>2027 Session calendar &amp; deadlines</h4><div class="deadline-grid">';
      if (st.session_start) body += '<div class="deadline-cell"><strong>Convenes</strong>' + esc(readableDate(st.session_start) || st.session_start) + "</div>";
      if (st.intro_house) body += '<div class="deadline-cell"><strong>House Intro</strong>' + esc(readableDate(st.intro_house) || st.intro_house) + "</div>";
      if (st.intro_senate) body += '<div class="deadline-cell"><strong>Senate Intro</strong>' + esc(readableDate(st.intro_senate) || st.intro_senate) + "</div>";
      if (st.crossover) body += '<div class="deadline-cell"><strong>Crossover</strong>' + esc(readableDate(st.crossover) || st.crossover) + "</div>";
      if (st.session_end) body += '<div class="deadline-cell"><strong>Adjournment</strong>' + esc(readableDate(st.session_end) || st.session_end) + "</div>";
      body += "</div>";
      var foot = [];
      if (st.notes) foot.push(st.notes);
      if (dlInfo.lastVerified) foot.push("Last verified: " + dlInfo.lastVerified);
      if (foot.length) body += '<p class="detail-muted" style="margin-top:0.35rem">' + esc(foot.join(" · ")) + "</p>";
      body += "</div>";
    }

    // 5. Roll-call votes
    if (votes.length) {
      body += '<div class="detail-section"><h4>Roll-call votes (' + votes.length + ')</h4>';
      votes.forEach(function (v) {
        var bCls = v.passed ? "is-pass" : "is-fail";
        body += '<div class="vote-card">' +
          '<span class="vote-badge ' + bCls + '">' + (v.passed ? "Passed" : "Failed") + "</span>" +
          "<strong>" + esc(readableDate(v.date) || v.date) + "</strong> &mdash; " + esc(v.desc || "Roll-call vote") +
          " (Yea " + Number(v.yea || 0) + ", Nay " + Number(v.nay || 0) +
          (v.nv ? ", NV " + Number(v.nv) : "") + (v.absent ? ", Absent " + Number(v.absent) : "") + ")";
        if (v.records && v.records.length) {
          body += '<details style="margin-top:0.3rem"><summary class="detail-muted" style="cursor:pointer">Member votes (' + v.records.length + ')</summary><div class="roster-grid">';
          v.records.forEach(function (r) {
            var vtxt = (r.vote || "").toLowerCase();
            var vc = vtxt.indexOf("yea") === 0 ? "is-yea" : (vtxt.indexOf("nay") === 0 ? "is-nay" : "is-other");
            body += '<span class="roster-chip"><span class="vote-badge ' + vc + '" style="margin-right:0.25rem">' + esc(r.vote) + "</span>" +
              esc(r.name) + (r.party ? " (" + esc(r.party) + ")" : "") + "</span>";
          });
          body += "</div></details>";
        }
        body += "</div>";
      });
      body += "</div>";
    }

    // 6. Similar bills in other states
    if (similar.length) {
      body += '<div class="detail-section"><h4>Similar bills in other states</h4><ul class="detail-list">';
      similar.forEach(function (sb) {
        body += '<li><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(sb.id) + '">' +
          esc(sb.jurisdiction) + " " + esc(sb.number) + "</button> &mdash; " + esc(sb.title) +
          ' <span class="detail-muted">(' + Math.round((sb.score || 0) * 100) + "% match)</span></li>";
      });
      body += "</ul></div>";
    }

    // 7. Related news
    if (relNews.length) {
      body += '<div class="detail-section"><h4>Related news</h4><ul class="detail-list">';
      relNews.forEach(function (rn) {
        body += '<li><a href="' + esc(rn.url) + '" target="_blank" rel="noopener">' + esc(rn.title) + " &#8599;</a>" +
          ' <span class="detail-muted">&middot; ' + esc(rn.source || "") +
          (rn.publishedDate ? " &middot; " + esc(rn.publishedDate) : "") +
          (rn.reason ? " (" + esc(rn.reason) + ")" : "") +
          (function () {
            var item = rn.id ? findNewsById(rn.id) : null;
            var feeds = item && Array.isArray(item.feedSources) ? item.feedSources : [];
            return feeds.length ? " &middot; Via " + esc(feeds.join(", ")) : "";
          })() + "</span></li>";
      });
      body += "</ul></div>";
    }

    return '<details class="bill-details"><summary><span>Campaign details</span>' +
      '<span class="bill-details-summary-meta">' + esc(counts.join(" · ")) + '</span></summary>' +
      '<div class="bill-details-body">' + body + "</div></details>";
  }

  function jumpToBill(billId) {
    var bill = findBillById(billId);
    if (!bill) return;
    var tr = getTriage(bill);
    state.triageTab = tr;
    if (!billMatchesFilters(bill)) {
      state.search = "";
      state.jurisdiction = "all";
      state.issue = "all";
      state.stance = "all";
      state.position = "all";
      state.positionTrackedOnly = false;
      state.stage = "all";
      state.discussOnly = false;
      state.flaggedOnly = false;
      syncFilterControlsToState();
    }
    setTab("bills");
    renderBills();
    setTimeout(function () {
      var el = document.getElementById(billId);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("is-jump-flash");
        setTimeout(function () { el.classList.remove("is-jump-flash"); }, 1800);
      }
    }, 60);
  }

  function renderHearings() {
    var listEl = document.getElementById("hearings-list");
    var countEl = document.getElementById("hearings-result-count");
    var tabCount = document.getElementById("hearings-count");
    var alertPill = document.getElementById("alert-status-pill");
    if (!listEl || !data) return;

    var c = getCampaign();
    if (alertPill) {
      var al = c.alerts || {};
      alertPill.textContent = "Email alerts (" + (al.recipient || "plrmoore@gmail.com") + "): " + (al.status || "ready");
    }

    var today = todayCT();
    var rows = [];
    var statesSet = {};
    (data.bills || []).forEach(function (bill) {
      var tr = getTriage(bill);
      var bc = getBillCampaign(bill.id);
      (bc.hearings || []).forEach(function (h) {
        if (h.date && h.date < today) return;
        statesSet[bill.jurisdiction] = true;
        rows.push({ bill: bill, triage: tr, hearing: h });
      });
    });

    if (tabCount) {
      tabCount.textContent = String(rows.length);
      tabCount.hidden = rows.length === 0;
    }

    var sel = document.getElementById("hearings-state");
    if (sel && sel.options.length <= 1) {
      Object.keys(statesSet).sort().forEach(function (st) {
        var opt = document.createElement("option");
        opt.value = st;
        opt.textContent = st;
        sel.appendChild(opt);
      });
    }

    var filtered = rows.filter(function (r) {
      if (hearingsFilter.pwOnly && r.triage !== "priority" && r.triage !== "watch") return false;
      if (hearingsFilter.state !== "all" && r.bill.jurisdiction !== hearingsFilter.state) return false;
      return true;
    });

    var tierRank = { priority: 0, watch: 1, inbox: 2, donttrack: 3 };
    filtered.sort(function (a, b) {
      var da = (a.hearing.date || "9999") + " " + (a.hearing.time || "99:99");
      var db = (b.hearing.date || "9999") + " " + (b.hearing.time || "99:99");
      if (da !== db) return da.localeCompare(db);
      return (tierRank[a.triage] || 9) - (tierRank[b.triage] || 9);
    });

    if (countEl) {
      countEl.textContent = filtered.length
        ? "Showing " + filtered.length + " upcoming hearing" + (filtered.length === 1 ? "" : "s") + "."
        : "No upcoming hearings scheduled yet.";
    }

    if (!filtered.length) {
      listEl.innerHTML = '<div class="hearing-card"><p class="detail-muted">No upcoming committee hearings are currently scheduled for ' +
        (hearingsFilter.pwOnly ? "Priority or Watch bills" : "tracked bills") +
        '. Most 2027 prefiled bills receive hearing dates once state sessions convene in January 2027; the daily sweep checks LegiScan calendars and Open States events automatically.</p></div>';
      return;
    }

    listEl.innerHTML = filtered.map(function (r) {
      var b = r.bill, h = r.hearing, tr = r.triage;
      var cls = "hearing-card" + (tr === "priority" ? " is-priority" : (tr === "watch" ? " is-watch" : ""));
      return '<article class="' + cls + '">' +
        '<div class="hearing-head">' +
          '<span class="hearing-date">' + esc(readableDate(h.date) || h.date) + (h.time ? " &middot; " + esc(h.time) : "") + "</span>" +
          '<div><span class="badge jurisdiction">' + esc(b.jurisdiction) + "</span> " +
          '<span class="badge triage-badge triage-badge-' + esc(tr) + '">' + esc(BILL_LABELS[tr] || tr) + "</span></div>" +
        "</div>" +
        '<p style="margin:0 0 0.25rem"><strong><button type="button" class="jump-bill-btn" data-jump-bill="' + esc(b.id) + '">' +
          esc(b.number) + "</button></strong> &mdash; " + esc(b.title) + "</p>" +
        '<p class="detail-muted">' +
          (h.committee ? "<strong>Committee:</strong> " + esc(h.committee) : "") +
          (h.location ? " &middot; <strong>Location:</strong> " + esc(h.location) : "") +
          (h.source ? " &middot; Source: " + esc(h.source) : "") +
        "</p></article>";
    }).join("");
  }

  function renderLegislators() {
    var listEl = document.getElementById("legislators-list");
    var countEl = document.getElementById("legislators-result-count");
    var tabCount = document.getElementById("legislators-count");
    if (!listEl || !data) return;

    var c = getCampaign();
    var all = c.legislators || [];
    if (tabCount) {
      tabCount.textContent = String(all.length);
      tabCount.hidden = all.length === 0;
    }

    var sel = document.getElementById("leg-state");
    if (sel && sel.options.length <= 1) {
      var stSet = {};
      all.forEach(function (l) { if (l.state) stSet[l.state] = true; });
      Object.keys(stSet).sort().forEach(function (st) {
        var opt = document.createElement("option");
        opt.value = st;
        opt.textContent = st;
        sel.appendChild(opt);
      });
    }

    var q = (legFilter.search || "").trim().toLowerCase();
    var filtered = all.filter(function (l) {
      if (legFilter.state !== "all" && l.state !== legFilter.state) return false;
      if (legFilter.party !== "all") {
        var p = (l.party || "").toUpperCase();
        if (legFilter.party === "D" && p !== "D") return false;
        if (legFilter.party === "R" && p !== "R") return false;
        if (legFilter.party === "I" && (p === "D" || p === "R" || !p)) return false;
      }
      if (legFilter.votesOnly && !(l.votes && l.votes.length)) return false;
      if (q) {
        var hay = [l.name, l.state, l.district, l.chamber_role].concat(
          (l.sponsored || []).map(function (s) { return s.number + " " + s.title; })
        ).join(" ").toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    if (countEl) {
      countEl.textContent = "Showing " + filtered.length + " of " + all.length + " legislator" + (all.length === 1 ? "" : "s") + " across tracked animal bills.";
    }

    if (!filtered.length) {
      listEl.innerHTML = '<div class="legislator-card"><p class="detail-muted">No legislators match the current filters.</p></div>';
      return;
    }

    listEl.innerHTML = filtered.slice(0, 200).map(function (l) {
      var meta = [l.state, l.party, l.chamber_role, l.district ? "Dist. " + l.district : ""].filter(Boolean).join(" · ");
      var nameHtml = l.url
        ? '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' + esc(l.name) + " &#8599;</a>"
        : esc(l.name);
      var spHtml = (l.sponsored || []).map(function (s) {
        return '<li><span class="sponsor-role' + (s.role === "Primary" ? " is-primary" : "") + '">' + esc(s.role) + "</span> " +
          '<button type="button" class="jump-bill-btn" data-jump-bill="' + esc(s.bill_id) + '">' + esc(s.number) + "</button> &mdash; " +
          esc(s.title) + "</li>";
      }).join("");
      var vtHtml = (l.votes || []).map(function (v) {
        var vtxt = (v.vote || "").toLowerCase();
        var vc = vtxt.indexOf("yea") === 0 ? "is-yea" : (vtxt.indexOf("nay") === 0 ? "is-nay" : "is-other");
        return '<li><span class="vote-badge ' + vc + '">' + esc(v.vote) + "</span> " +
          '<button type="button" class="jump-bill-btn" data-jump-bill="' + esc(v.bill_id) + '">' + esc(v.number) + "</button> " +
          esc(readableDate(v.date) || v.date) + " &mdash; " + esc(v.desc) + "</li>";
      }).join("");

      return '<article class="legislator-card">' +
        '<div class="leg-head">' +
          '<div><h3 class="leg-name">' + nameHtml + '</h3><p class="detail-muted">' + esc(meta) + "</p></div>" +
          '<div class="leg-stats">' +
            '<span class="leg-stat-pill">' + (l.sponsored ? l.sponsored.length : 0) + " sponsored</span>" +
            '<span class="leg-stat-pill">' + (l.votes ? l.votes.length : 0) + " votes</span>" +
          "</div>" +
        "</div>" +
        (spHtml ? '<div class="detail-section"><h4>Sponsored bills</h4><ul class="detail-list">' + spHtml + "</ul></div>" : "") +
        (vtHtml ? '<div class="detail-section" style="margin-top:0.45rem"><h4>Roll-call votes</h4><ul class="detail-list">' + vtHtml + "</ul></div>" : "") +
      "</article>";
    }).join("");
  }

  // ----- Bill positions (independent of triage) -----
  function normalizePosition(v) {
    var s = String(v || "").trim().toLowerCase();
    return POSITIONS.indexOf(s) !== -1 ? s : "";
  }
  function getPosition(bill) {
    var id = typeof bill === "string" ? bill : (bill && bill.id);
    return (store.bills[id] && normalizePosition(store.bills[id].position)) || "";
  }
  function supportsPositions(remote) {
    return !!(remote && remote.capabilities && remote.capabilities.positions);
  }
  function loadPendingPositions() {
    var p = readJson(PENDING_POSITIONS_KEY, {});
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  }
  function savePendingPositions(p) {
    try { localStorage.setItem(PENDING_POSITIONS_KEY, JSON.stringify(p || {})); } catch (e) { /* ignore */ }
  }
  function positionBadgeHtml(bill) {
    var p = getPosition(bill);
    return p ? '<span class="badge position-badge position-' + p + '" title="Position: ' + POSITION_LABELS[p] + '">' + POSITION_LABELS[p] + "</span>" : "";
  }
  function positionControlHtml(bill, where) {
    var p = getPosition(bill);
    var html = '<div class="position-control position-control-' + where + '" role="group" aria-label="Position on ' + esc(bill.jurisdiction + " " + bill.number) + '">' +
      '<span class="position-label">Position</span><span class="position-segments">';
    POSITIONS.forEach(function (v, i) {
      html += '<button type="button" class="position-btn position-opt-' + v + (p === v ? " is-active" : "") + '" data-bill-position="' + v + '" data-bill-id="' + esc(bill.id) + '" data-position-where="' + where + '" aria-pressed="' + (p === v) + '" title="' + POSITION_LABELS[v] + " (keyboard: " + (i + 1) + ')">' + POSITION_LABELS[v] + "</button>";
    });
    html += '<button type="button" class="position-btn position-clear" data-bill-position="" data-bill-id="' + esc(bill.id) + '" data-position-where="' + where + '" title="Clear position (keyboard: 0)" aria-label="Clear position"' + (p ? "" : " disabled") + ">Clear</button>";
    return html + "</span></div>";
  }
  function setBillPosition(bill, value) {
    if (!bill) return;
    var pos = normalizePosition(value);
    if (getPosition(bill) === pos) return;
    var open = Array.prototype.slice.call(document.querySelectorAll(".card[data-card-id]")).filter(function (c) {
      var d = c.querySelector("details.bill-details");
      return d && d.open;
    }).map(function (c) { return c.dataset.cardId; });
    var op = Object.assign({ op: "bill_position", position: pos }, billPayload(bill));
    op.timestamp = nowCT();
    op.opId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    applyOpLocally(op);
    var pending = loadPendingPositions();
    pending[bill.id] = op;
    savePendingPositions(pending);
    renderAll();
    open.forEach(function (id) {
      var c = document.getElementById(id);
      var d = c && c.querySelector("details.bill-details");
      if (d) d.open = true;
    });
    if (currentTab === "bills") {
      var active = document.getElementById(bill.id);
      if (active && kbActiveId === bill.id) active.classList.add("is-kb-active");
    }
    toast(billShortName(bill) + " → " + (pos ? POSITION_LABELS[pos] : "Position cleared"));
    if (!getActiveSyncUrl()) { updateSyncBadge("local", "Local"); return; }
    enqueueSync(async function () {
      try {
        var json = await flushPending();
        if (json && json.ok) {
          if (json.bills || json.news) applyRemoteState(json);
          updateSyncBadge("live", "Synced");
          if (renderDeferred) return;
          // Re-render only if data could affect the visible position; restore expanded details.
          var stillOpen = Array.prototype.slice.call(document.querySelectorAll(".card[data-card-id] details.bill-details[open]")).map(function (d) { return d.closest(".card").dataset.cardId; });
          renderAll();
          stillOpen.forEach(function (id) {
            var c = document.getElementById(id);
            var d = c && c.querySelector("details.bill-details");
            if (d) d.open = true;
          });
        }
      } catch (err) {
        updateSyncBadge("waiting", "Saved on this device");
      }
    });
  }
  function ccCountPositions(list) {
    var out = { support: 0, oppose: 0, neutral: 0, undecided: 0, unset: 0, total: list.length };
    list.forEach(function (b) { out[getPosition(b) || "unset"]++; });
    return out;
  }
  function ccRenderPositions() {
    var el = document.getElementById("cc-positions");
    if (!el) return;
    var c = ccCountPositions(((data && data.bills) || []).filter(function (b) {
      var t = getTriage(b); return t === "priority" || t === "watch";
    }));
    el.innerHTML = '<div class="cc-positions-title"><strong>Positions</strong><span>Priority &amp; Watch · ' + c.total + " bill" + (c.total === 1 ? "" : "s") + "</span></div>" +
      '<div class="cc-positions-items">' + POSITIONS.concat(["unset"]).map(function (p) {
        var label = p === "unset" ? "Not set" : POSITION_LABELS[p];
        return '<button type="button" class="position-count position-' + p + '" data-cc-position="' + p + '"><strong>' + c[p] + "</strong> " + label + "</button>";
      }).join("") + "</div>";
  }

  function card(bill) {
    var st = bill.stance || "Watch";
    var tr = getTriage(bill);
    var monday = isDiscussMonday(bill);
    var flagged = isFlagged(bill);
    var comp = companionBillsText(bill);
    var isKb = kbActiveId === bill.id;
    var cardClasses = ["card", "triage-is-" + tr];
    if (flagged) cardClasses.push("is-flagged");
    if (monday) cardClasses.push("is-monday");
    if (isKb) cardClasses.push("is-kb-active");

    var html = '<div class="swipe-wrap" data-bill-id="' + esc(bill.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-priority">&rarr; Priority monitoring</span><span class="swipe-hint swipe-hint-watch">Watch for movement &larr;</span></div>' +
      '<article class="' + cardClasses.join(" ") + '" id="' + esc(bill.id) + '" data-card-id="' + esc(bill.id) + '">' +
      '<div class="card-grid"><div class="card-main">';
    html += '<div class="card-top">';
    if (bulkMode) html += '<label class="bulk-cb-wrap"><input type="checkbox" class="bulk-card-cb" data-bulk-id="' + esc(bill.id) + '"' + (bulkSelected[bill.id] ? " checked" : "") + ' aria-label="Select bill"></label>';
    if (bill.jurisdiction) html += '<span class="badge jurisdiction">' + esc(bill.jurisdiction) + "</span>";
    html += '<h2 class="bill-number">' + esc(bill.number) + "</h2>";
    if (comp) html += '<span class="badge companion">Companion: ' + esc(comp) + "</span>";
    var legacyPlaceholder = st === "Watch" && (!bill.stance_note || /No Support or Oppose position has been set yet/.test(bill.stance_note));
    if (!legacyPlaceholder) html += '<span class="badge ' + esc(st.toLowerCase()) + '">' + esc(st) + "</span>";
    if (bill.stage) html += '<span class="badge stage">' + esc(bill.stage) + "</span>";
    if (bill.chamber) html += '<span class="badge chamber">' + esc(bill.chamber) + "</span>";
    if (bill.issue) html += '<span class="badge issue">' + issueDotHtml(bill.issue) + esc(bill.issue) + "</span>";
    if (tr !== "inbox") html += '<span class="badge triage-badge triage-badge-' + tr + '">' + esc(BILL_LABELS[tr]) + "</span>";
    if (monday) html += '<span class="badge monday-badge">&#128197; Discuss Monday</span>';
    html += positionBadgeHtml(bill);
    if (bill.manual_added) html += '<span class="badge manual-badge">Manually added</span>';
    var campB = getBillCampaign(bill.id);
    if (campB && campB.text_changes && campB.text_changes.length) {
      html += '<span class="badge text-changed-badge">Text changed</span>';
    }
    if (campB && campB.is_stale_priority && tr === "priority") {
      html += '<span class="badge stale-badge" title="No recorded action in ' + esc(campB.days_since_action) + ' days">Stale (' + esc(campB.days_since_action) + 'd)</span>';
    }
    if (campB && campB.governor_desk) {
      html += '<span class="badge govdesk-badge" title="' + esc(campB.governor_desk.notes || "Awaiting governor action") + '">Governor&rsquo;s desk (' + esc(campB.governor_desk.days_left) + 'd)</span>';
    }
    if (campB && campB.passage_odds) {
      var po = campB.passage_odds;
      var tip = "Passage likelihood heuristic (" + po.score + "%): " + (po.factors || []).join(" · ");
      html += '<span class="badge passage-odds-pill odds-' + esc(po.tier) + '" title="' + esc(tip) + '">Odds: ' + esc(po.tier) + ' (' + esc(po.score) + '%)</span>';
    }
    if (campB && campB.related_news && campB.related_news.length) {
      html += '<span class="badge news-hit-badge">In the news (' + campB.related_news.length + ')</span>';
    }
    if (campB && campB.similar_bills && campB.similar_bills.length) {
      var topSim = campB.similar_bills[0];
      var pct = topSim.pct || Math.round((topSim.score || 0) * 100);
      html += '<button type="button" class="badge sim-match-badge" data-jump-bill="' + esc(topSim.id) + '" title="' + esc("Model/similar bill match: " + topSim.title) + '">Similar to ' + esc(topSim.jurisdiction + " " + topSim.number) + ' (' + pct + '%)</button>';
    }
    if (campB && campB.fiscal_notes && campB.fiscal_notes.length) {
      var fn0 = campB.fiscal_notes[0];
      html += fn0.url
        ? '<a class="badge fiscal-badge" href="' + esc(fn0.url) + '" target="_blank" rel="noopener">Fiscal note &#8599;</a>'
        : '<span class="badge fiscal-badge">Fiscal note</span>';
    }
    if (campB && campB.red_flags && campB.red_flags.length) {
      html += '<button type="button" class="badge redflag-badge" data-redflag-bill="' + esc(bill.id) + '" title="Automated text flag only (not a stance)">&#9873; Flag (' + campB.red_flags.length + ')</button>';
    }
    html += "</div>";
    if (window.TrackerBatch3 && campB && campB.progress) html += window.TrackerBatch3.progressBarHtml(campB.progress);
    html += '<h3 class="title">' + esc(bill.title) + "</h3>";
    if (state.search && state.search.length >= 3 && window.TrackerBatch3) {
      var snp = window.TrackerBatch3.searchSnippet(bill.id, state.search);
      if (snp) html += '<p class="ft-snippet"><strong>Text match:</strong> ' + snp + '</p>';
    }
    html += '<p class="summary">' + esc(bill.summary) + "</p>";
    if (window.TrackerReference) html += window.TrackerReference.block(bill, "card");
    html += recentUpdateHtml(bill);
    html += '<p class="meta-line"><strong>Status:</strong> ' + esc(bill.status || "") + "</p>";
    if (bill.last_action) {
      html += '<p class="meta-line"><strong>Last action:</strong> ' + esc(bill.last_action) +
        (bill.last_action_date ? " (" + esc(bill.last_action_date) + ")" : "") + "</p>";
    }
    if (bill.official_url) {
      html += '<p class="meta-line"><a href="' + esc(bill.official_url) + '" target="_blank" rel="noopener">' +
        esc(bill.official_url_label || "Official bill page") + " &#8599;</a></p>";
    }
    if (bill.stance_note && !/No Support or Oppose position has been set yet/.test(bill.stance_note)) html += '<p class="meta-line">' + esc(bill.stance_note) + "</p>";
    html += positionControlHtml(bill, "card");
    html += campaignStripHtml(bill);
    if (campB && campB.text_changes && campB.text_changes.length) {
      html += '<div class="text-changes-box"><div class="text-changes-head"><strong>Bill text changes (' + campB.text_changes.length + ')</strong></div><ul class="text-changes-list">' +
        campB.text_changes.slice().reverse().map(function (tc) {
          var link = tc.url ? ' <a href="' + esc(tc.url) + '" target="_blank" rel="noopener">View text &#8599;</a>' : "";
          return '<li><span class="tc-label">' + esc(tc.label || "Update") + '</span>' +
            (tc.date ? ' <span class="tc-date">(' + esc(tc.date) + ')</span>' : "") +
            ': ' + esc(tc.summary || "Text version updated.") + link + "</li>";
        }).join("") + "</ul></div>";
    }
    var bTags = getBillTags(bill.id), bFu = getBillFollowup(bill.id), bPart = getBillPartners(bill.id), bOpp = getBillOpponents(bill.id);
    html += '<div class="b3-meta-row">' +
      '<label class="b3-field"><span>Tags</span><input type="text" class="b3-tags-input" data-b3-tags="' + esc(bill.id) + '" value="' + esc(bTags) + '" placeholder="tag1, tag2"></label>' +
      '<label class="b3-field b3-date-field"><span>Check back</span><input type="date" class="b3-fu-input" data-b3-followup="' + esc(bill.id) + '" value="' + esc(bFu) + '"></label>' +
      '<label class="b3-field"><span>Partners</span><input type="text" class="b3-coal-input" data-b3-partners="' + esc(bill.id) + '" value="' + esc(bPart) + '" placeholder="Allied groups"></label>' +
      '<label class="b3-field"><span>Opponents</span><input type="text" class="b3-coal-input" data-b3-opponents="' + esc(bill.id) + '" value="' + esc(bOpp) + '" placeholder="Opposing groups"></label>' +
    '</div>';
    html += billDetailsHtml(bill);
    html += notesHtml("bill", bill.id, getBillNotes(bill.id));
    html += '</div><aside class="card-rail" aria-label="Bill triage controls">';
    html += '<div><p class="rail-section-label">Triage</p><div class="triage-btn-stack triage-btn-stack-3">' +
      '<button type="button" class="triage-action-btn btn-priority' + (tr === "priority" ? " is-active" : "") + '" data-bill-triage="priority" data-bill-id="' + esc(bill.id) + '" aria-pressed="' + (tr === "priority") + '">&#10003; Priority monitoring</button>' +
      '<button type="button" class="triage-action-btn btn-watch' + (tr === "watch" ? " is-active" : "") + '" data-bill-triage="watch" data-bill-id="' + esc(bill.id) + '" aria-pressed="' + (tr === "watch") + '">&#128065; Watch for movement</button>' +
      '<button type="button" class="triage-action-btn btn-donttrack' + (tr === "donttrack" ? " is-active" : "") + '" data-bill-triage="donttrack" data-bill-id="' + esc(bill.id) + '" aria-pressed="' + (tr === "donttrack") + '" title="Reviewed, not tracking (keyboard: D)">&#10005; Don&rsquo;t track</button>' +
      (tr !== "inbox" ? '<button type="button" class="triage-action-btn btn-clear" data-bill-triage="inbox" data-bill-id="' + esc(bill.id) + '">&#8634; Back to Needs Triage</button>' : "") +
      "</div></div>";
    html += '<div class="rail-meta-controls"><div class="toggle-row">' +
      '<button type="button" class="meta-toggle-btn' + (monday ? " is-monday-on" : "") + '" data-bill-monday="' + esc(bill.id) + '" aria-pressed="' + monday + '">&#128197; ' + (monday ? "Monday &#10003;" : "Discuss Monday") + "</button>" +
      '<button type="button" class="meta-toggle-btn' + (flagged ? " is-flag-on" : "") + '" data-bill-flag="' + esc(bill.id) + '" aria-pressed="' + flagged + '">' + (flagged ? "&#9733; Important" : "&#9734; Important") + "</button>" +
      '<button type="button" class="meta-toggle-btn' + (isBillSnoozed(bill) ? " is-snooze-on" : "") + '" data-bill-snooze="' + esc(bill.id) + '">' + (isBillSnoozed(bill) ? "&#128164; Unsnooze" : "&#128164; Snooze") + "</button>" +
      '<button type="button" class="meta-toggle-btn" data-bill-brief="' + esc(bill.id) + '">&#128424; Brief</button>' +
      '<button type="button" class="meta-toggle-btn' + (compareIds.indexOf(bill.id) !== -1 ? " is-cmp-on" : "") + '" data-bill-compare="' + esc(bill.id) + '">' + (compareIds.indexOf(bill.id) !== -1 ? "&#10003; Comparing" : "+ Compare") + "</button>" +
      "</div></div>";
    html += "</aside></div></article></div>";
    return html;
  }

  function updateBillCountsAndChips() {
    var all = (data && data.bills) || [];
    var counts = { inbox: 0, priority: 0, watch: 0, all: 0, donttrack: 0 };
    var discuss = 0, flagged = 0;
    all.forEach(function (b) {
      var tr = getTriage(b);
      if (tr === "donttrack") { counts.donttrack += 1; return; }
      counts.all += 1;
      if (counts[tr] != null) counts[tr] += 1;
      if (isDiscussMonday(b)) discuss += 1;
      if (isFlagged(b)) flagged += 1;
    });
    ["inbox", "priority", "watch", "all"].forEach(function (k) {
      var el = document.querySelector('[data-triage-count="' + k + '"]');
      if (el) el.textContent = "(" + counts[k] + ")";
    });
    var bc = document.getElementById("bills-count");
    if (bc) { bc.textContent = String(counts.inbox); bc.hidden = counts.inbox === 0; }
    var ntc = document.getElementById("not-tracking-count");
    if (ntc) ntc.textContent = "(" + counts.donttrack + ")";
    var dChip = document.getElementById("discuss-chip");
    if (dChip) { dChip.innerHTML = "&#128197; Discuss Monday (" + discuss + ")"; dChip.className = "chip chip-monday" + (state.discussOnly ? " active" : ""); dChip.setAttribute("aria-pressed", String(state.discussOnly)); }
    var fChip = document.getElementById("flagged-chip");
    if (fChip) { fChip.innerHTML = (state.flaggedOnly ? "&#9733;" : "&#9734;") + " Important (" + flagged + ")"; fChip.classList.toggle("active", state.flaggedOnly); fChip.setAttribute("aria-pressed", String(state.flaggedOnly)); }
  }

  var billsDirty = false;
  var newsDirty = false;

  function renderNotTracking() {
    var ntList = document.getElementById("not-tracking-list");
    var details = document.getElementById("not-tracking");
    if (!ntList) return;
    if (details && !details.open) {
      if (ntList.firstChild) ntList.innerHTML = "";
      return;
    }
    var allBills = (data && data.bills) || [];
    var nt = sortBills(allBills.filter(function (b) { return getTriage(b) === "donttrack"; }));
    ntList.innerHTML = nt.length ? nt.map(card).join("") : '<p class="triage-hint">No bills marked Don&rsquo;t track yet.</p>';
  }

  function renderBills() {
    if (!data) return;
    updateBillCountsAndChips();
    if (currentTab !== "bills") { billsDirty = true; return; }
    billsDirty = false;
    buildIssueChart();
    var allBills = (data && data.bills) || [];
    var pool = mainBills();
    var filtered = pool.filter(function (b) {
      if (state.triageTab !== "all" && getTriage(b) !== state.triageTab) return false;
      return billMatchesFilters(b);
    });
    filtered = sortBills(filtered);
    var rc = document.getElementById("result-count");
    if (rc) rc.textContent = "Showing " + filtered.length + " of " + pool.length + " bills" + (allBills.length !== pool.length ? " (" + (allBills.length - pool.length) + " reviewed, not tracking)" : "");
    var listEl = document.getElementById("bill-list");
    if (listEl) {
      if (!filtered.length) {
        if (state.triageTab === "inbox" && !state.search && state.jurisdiction === "all" && state.issue === "all" && !state.discussOnly && !state.flaggedOnly) {
          listEl.innerHTML = '<div class="caught-up"><h3>All caught up!</h3><p>Every bill has been triaged.</p>' +
            '<div class="caught-up-actions">' +
            '<button type="button" class="btn primary" data-jump-triage="priority">View Priority Monitoring</button>' +
            '<button type="button" class="btn secondary" data-jump-triage="watch">View Watch for Movement</button>' +
            '<button type="button" class="btn secondary" data-jump-triage="all">View All Bills</button></div></div>';
        } else {
          listEl.innerHTML = '<div class="caught-up"><h3>No matching bills</h3><p>Try clearing a filter or switching lists.</p>' +
            '<div class="caught-up-actions"><button type="button" class="btn secondary" id="reset-bill-filters-btn">Reset filters</button></div></div>';
        }
      } else {
        listEl.innerHTML = filtered.map(card).join("");
      }
    }
    renderNotTracking();
    if (kbActiveId && !document.querySelector('.card[data-card-id="' + cssEscape(kbActiveId) + '"]')) kbActiveId = "";
  }

  // ----- Bill actions -----
  function findBillById(id) {
    return ((data && data.bills) || []).find(function (b) { return b.id === id; }) || null;
  }
  function billPayload(bill) {
    return {
      billId: bill.id,
      jurisdiction: bill.jurisdiction || "",
      number: bill.number || "",
      companionBills: companionBillsText(bill),
      title: bill.title || "",
      issue: bill.issue || "",
      statusLatest: billStatusLatest(bill),
      stage: bill.stage || "",
      url: bill.official_url || ""
    };
  }
  function moveBillTriage(bill, decision, withUndo) {
    if (!bill) return;
    var prev = getTriage(bill);
    if (prev === decision) return;
    pushAction(Object.assign({ op: "bill_triage", decision: decision }, billPayload(bill)));
    var msg = billShortName(bill) + " → " + BILL_LABELS[decision];
    if (withUndo) undoToast(msg, function () { moveBillTriage(bill, prev, false); });
    else toast(msg);
  }
  function updateBillMeta(bill, patch) {
    if (!bill) return;
    pushAction(Object.assign({ op: "bill_meta" }, billPayload(bill), patch));
  }

  // ----- Notes (saved as you type, synced to the sheet) -----
  function newsPayload(it) {
    return {
      articleId: it.id,
      dateAdded: todayCT(),
      title: it.title || "",
      source: it.source || "",
      publishedDate: it.publishedDate || "",
      issue: it.issue || "",
      url: it.url || ""
    };
  }
  function queueNote(kind, id, text) {
    var op;
    if (kind === "bill") {
      var b = findBillById(id);
      if (!b) return;
      if (getBillNotes(id) === text) return;
      op = Object.assign({ op: "bill_note", notes: text }, billPayload(b));
    } else {
      var it = findNewsById(id);
      if (!it) return;
      if (getNewsNotes(id) === text) return;
      op = Object.assign({ op: "news_note", notes: text }, newsPayload(it));
    }
    op.timestamp = nowCT();
    applyOpLocally(op);
    // Keep only the latest unsent note for this item.
    var list = loadPending().filter(function (p) {
      return !(p.op === op.op && ((kind === "bill" && p.billId === id) || (kind === "news" && p.articleId === id)));
    });
    list.push(op);
    savePending(list);
    if (!getActiveSyncUrl()) { updateSyncBadge("local", "Local"); return; }
    enqueueSync(async function () {
      updateSyncBadge("syncing", "Saving");
      try {
        var json = await flushPending();
        if (json && json.ok && (json.bills || json.news)) applyRemoteState(json);
        updateSyncBadge("live", "Synced");
      } catch (e) {
        updateSyncBadge("waiting", "Waiting (" + loadPending().length + ")");
      }
    });
  }
  function noteKey(ta) { return ta.dataset.notesKind + ":" + ta.dataset.notesId; }
  function scheduleNoteSave(ta) {
    var k = noteKey(ta);
    clearTimeout(noteTimers[k] && noteTimers[k].t);
    noteTimers[k] = { t: setTimeout(function () { commitNote(ta); }, 700), el: ta };
    var st = ta.parentNode.querySelector(".notes-status");
    if (st) st.textContent = "Saving…";
  }
  function commitNote(ta) {
    var k = noteKey(ta);
    if (noteTimers[k]) { clearTimeout(noteTimers[k].t); delete noteTimers[k]; }
    queueNote(ta.dataset.notesKind, ta.dataset.notesId, ta.value);
    var st = ta.parentNode && ta.parentNode.querySelector(".notes-status");
    if (st) st.textContent = "Saved";
  }
  function flushNoteTimers() {
    Object.keys(noteTimers).forEach(function (k) { if (noteTimers[k] && noteTimers[k].el) commitNote(noteTimers[k].el); });
  }
  function bindNotes(root) {
    root.addEventListener("input", function (e) {
      if (e.target && e.target.classList && e.target.classList.contains("notes-input")) scheduleNoteSave(e.target);
    });
    root.addEventListener("focusout", function (e) {
      if (e.target && e.target.classList && e.target.classList.contains("notes-input")) commitNote(e.target);
    });
  }

  // ----- News & Buzz -----
  function newsItems() { return (news && Array.isArray(news.items)) ? news.items : []; }
  function findNewsById(id) { return newsItems().find(function (it) { return it.id === id; }) || null; }
  function newsMatches(it) {
    if (newsFilter.issue !== "all" && it.issue !== newsFilter.issue) return false;
    if (newsFilter.search) {
      var q = newsFilter.search.toLowerCase();
      var alsoHay = (it.also_covered_by || []).map(function (o) { return (o.source || "") + " " + (o.title || ""); });
      var hay = [it.title, it.source, it.issue, it.summary, getNewsNotes(it.id)].concat(it.feedSources || []).concat(alsoHay).join(" ").toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  }
  function getClusterNewsState(it) {
    if (!it) return "review";
    var cids = Array.isArray(it.cluster_ids) && it.cluster_ids.length ? it.cluster_ids : [it.id];
    for (var i = 0; i < cids.length; i++) {
      if (getNewsState({ id: cids[i] }) === "saved") return "saved";
    }
    return getNewsState(it);
  }
  function newsCard(it) {
    var ns = getClusterNewsState(it);
    var isKb = kbActiveId === it.id;
    var cls = ["card", "news-card", "triage-is-" + ns];
    if (isKb) cls.push("is-kb-active");
    var html = '<div class="swipe-wrap" data-news-id="' + esc(it.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-priority">&rarr; Share</span><span class="swipe-hint swipe-hint-watch">Skip &larr;</span></div>' +
      '<article class="' + cls.join(" ") + '" id="news-' + esc(it.id) + '" data-card-id="' + esc(it.id) + '">' +
      '<div class="card-grid"><div class="card-main">';
    html += '<div class="card-top">';
    if (it.source) html += '<span class="badge jurisdiction">' + esc(it.source) + "</span>";
    if (it.type) html += '<span class="badge">' + esc(it.type) + "</span>";
    (Array.isArray(it.feedSources) ? it.feedSources : (it.feedSource ? [it.feedSource] : [])).forEach(function (feed) {
      html += '<span class="badge news-feed-badge' + (feed === "GDELT" ? " news-feed-gdelt" : "") + '" title="Discovered via ' + esc(feed) + '">Via ' + esc(feed) + "</span>";
    });
    if (it.issue) html += '<span class="badge issue">' + issueDotHtml(it.issue) + esc(it.issue) + "</span>";
    if (ns !== "review") html += '<span class="badge triage-badge triage-badge-' + (ns === "saved" ? "priority" : "watch") + '">' + esc(ns === "saved" ? "Shared" : "Skipped") + "</span>";
    html += "</div>";
    html += '<h3 class="title">' + esc(it.title) + "</h3>";
    if (it.summary) html += '<p class="summary">' + esc(it.summary) + "</p>";
    html += '<p class="meta-line"><strong>Published:</strong> ' + esc(it.publishedDate ? readableDate(it.publishedDate) : "Recent") +
      (it.url ? ' &middot; <a href="' + esc(it.url) + '" target="_blank" rel="noopener">Open article &#8599;</a>' : "") + "</p>";
    if (Array.isArray(it.also_covered_by) && it.also_covered_by.length) {
      var alsoLinks = it.also_covered_by.map(function (o) {
        return '<a href="' + esc(o.url || "#") + '" target="_blank" rel="noopener" title="' + esc(o.title || o.source || "") + '">' + esc(o.source || "Related coverage") + "</a>";
      }).join(", ");
      html += '<p class="meta-line also-covered-line"><strong>Also covered by:</strong> ' + alsoLinks + "</p>";
    }
    html += notesHtml("news", it.id, getNewsNotes(it.id));
    html += '</div><aside class="card-rail" aria-label="News triage controls">';
    html += '<div><p class="rail-section-label">Triage</p><div class="triage-btn-stack">' +
      '<button type="button" class="triage-action-btn btn-priority' + (ns === "saved" ? " is-active" : "") + '" data-news-triage="saved" data-news-id="' + esc(it.id) + '" aria-pressed="' + (ns === "saved") + '">&#10003; Share</button>' +
      '<button type="button" class="triage-action-btn btn-watch' + (ns === "skipped" ? " is-active" : "") + '" data-news-triage="skipped" data-news-id="' + esc(it.id) + '" aria-pressed="' + (ns === "skipped") + '">&#10005; Skip</button>' +
      (ns !== "review" ? '<button type="button" class="triage-action-btn btn-clear" data-news-triage="review" data-news-id="' + esc(it.id) + '">&#8634; Back to Needs Review</button>' : "") +
      "</div></div>";
    html += "</aside></div></article></div>";
    return html;
  }
  function moveNewsTriage(item, decision, withUndo) {
    if (!item) return;
    var prev = getNewsState(item);
    if (prev === decision) return;
    pushAction(Object.assign({ op: "news_triage", decision: decision }, newsPayload(item)));
    var msg = "Article → " + NEWS_LABELS[decision];
    if (withUndo) undoToast(msg, function () { moveNewsTriage(item, prev, false); });
    else toast(msg);
  }
  function renderNewsBuzz() {
    var items = newsItems().filter(function (it) { return it.is_cluster_lead !== false; });
    var counts = { review: 0, saved: 0, skipped: 0, all: items.length };
    items.forEach(function (it) {
      var s = getClusterNewsState(it);
      if (counts[s] != null) counts[s] += 1;
    });
    ["review", "saved", "skipped", "all"].forEach(function (k) {
      var el = document.querySelector('[data-news-count="' + k + '"]');
      if (el) el.textContent = "(" + counts[k] + ")";
    });
    var nc = document.getElementById("news-count");
    if (nc) { nc.textContent = String(counts.review); nc.hidden = counts.review === 0; }
    var copyBtn = document.getElementById("copy-saved-news");
    if (copyBtn) copyBtn.hidden = counts.saved === 0;
    if (currentTab !== "news") { newsDirty = true; return; }
    newsDirty = false;
    var filtered = items.filter(function (it) {
      if (newsFilter.tab !== "all" && getClusterNewsState(it) !== newsFilter.tab) return false;
      return newsMatches(it);
    });
    var rc = document.getElementById("news-result-count");
    if (rc) rc.textContent = "Showing " + filtered.length + " of " + items.length + " articles";
    var listEl = document.getElementById("news-buzz-list");
    if (!listEl) return;
    if (!filtered.length) {
      listEl.innerHTML = '<div class="caught-up"><h3>Nothing here right now</h3><p>No articles in this view.</p></div>';
      return;
    }
    listEl.innerHTML = filtered.map(newsCard).join("");
  }
  function renderChangelog() {
    var posts = (news && Array.isArray(news.posts)) ? news.posts : [];
    var cnt = document.getElementById("changelog-count");
    if (cnt) cnt.textContent = "(" + posts.length + ")";
    var el = document.getElementById("news-list");
    if (!el) return;
    el.innerHTML = posts.map(function (p) {
      return '<article class="news-post"><p class="meta-line">' + esc(p.date || "") + '</p><h3>' + esc(p.title || "") + '</h3><p>' + esc(p.summary || "") + "</p></article>";
    }).join("");
  }


  // ----- Command Center (landing dashboard) -----
  var CC_TYPES = [
    { key: "session-start", label: "Session start", color: "#15803d" },
    { key: "session-end", label: "Session end", color: "#b91c1c" },
    { key: "intro", label: "Intro / filing deadline", color: "#d97706" },
    { key: "crossover", label: "Crossover / funnel deadline", color: "#7c3aed" },
    { key: "prefile", label: "Prefile opens", color: "#0e7490" },
    { key: "hearing", label: "Hearing", color: "#1d4ed8" }
  ];
  var CC_TILES = {
    AK: [0, 0], ME: [0, 10],
    VT: [1, 9], NH: [1, 10],
    WA: [2, 0], ID: [2, 1], MT: [2, 2], ND: [2, 3], MN: [2, 4], IL: [2, 5], WI: [2, 6], MI: [2, 7], NY: [2, 8], MA: [2, 9],
    OR: [3, 0], NV: [3, 1], WY: [3, 2], SD: [3, 3], IA: [3, 4], IN: [3, 5], OH: [3, 6], PA: [3, 7], NJ: [3, 8], CT: [3, 9], RI: [3, 10],
    CA: [4, 0], UT: [4, 1], CO: [4, 2], NE: [4, 3], MO: [4, 4], KY: [4, 5], WV: [4, 6], VA: [4, 7], MD: [4, 8], DE: [4, 9],
    AZ: [5, 1], NM: [5, 2], KS: [5, 3], AR: [5, 4], TN: [5, 5], NC: [5, 6], SC: [5, 7], DC: [5, 8],
    OK: [6, 3], LA: [6, 4], MS: [6, 5], AL: [6, 6], GA: [6, 7],
    HI: [7, 0], TX: [7, 3], FL: [7, 8]
  };
  var CC_ABBR = {
    Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT",
    Delaware: "DE", Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA",
    Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI",
    Minnesota: "MN", Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH",
    "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH",
    Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD",
    Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV",
    Wisconsin: "WI", Wyoming: "WY", "District of Columbia": "DC", Federal: "US"
  };
  var ccState = { month: "", types: {}, window: 7, moversWatch: false, selected: "" };
  CC_TYPES.forEach(function (t) { ccState.types[t.key] = true; });

  function ccPad(n) { return (n < 10 ? "0" : "") + n; }
  function ccShift(iso, days) {
    var p = iso.split("-").map(Number);
    var d = new Date(p[0], p[1] - 1, p[2] + days);
    return d.getFullYear() + "-" + ccPad(d.getMonth() + 1) + "-" + ccPad(d.getDate());
  }
  function ccInWindow(iso, days, today) {
    if (!iso || iso.length < 10) return false;
    iso = iso.slice(0, 10);
    return iso >= ccShift(today, -(days - 1)) && iso <= today;
  }
  function ccBillAddedIso(b) {
    var a = b.added_at || b.auto_added_date || "";
    if (a && /^\d{4}-\d{2}-\d{2}/.test(a)) return a.slice(0, 10);
    return isoDate(b, "filed_date", "filed_date");
  }
  function ccShortDate(iso) {
    if (!iso || iso.length < 10) return iso || "";
    var p = iso.split("-");
    return (MONTH_NAMES[parseInt(p[1], 10)] || "").slice(0, 3) + " " + parseInt(p[2], 10);
  }
  function ccWeekday(iso) {
    var p = iso.split("-").map(Number);
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(p[0], p[1] - 1, p[2]).getDay()];
  }
  function ccDaysLabel(n) {
    if (n === 0) return "Today";
    if (n === 1) return "Tomorrow";
    return "in " + n + " days";
  }
  function ccSessions() {
    var sd = getCampaign().session_deadlines || {};
    return sd.states || {};
  }
  function ccInSessionList(today) {
    var out = [];
    var sts = ccSessions();
    Object.keys(sts).forEach(function (s) {
      var v = sts[s] || {};
      if (v.start_date && v.end_date && v.start_date <= today && today <= v.end_date) {
        out.push({ state: s, start: v.start_date, end: v.end_date, remaining: daysBetweenIso(today, v.end_date), notes: v.notes || "" });
      }
    });
    out.sort(function (a, b) { return (a.end || "").localeCompare(b.end || "") || a.state.localeCompare(b.state); });
    return out;
  }
  function ccEvents() {
    var ev = [];
    var sts = ccSessions();
    function add(date, type, state, label, extra) {
      if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date)) return;
      ev.push({ date: date.slice(0, 10), type: type, state: state, label: label, extra: extra || "" });
    }
    Object.keys(sts).forEach(function (s) {
      var v = sts[s] || {};
      var nm = s === "Federal" ? "Congress" : s;
      add(v.start_date, "session-start", s, nm + (s === "Federal" ? " convenes" : " session convenes"), v.notes);
      add(v.end_date, "session-end", s, nm + (s === "Federal" ? " adjourns" : " session adjourns"), v.notes);
      if (v.house_intro_deadline && v.house_intro_deadline === v.senate_intro_deadline) {
        add(v.house_intro_deadline, "intro", s, s + " bill introduction deadline (House & Senate)");
      } else {
        add(v.house_intro_deadline, "intro", s, s + " House bill introduction deadline");
        add(v.senate_intro_deadline, "intro", s, s + " Senate bill introduction deadline");
      }
      add(v.crossover_deadline, "crossover", s, s + " crossover / funnel deadline");
      add(v.prefile_date, "prefile", s, s + " prefiling opens");
    });
    var c = getCampaign();
    ((data && data.bills) || []).forEach(function (b) {
      var bc = (c.bills && c.bills[b.id]) || {};
      (bc.hearings || []).forEach(function (h) {
        if (!h.date) return;
        ev.push({
          date: h.date, type: "hearing", state: b.jurisdiction, billId: b.id, time: h.time || "",
          label: b.jurisdiction + " " + b.number + " hearing" + (h.committee ? " · " + h.committee : ""),
          extra: [h.time ? "Time: " + h.time : "", h.location ? "Location: " + h.location : "", b.title].filter(Boolean).join(" · "),
          triage: getTriage(b)
        });
      });
    });
    var order = {};
    CC_TYPES.forEach(function (t, i) { order[t.key] = i; });
    ev.sort(function (a, b) {
      return a.date.localeCompare(b.date) || (a.time || "").localeCompare(b.time || "") || order[a.type] - order[b.type] || a.label.localeCompare(b.label);
    });
    return ev;
  }
  function ccTypeInfo(key) {
    return CC_TYPES.find(function (t) { return t.key === key; }) || CC_TYPES[0];
  }
  function ccTrackedStates() {
    var set = {};
    ((data && data.bills) || []).forEach(function (b) { if (b.jurisdiction) set[b.jurisdiction] = true; });
    return set;
  }

  function ccRenderKpis() {
    var el = document.getElementById("cc-kpis");
    if (!el) return;
    var today = todayCT();
    var bills = (data && data.bills) || [];
    var newBills = bills.filter(function (b) { return ccInWindow(ccBillAddedIso(b), 7, today); });
    var inbox = bills.filter(function (b) { return getTriage(b) === "inbox"; });
    var newNews = newsItems().filter(function (it) { return ccInWindow(it.publishedDate, 7, today); });
    var prioNew = bills.filter(function (b) {
      return getTriage(b) === "priority" && ccInWindow(isoDate(b, "last_action_date_iso", "last_action_date"), 7, today);
    });
    var inSess = ccInSessionList(today);
    var tiles = [
      { key: "new-bills", value: newBills.length, label: "New bills", sub: "added in the last 7 days", tone: "blue" },
      { key: "inbox", value: inbox.length, label: "Needs Triage", sub: "bills waiting for a decision", tone: "amber" },
      { key: "news", value: newNews.length, label: "New articles", sub: "published in the last 7 days", tone: "teal" },
      { key: "priority-new", value: prioNew.length, label: "Priority bills moving", sub: "new action in the last 7 days", tone: "green" },
      { key: "in-session", value: inSess.length, label: "Legislatures in session", sub: inSess.length ? inSess.map(function (s) { return s.state; }).join(", ") : "none today", tone: "violet" }
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<button type="button" class="cc-kpi cc-kpi-' + t.tone + '" data-cc-kpi="' + t.key + '">' +
        '<span class="cc-kpi-value">' + t.value + '</span>' +
        '<span class="cc-kpi-label">' + esc(t.label) + '</span>' +
        '<span class="cc-kpi-sub">' + esc(t.sub) + '</span></button>';
    }).join("");
  }

  function ccResetBillFilters() {
    state.search = ""; state.jurisdiction = "all"; state.issue = "all"; state.stance = "all"; state.stage = "all";
    state.position = "all"; state.positionTrackedOnly = false;
    state.discussOnly = false; state.flaggedOnly = false;
  }
  function ccGoBills(triageTab, opts) {
    opts = opts || {};
    ccResetBillFilters();
    state.triageTab = triageTab;
    if (opts.jurisdiction) state.jurisdiction = opts.jurisdiction;
    if (opts.issue) state.issue = opts.issue;
    if (opts.sort) state.sort = opts.sort;
    if (opts.position) state.position = opts.position;
    if (opts.trackedOnly) state.positionTrackedOnly = true;
    updatePositionScope();
    syncFilterControlsToState();
    setTab("bills");
    renderBills();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function ccRenderCalendar() {
    var grid = document.getElementById("cc-cal-grid");
    var agenda = document.getElementById("cc-agenda");
    var legend = document.getElementById("cc-legend");
    var monthEl = document.getElementById("cc-cal-month");
    if (!grid || !agenda) return;
    var today = todayCT();
    if (!ccState.month) ccState.month = today.slice(0, 7);
    var y = parseInt(ccState.month.slice(0, 4), 10), m = parseInt(ccState.month.slice(5, 7), 10);
    if (monthEl) monthEl.textContent = MONTH_NAMES[m] + " " + y;
    var events = ccEvents();
    var monthPrefix = ccState.month;
    var monthEvents = events.filter(function (e) { return e.date.slice(0, 7) === monthPrefix; });
    if (legend) {
      legend.innerHTML = CC_TYPES.map(function (t) {
        var n = monthEvents.filter(function (e) { return e.type === t.key; }).length;
        var on = ccState.types[t.key];
        return '<button type="button" class="cc-legend-item' + (on ? "" : " is-off") + '" data-cc-type="' + t.key + '" aria-pressed="' + on + '">' +
          '<span class="cc-dot" style="background:' + t.color + '"></span>' + esc(t.label) + ' <span class="cc-legend-count">' + n + '</span></button>';
      }).join("");
    }
    var visible = monthEvents.filter(function (e) { return ccState.types[e.type]; });
    var byDay = {};
    visible.forEach(function (e) { (byDay[e.date] = byDay[e.date] || []).push(e); });
    var first = new Date(y, m - 1, 1).getDay();
    var dim = new Date(y, m, 0).getDate();
    var html = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(function (d) { return '<div class="cc-dow" role="columnheader">' + d + "</div>"; }).join("");
    for (var i = 0; i < first; i++) html += '<div class="cc-day is-blank" aria-hidden="true"></div>';
    for (var d = 1; d <= dim; d++) {
      var iso = y + "-" + ccPad(m) + "-" + ccPad(d);
      var list = byDay[iso] || [];
      var cls = "cc-day" + (iso === today ? " is-today" : "") + (list.length ? " has-events" : "");
      html += '<div class="' + cls + '" role="gridcell"' + (iso === today ? ' aria-current="date"' : "") + '><div class="cc-day-num">' + d + "</div>";
      list.slice(0, 3).forEach(function (e, k) {
        var idx = events.indexOf(e);
        html += '<button type="button" class="cc-ev cc-ev-' + e.type + '" data-cc-event="' + idx + '" title="' + esc(e.label) + '">' +
          esc(e.type === "hearing" ? (CC_ABBR[e.state] || e.state) + " hearing" : (CC_ABBR[e.state] || e.state)) + "</button>";
      });
      if (list.length > 3) html += '<button type="button" class="cc-ev-more" data-cc-day="' + iso + '">+' + (list.length - 3) + " more</button>";
      html += "</div>";
    }
    grid.innerHTML = html;

    // Agenda (mobile view, and used for "more" details)
    if (!visible.length) {
      agenda.innerHTML = '<p class="detail-muted">No events of the selected types in ' + esc(MONTH_NAMES[m] + " " + y) + ".</p>";
    } else {
      var groups = {};
      visible.forEach(function (e) { (groups[e.date] = groups[e.date] || []).push(e); });
      agenda.innerHTML = Object.keys(groups).sort().map(function (iso) {
        return '<div class="cc-agenda-day' + (iso === today ? " is-today" : "") + '" id="cc-agenda-' + iso + '"><div class="cc-agenda-date">' +
          esc(ccWeekday(iso) + ", " + ccShortDate(iso)) + (iso === today ? ' <span class="cc-today-tag">Today</span>' : "") + "</div>" +
          groups[iso].map(function (e) {
            return '<button type="button" class="cc-agenda-item" data-cc-event="' + events.indexOf(e) + '"><span class="cc-dot" style="background:' + ccTypeInfo(e.type).color + '"></span>' +
              '<span>' + esc(e.label) + (e.time ? " · " + esc(e.time) : "") + "</span></button>";
          }).join("") + "</div>";
      }).join("");
    }
    var foot = document.getElementById("cc-cal-foot");
    if (foot) {
      var sd = getCampaign().session_deadlines || {};
      var nh = events.filter(function (e) { return e.type === "hearing" && e.date >= today; }).length;
      foot.textContent = "Session dates and deadlines verified " + (sd.last_verified || "n/a") + " (" + (sd.source || "public sources") + "). " +
        nh + " upcoming hearing" + (nh === 1 ? "" : "s") + " scheduled.";
    }
    ccState._events = events;
  }

  function ccShowEvent(idx) {
    var box = document.getElementById("cc-event-detail");
    var events = ccState._events || [];
    var e = events[idx];
    if (!box || !e) return;
    var t = ccTypeInfo(e.type);
    var today = todayCT();
    var diff = daysBetweenIso(today, e.date);
    var when = diff === 0 ? "today" : (diff > 0 ? "in " + diff + " day" + (diff === 1 ? "" : "s") : Math.abs(diff) + " day" + (diff === -1 ? "" : "s") + " ago");
    var html = '<div class="cc-detail-head"><span class="cc-dot" style="background:' + t.color + '"></span><strong>' + esc(e.label) + "</strong>" +
      '<button type="button" class="cc-detail-close" data-cc-close aria-label="Close details">&times;</button></div>' +
      '<p class="cc-detail-line">' + esc(t.label) + " · " + esc(ccWeekday(e.date) + ", " + readableDate(e.date)) + " (" + esc(when) + ")</p>";
    if (e.extra) html += '<p class="cc-detail-line detail-muted">' + esc(e.extra) + "</p>";
    if (e.billId) html += '<button type="button" class="btn secondary cc-detail-btn" data-jump-bill="' + esc(e.billId) + '">Open bill</button>';
    else if (e.state) html += '<button type="button" class="btn secondary cc-detail-btn" data-cc-state="' + esc(e.state) + '">Show ' + esc(e.state === "Federal" ? "federal" : e.state) + " bills</button>";
    box.innerHTML = html;
    box.hidden = false;
  }

  function ccRenderNext() {
    var el = document.getElementById("cc-next");
    if (!el) return;
    var today = todayCT();
    var end = ccShift(today, 14);
    var events = ccEvents().filter(function (e) { return e.date >= today && e.date <= end; });
    if (!events.length) { el.innerHTML = '<p class="detail-muted">Nothing scheduled in the next 14 days.</p>'; return; }
    var tracked = ccTrackedStates();
    el.innerHTML = '<ul class="cc-list">' + events.slice(0, 40).map(function (e) {
      var diff = daysBetweenIso(today, e.date);
      var t = ccTypeInfo(e.type);
      var isTracked = !!tracked[e.state];
      var label = e.billId
        ? '<button type="button" class="jump-bill-btn" data-jump-bill="' + esc(e.billId) + '">' + esc(e.label) + "</button>"
        : '<button type="button" class="cc-linkbtn" data-cc-state="' + esc(e.state) + '">' + esc(e.label) + "</button>";
      return '<li class="cc-list-item' + (isTracked ? " is-tracked" : "") + '"><span class="cc-dot" style="background:' + t.color + '"></span>' +
        '<span class="cc-list-main">' + label + '<span class="cc-list-sub">' + esc(ccWeekday(e.date) + ", " + ccShortDate(e.date)) + (e.time ? " · " + esc(e.time) : "") + (isTracked && !e.billId ? " · tracked bills" : "") + "</span></span>" +
        '<span class="cc-count' + (diff <= 3 ? " is-soon" : "") + '">' + esc(ccDaysLabel(diff)) + "</span></li>";
    }).join("") + "</ul>" + (events.length > 40 ? '<p class="detail-muted">+' + (events.length - 40) + " more on the calendar.</p>" : "");
  }

  function ccRenderSessions() {
    var el = document.getElementById("cc-session");
    var cnt = document.getElementById("cc-session-count");
    if (!el) return;
    var today = todayCT();
    var list = ccInSessionList(today);
    if (cnt) cnt.textContent = list.length + " in session";
    if (!list.length) {
      var sts = ccSessions();
      var next = Object.keys(sts).map(function (s) { return { s: s, d: sts[s].start_date }; })
        .filter(function (x) { return x.d && x.d > today; }).sort(function (a, b) { return a.d.localeCompare(b.d); })[0];
      el.innerHTML = '<p class="detail-muted">No legislatures are in regular session today.' +
        (next ? " Next to convene: " + esc(next.s) + " on " + esc(readableDate(next.d)) + "." : "") + "</p>";
      return;
    }
    var tracked = ccTrackedStates();
    el.innerHTML = '<ul class="cc-list">' + list.map(function (s) {
      return '<li class="cc-list-item' + (tracked[s.state] ? " is-tracked" : "") + '"><span class="cc-dot" style="background:#15803d"></span>' +
        '<span class="cc-list-main"><button type="button" class="cc-linkbtn" data-cc-state="' + esc(s.state) + '">' + esc(s.state === "Federal" ? "Congress" : s.state) + "</button>" +
        '<span class="cc-list-sub">Convened ' + esc(ccShortDate(s.start)) + " · adjourns " + esc(readableDate(s.end)) + "</span></span>" +
        '<span class="cc-count">' + s.remaining + " day" + (s.remaining === 1 ? "" : "s") + " left</span></li>";
    }).join("") + "</ul>";
  }

  function ccBarChart(title, counts, total, kind) {
    var issues = ISSUE_ORDER.filter(function (i) { return counts[i]; });
    Object.keys(counts).forEach(function (i) { if (issues.indexOf(i) === -1 && counts[i]) issues.push(i); });
    issues.sort(function (a, b) { return counts[b] - counts[a]; });
    var head = '<div class="cc-chart-head"><h4>' + esc(title) + '</h4><span class="cc-card-meta">' + total + " total</span></div>";
    if (!issues.length) return '<div class="cc-chart">' + head + '<p class="detail-muted">None in this window.</p></div>';
    var max = Math.max.apply(null, issues.map(function (i) { return counts[i]; }));
    var rowH = 26, labelW = 150, barMax = 230, valW = 34;
    var w = labelW + barMax + valW, h = issues.length * rowH + 4;
    var svg = '<svg class="cc-svg" viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="' + esc(title) + '">';
    issues.forEach(function (iss, i) {
      var y = i * rowH + 4;
      var bw = Math.max(3, Math.round(counts[iss] / max * barMax));
      svg += '<g class="cc-bar-row" data-cc-' + kind + '-issue="' + esc(iss) + '" tabindex="0" role="button" aria-label="' + esc(iss + ": " + counts[iss]) + '">' +
        '<rect x="0" y="' + y + '" width="' + w + '" height="' + (rowH - 4) + '" fill="transparent"></rect>' +
        '<text x="' + (labelW - 8) + '" y="' + (y + 15) + '" text-anchor="end" class="cc-svg-label">' + esc(iss) + "</text>" +
        '<rect x="' + labelW + '" y="' + (y + 3) + '" width="' + bw + '" height="' + (rowH - 10) + '" rx="3" fill="' + issueColor(iss) + '"></rect>' +
        '<text x="' + (labelW + bw + 6) + '" y="' + (y + 15) + '" class="cc-svg-value">' + counts[iss] + "</text></g>";
    });
    svg += "</svg>";
    return '<div class="cc-chart">' + head + svg + "</div>";
  }

  function ccRenderTopics() {
    var el = document.getElementById("cc-topics");
    if (!el) return;
    var today = todayCT();
    var win = ccState.window;
    document.querySelectorAll("[data-cc-window]").forEach(function (b) {
      var on = Number(b.dataset.ccWindow) === win;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    });
    var bc = {}, bt = 0, nc = {}, nt = 0;
    ((data && data.bills) || []).forEach(function (b) {
      if (!ccInWindow(ccBillAddedIso(b), win, today)) return;
      var iss = b.issue || "Misc";
      bc[iss] = (bc[iss] || 0) + 1; bt++;
    });
    newsItems().forEach(function (it) {
      if (!ccInWindow(it.publishedDate, win, today)) return;
      var iss = it.issue || "Misc";
      nc[iss] = (nc[iss] || 0) + 1; nt++;
    });
    el.innerHTML = ccBarChart("New bills by category (last " + win + " days)", bc, bt, "bill") +
      ccBarChart("Articles by topic (last " + win + " days)", nc, nt, "news") +
      '<p class="cc-foot cc-topics-foot">New bills are counted by the date they were added to the tracker (or filed date if no added date). Click a bar to open that filtered list.</p>';
  }

  function ccShade(n, max) {
    if (!n) return "#eef2f6";
    var t = max > 1 ? Math.sqrt(n / max) : 1;
    var a = [219, 234, 254], b = [30, 64, 175];
    var c = a.map(function (v, i) { return Math.round(v + (b[i] - v) * (0.15 + 0.85 * t)); });
    return "rgb(" + c.join(",") + ")";
  }
  function ccStateCounts() {
    var out = {};
    ((data && data.bills) || []).forEach(function (b) {
      var s = b.jurisdiction || "Unknown";
      var o = out[s] || (out[s] = { total: 0, inbox: 0, priority: 0, watch: 0, donttrack: 0, pos: { support: 0, oppose: 0, neutral: 0, undecided: 0, unset: 0 } });
      o.total++;
      o[getTriage(b)]++;
      o.pos[getPosition(b) || "unset"]++;
    });
    return out;
  }
  function ccTileHtml(name, abbr, row, col, counts, max) {
    var o = counts[name] || { total: 0, inbox: 0, priority: 0, watch: 0, donttrack: 0 };
    var bg = ccShade(o.total, max);
    var dark = o.total && o.total / Math.max(max, 1) > 0.35;
    return '<button type="button" class="cc-tile' + (o.total ? " has-bills" : "") + (dark ? " is-dark" : "") + '" style="grid-row:' + (row + 1) + ";grid-column:" + (col + 1) + ";background:" + bg + '" ' +
      'data-cc-state="' + esc(name) + '" data-cc-total="' + o.total + '" data-cc-inbox="' + o.inbox + '" data-cc-priority="' + o.priority + '" data-cc-watch="' + o.watch + '" data-cc-donttrack="' + o.donttrack + '" data-cc-positions="' + esc(JSON.stringify(o.pos || { support: 0, oppose: 0, neutral: 0, undecided: 0, unset: 0 })) + '" ' +
      'aria-label="' + esc(name + ": " + o.total + " tracked bills") + '"><span class="cc-tile-abbr">' + abbr + '</span><span class="cc-tile-count">' + (o.total || "") + "</span></button>";
  }
  function ccRenderMap() {
    var el = document.getElementById("cc-map");
    if (!el) return;
    var counts = ccStateCounts();
    var max = 0;
    Object.keys(counts).forEach(function (s) { if (counts[s].total > max) max = counts[s].total; });
    var html = Object.keys(CC_TILES).map(function (ab) {
      var name = Object.keys(CC_ABBR).find(function (n) { return CC_ABBR[n] === ab; }) || ab;
      return ccTileHtml(name, ab, CC_TILES[ab][0], CC_TILES[ab][1], counts, max);
    }).join("");
    html += ccTileHtml("Federal", "US", 7, 10, counts, max).replace('class="cc-tile', 'class="cc-tile cc-tile-federal');
    if (window.TrackerFeatures && window.TrackerFeatures.renderSvgUsMap) {
      window.TrackerFeatures.renderSvgUsMap(el, counts);
    } else {
      el.innerHTML = html;
    }
    var lg = document.getElementById("cc-map-legend");
    if (lg) {
      var steps = [0, 1, Math.ceil(max / 3), Math.ceil(max * 2 / 3), max].filter(function (v, i, a) { return a.indexOf(v) === i; });
      lg.innerHTML = '<span>Fewer</span>' + steps.map(function (v) { return '<span class="cc-swatch" style="background:' + ccShade(v, max) + '" title="' + v + '"></span>'; }).join("") +
        "<span>More (" + max + ")</span>";
    }
    if (window.TrackerReference) window.TrackerReference.applyMap();
  }
  function ccMapTip(tile, show) {
    var tip = document.getElementById("cc-map-tip");
    if (!tip) return;
    if (!show || !tile) { tip.hidden = true; return; }
    var d = tile.dataset;
    tip.innerHTML = "<strong>" + esc(d.ccState) + "</strong>: " + d.ccTotal + " bill" + (d.ccTotal === "1" ? "" : "s") +
      "<br>Needs Triage " + d.ccInbox + " · Priority " + d.ccPriority + " · Watch " + d.ccWatch + " · Don&rsquo;t track " + d.ccDonttrack;
    var pc = {};
    try { pc = JSON.parse(d.ccPositions || "{}"); } catch (e) { pc = {}; }
    tip.innerHTML += '<div class="cc-tip-positions">Positions: ' + POSITIONS.concat(["unset"]).map(function (p) {
      return '<span class="badge position-badge position-' + p + '">' + (p === "unset" ? "Not set" : POSITION_LABELS[p]) + " " + Number(pc[p] || 0) + "</span>";
    }).join("") + "</div>";
    var card = tile.closest(".cc-map-card").getBoundingClientRect();
    var r = tile.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(card.width - 230, r.left - card.left + r.width / 2 - 110)) + "px";
    tip.style.top = (r.bottom - card.top + 6) + "px";
    tip.hidden = false;
  }

  function ccRenderMovers() {
    var el = document.getElementById("cc-movers");
    if (!el) return;
    var today = todayCT();
    var tiers = ccState.moversWatch ? ["priority", "watch"] : ["priority"];
    var list = ((data && data.bills) || []).filter(function (b) { return tiers.indexOf(getTriage(b)) !== -1; });
    list.sort(function (a, b) {
      var da = isoDate(a, "last_action_date_iso", "last_action_date") || "";
      var db = isoDate(b, "last_action_date_iso", "last_action_date") || "";
      // Future-dated actions (e.g., scheduled effective dates) sort after recent past actions.
      var fa = da > today ? 1 : 0, fb = db > today ? 1 : 0;
      return fa - fb || db.localeCompare(da) || billLabel(a).localeCompare(billLabel(b), undefined, { numeric: true });
    });
    if (!list.length) { el.innerHTML = '<p class="detail-muted">No ' + (ccState.moversWatch ? "Priority or Watch" : "Priority") + " bills yet.</p>"; return; }
    el.innerHTML = '<ul class="cc-movers">' + list.slice(0, 12).map(function (b) {
      var tr = getTriage(b);
      var d = isoDate(b, "last_action_date_iso", "last_action_date");
      var isNew = ccInWindow(d, 7, today);
      var cb = getBillCampaign(b.id);
      var tcs = (cb && cb.text_changes) || [];
      var latestTc = tcs.length ? tcs[tcs.length - 1] : null;
      return '<li class="cc-mover cc-mover-' + tr + '"><div class="cc-mover-top">' +
        '<span class="badge jurisdiction">' + esc(b.jurisdiction) + "</span>" +
        '<button type="button" class="jump-bill-btn cc-mover-num" data-jump-bill="' + esc(b.id) + '">' + esc(b.number) + "</button>" +
        (tr === "watch" ? '<span class="badge triage-badge triage-badge-watch">Watch</span>' : "") +
        positionBadgeHtml(b) +
        (isNew ? '<span class="cc-new-badge">New</span>' : "") +
        (latestTc ? '<span class="cc-text-badge">Text changed</span>' : "") +
        '<span class="cc-mover-date">' + esc(d ? readableDate(d) : "") + "</span></div>" +
        '<div class="cc-mover-title">' + esc(b.title) + "</div>" +
        '<div class="cc-mover-action">' + esc(b.last_action || b.status || "") + "</div>" +
        (latestTc ? '<div class="cc-mover-tc"><strong>Text change:</strong> ' + esc(latestTc.summary || latestTc.label || "") + "</div>" : "") + "</li>";
    }).join("") + "</ul>" + (list.length > 12 ? '<p class="cc-foot">Showing 12 of ' + list.length + '. <button type="button" class="cc-linkbtn" data-cc-kpi="' + (ccState.moversWatch ? "all-pw" : "priority-new") + '">Open the full list</button></p>' : "");
  }

  function ccRenderStamp() {
    var el = document.getElementById("cc-stamp");
    var meta = (data && data.meta) || {};
    var lastUpd = (data && data.updated) || meta.last_updated || "";
    var camp = getCampaign();
    if (el) {
      el.innerHTML = "<span><strong>Last updated:</strong> " + esc(lastUpd || "n/a") + "</span>" +
        "<span><strong>Last 50-state sweep:</strong> " + esc(meta.last_sweep || "n/a") + "</span>" +
        (camp.updated_ct ? "<span><strong>Campaign data:</strong> " + esc(camp.updated_ct) + "</span>" : "");
    }
    var t = document.getElementById("cc-today");
    if (t) t.textContent = "Today is " + ccWeekday(todayCT()) + ", " + readableDate(todayCT()) + " · your at-a-glance view of bills, news, sessions, and deadlines.";
  }


  function ccRenderApiUsage() {
    var el = document.getElementById("cc-api-usage");
    var upd = document.getElementById("cc-usage-updated");
    if (!el) return;
    var u = (data && data.meta && data.meta.api_usage) || null;
    if (!u) {
      el.innerHTML = '<p class="detail-muted">Usage stats appear after the next 50-state sweep.</p>';
      return;
    }
    if (upd && u.updated_ct) upd.textContent = "As of " + u.updated_ct;
    var ls = u.legiscan || {};
    var os = u.openstates || {};
    var lsUsed = Number(ls.month_used || 0);
    var lsLim = Number(ls.month_limit || 10000);
    var lsPct = Math.min(100, Math.round((lsUsed / lsLim) * 1000) / 10);
    var osUsed = Number(os.today_used || 0);
    var osLim = Number(os.daily_limit || 250);
    var osPct = Math.min(100, Math.round((osUsed / osLim) * 1000) / 10);
    var lsTone = lsPct >= 80 ? " is-warn" : "";
    var osTone = osPct >= 80 ? " is-warn" : "";
    el.innerHTML =
      '<div class="cc-usage-grid">' +
        '<div class="cc-usage-item">' +
          '<div class="cc-usage-head"><strong>LegiScan (' + esc(u.month || "this month") + ')</strong><span>' + lsUsed.toLocaleString() + ' / ' + lsLim.toLocaleString() + ' (' + lsPct + '%)</span></div>' +
          '<div class="cc-usage-bar"><div class="cc-usage-fill' + lsTone + '" style="width:' + Math.max(lsUsed ? 2 : 0, lsPct) + '%"></div></div>' +
          '<div class="cc-usage-sub">Today: ' + Number(ls.today_used || 0).toLocaleString() + ' queries' + (ls.all_time_used ? ' &middot; Tracked total: ' + Number(ls.all_time_used).toLocaleString() : '') + '</div>' +
        '</div>' +
        '<div class="cc-usage-item">' +
          '<div class="cc-usage-head"><strong>Open States (today)</strong><span>' + osUsed.toLocaleString() + ' / ' + osLim.toLocaleString() + ' (' + osPct + '%)</span></div>' +
          '<div class="cc-usage-bar"><div class="cc-usage-fill' + osTone + '" style="width:' + Math.max(osUsed ? 2 : 0, osPct) + '%"></div></div>' +
          '<div class="cc-usage-sub">Free daily cap: 250 req/day' + (os.month_used ? ' &middot; This month: ' + Number(os.month_used).toLocaleString() : '') + '</div>' +
        '</div>' +
      '</div>';
  }

  function ccRenderIcsFeeds() {
    var el = document.getElementById("cc-ics-feeds");
    if (!el) return;
    var feeds = (data && data.meta && data.meta.ics_feeds) || null;
    if (!feeds || !feeds.priority) { el.innerHTML = ""; return; }
    var rows = [
      { key: "priority", label: "Priority hearings & deadlines", spec: feeds.priority },
      { key: "watch", label: "Watch hearings", spec: feeds.watch },
      { key: "all", label: "All Priority + Watch + 50-state deadlines", spec: feeds.all }
    ].filter(function (r) { return r.spec && r.spec.url; });
    el.innerHTML =
      '<div class="cc-ics-box">' +
        '<div class="cc-ics-head"><strong>Google Calendar feeds (ICS)</strong><span class="detail-muted">Anyone with a feed URL can subscribe; contains bill/date/link only.</span></div>' +
        '<ul class="cc-ics-list">' + rows.map(function (r) {
          return '<li class="cc-ics-row"><span><strong>' + esc(r.label) + '</strong> <span class="detail-muted">(' + Number(r.spec.events || 0) + ' events)</span></span>' +
            '<span class="cc-ics-actions"><button type="button" class="btn secondary cc-ics-copy" data-copy-ics="' + esc(r.spec.url) + '">Copy URL</button> ' +
            '<a class="cc-ics-dl" href="' + esc(r.spec.path) + '" download>Download .ics</a></span></li>';
        }).join("") + '</ul>' +
      '</div>';
  }

  function ccLazy(id, fn) {
    if (window.TrackerBatch5 && window.TrackerBatch5.deferSection && window.TrackerBatch5.deferSection(id, fn)) return;
    fn();
  }

  function renderCommandCenter() {
    if (!data || !document.getElementById("panel-command")) return;
    ccRenderStamp();
    ccRenderKpis();
    ccRenderPositions();
    ccLazy("cc-cal-title", ccRenderCalendar);
    ccRenderNext();
    ccRenderSessions();
    ccLazy("cc-topics-title", ccRenderTopics);
    ccLazy("cc-map-title", ccRenderMap);
    ccRenderMovers();
    ccRenderApiUsage();
    ccRenderIcsFeeds();
    if (window.TrackerFeatures && window.TrackerFeatures.renderCommandCenterExtras) {
      window.TrackerFeatures.renderCommandCenterExtras({ data: data, getTriage: getTriage, readableDate: readableDate });
    if (window.TrackerBatch3 && window.TrackerBatch3.renderBatch3CommandCenter) {
      window.TrackerBatch3.renderBatch3CommandCenter({ data: data, news: news, getTriage: getTriage });
    }
    if (window.TrackerBatch5 && window.TrackerBatch5.renderCommandCenter) window.TrackerBatch5.renderCommandCenter();
    }
  }

  function ccShiftMonth(delta) {
    var today = todayCT();
    if (!ccState.month) ccState.month = today.slice(0, 7);
    var y = parseInt(ccState.month.slice(0, 4), 10), m = parseInt(ccState.month.slice(5, 7), 10) - 1 + delta;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    ccState.month = y + "-" + ccPad(m + 1);
    var box = document.getElementById("cc-event-detail"); if (box) box.hidden = true;
    ccRenderCalendar();
  }

  function bindCommandCenter() {
    var panel = document.getElementById("panel-command");
    if (!panel) return;
    var prev = document.getElementById("cc-cal-prev"), next = document.getElementById("cc-cal-next"), td = document.getElementById("cc-cal-today");
    if (prev) prev.addEventListener("click", function () { ccShiftMonth(-1); });
    if (next) next.addEventListener("click", function () { ccShiftMonth(1); });
    if (td) td.addEventListener("click", function () { ccState.month = todayCT().slice(0, 7); ccRenderCalendar(); });
    var mw = document.getElementById("cc-movers-watch");
    if (mw) mw.addEventListener("change", function () { ccState.moversWatch = mw.checked; ccRenderMovers(); });
    panel.addEventListener("click", function (e) {
      var t = e.target;
      var icsBtn = t.closest("[data-copy-ics]");
      if (icsBtn) {
        var u = icsBtn.dataset.copyIcs;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(u).then(function () { toast("Calendar feed URL copied"); }, function () { toast("Copy failed"); });
        } else {
          toast(u);
        }
        return;
      }
      var posBtn = t.closest("[data-cc-position]");
      if (posBtn) {
        ccGoBills("all", { position: posBtn.dataset.ccPosition, trackedOnly: true, sort: "updated-desc" });
        return;
      }
      var kpi = t.closest("[data-cc-kpi]");
      if (kpi) {
        var k = kpi.dataset.ccKpi;
        if (k === "new-bills") ccGoBills("all", { sort: "filed-desc" });
        else if (k === "inbox") ccGoBills("inbox");
        else if (k === "news") { setTab("news"); window.scrollTo({ top: 0, behavior: "smooth" }); }
        else if (k === "priority-new") ccGoBills("priority", { sort: "updated-desc" });
        else if (k === "all-pw") ccGoBills("all", { sort: "updated-desc" });
        else if (k === "in-session") { var s = document.getElementById("cc-session"); if (s) s.scrollIntoView({ behavior: "smooth", block: "center" }); }
        return;
      }
      var ty = t.closest("[data-cc-type]");
      if (ty) { var key = ty.dataset.ccType; ccState.types[key] = !ccState.types[key]; ccRenderCalendar(); return; }
      var ev = t.closest("[data-cc-event]");
      if (ev) { ccShowEvent(Number(ev.dataset.ccEvent)); return; }
      var day = t.closest("[data-cc-day]");
      if (day) {
        var a = document.getElementById("cc-agenda-" + day.dataset.ccDay);
        if (a) a.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      if (t.closest("[data-cc-close]")) { document.getElementById("cc-event-detail").hidden = true; return; }
      var win = t.closest("[data-cc-window]");
      if (win) { ccState.window = Number(win.dataset.ccWindow); ccRenderTopics(); return; }
      var bi = t.closest("[data-cc-bill-issue]");
      if (bi) { ccGoBills("all", { issue: bi.getAttribute("data-cc-bill-issue") }); return; }
      var ni = t.closest("[data-cc-news-issue]");
      if (ni) {
        newsFilter.issue = ni.getAttribute("data-cc-news-issue");
        document.querySelectorAll("#news-issue-chips .chip").forEach(function (ch) {
          var on = ch.dataset.newsIssue === newsFilter.issue;
          ch.classList.toggle("active", on); ch.setAttribute("aria-pressed", String(on));
        });
        setTab("news");
        return;
      }
      var st = t.closest("[data-cc-state]");
      if (st) {
        var name = st.dataset.ccState;
        if (st.closest("#cc-map") && window.TrackerReference && window.TrackerReference.mapClick(name)) return;
        var sel = document.getElementById("jurisdiction");
        var known = sel && Array.prototype.some.call(sel.options, function (o) { return o.value === name; });
        if (!known) { toast("No tracked bills from " + name + " yet"); return; }
        ccGoBills("all", { jurisdiction: name });
      }
    });
    panel.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var bi = e.target.closest && e.target.closest("[data-cc-bill-issue], [data-cc-news-issue]");
      if (bi) { e.preventDefault(); bi.dispatchEvent(new MouseEvent("click", { bubbles: true })); }
    });
    var map = document.getElementById("cc-map");
    if (map) {
      map.addEventListener("mouseover", function (e) { var tl = e.target.closest(".cc-tile"); if (tl) ccMapTip(tl, true); });
      map.addEventListener("mouseleave", function () { ccMapTip(null, false); });
      map.addEventListener("focusin", function (e) { var tl = e.target.closest(".cc-tile"); if (tl) ccMapTip(tl, true); });
      map.addEventListener("focusout", function () { ccMapTip(null, false); });
    }
  }

  function isEditingNotes() {
    var el = document.activeElement;
    return !!(el && el.classList && el.classList.contains("notes-input"));
  }
  var renderDeferred = false;

  // ----- Manual bill requests -----
  var MANUAL_KEY = "tracker.manualAdds.v1";
  var MANUAL_DISMISS_KEY = "tracker.manualAdds.dismissed.v1";

  function loadManualState() {
    var s = readJson(MANUAL_KEY, {});
    return { items: Array.isArray(s.items) ? s.items : [], queue: Array.isArray(s.queue) ? s.queue : [] };
  }
  function saveManualState(items, queue) {
    try { localStorage.setItem(MANUAL_KEY, JSON.stringify({ items: items, queue: queue })); } catch (e) { /* ignore */ }
  }
  function normalizeManualNumber(value, jur) {
    var s = String(value || "").trim().toUpperCase();
    var names = [
      ["HOUSE FILE", "HF"], ["SENATE FILE", "SF"], ["HOUSE BILL", jur === "Federal" ? "HR" : "HB"],
      ["SENATE BILL", jur === "Federal" ? "S" : "SB"], ["ASSEMBLY BILL", "AB"],
      ["LEGISLATIVE BILL", "LB"], ["LEGISLATIVE DOCUMENT", "LD"],
      ["HOUSE RESOLUTION", "HR"], ["SENATE RESOLUTION", "SR"]
    ];
    names.forEach(function (p) { if (s.indexOf(p[0]) === 0) s = p[1] + s.slice(p[0].length); });
    s = s.replace(/[.\s#_-]+/g, "");
    var m = s.match(/^([A-Z]{1,8})0*(\d{1,6})([A-Z]?)$/);
    if (!m) return "";
    if (jur === "Federal" && m[1] === "HR") return "H.R. " + Number(m[2]) + m[3];
    if (jur === "Federal" && m[1] === "S") return "S. " + Number(m[2]) + m[3];
    return m[1] + " " + Number(m[2]) + m[3];
  }
  function identifyManualUrl(value) {
    try {
      var u = new URL(value);
      var host = u.hostname.toLowerCase();
      var parts = decodeURIComponent(u.pathname).split("/").filter(Boolean);
      var abbr = Object.keys(CC_ABBR).reverse();
      function stateFor(ab) {
        return abbr.find(function (n) { return CC_ABBR[n] === String(ab || "").toUpperCase(); }) || "";
      }
      if (host === "congress.gov" || host.endsWith(".congress.gov")) {
        var m = u.pathname.match(/\/bill\/\d+(?:st|nd|rd|th)-congress\/([a-z-]+)\/(\d+)/i);
        var types = { "house-bill": "HR", "senate-bill": "S", "house-resolution": "HRES", "senate-resolution": "SRES",
          "house-joint-resolution": "HJRES", "senate-joint-resolution": "SJRES",
          "house-concurrent-resolution": "HCONRES", "senate-concurrent-resolution": "SCONRES" };
        return { jurisdiction: "Federal", number: m && types[m[1]] ? normalizeManualNumber(types[m[1]] + m[2], "Federal") : "" };
      }
      if ((host.endsWith("legiscan.com") || host.endsWith("openstates.org") || host.endsWith("pluralpolicy.com")) && parts.length) {
        var jur = stateFor(parts[0]);
        var idx = parts.indexOf("bill");
        if (idx < 0) idx = parts.indexOf("text");
        if (idx >= 0 && parts[idx + 1]) return { jurisdiction: jur, number: normalizeManualNumber(parts[idx + 1], jur) };
        idx = parts.indexOf("bills");
        if (idx >= 0 && parts[idx + 2]) return { jurisdiction: jur, number: normalizeManualNumber(parts[idx + 2], jur) };
        return { jurisdiction: jur, number: "" };
      }
    } catch (e) { /* invalid or incomplete URL */ }
    return { jurisdiction: "", number: "" };
  }

  async function flushManualAdds(json) {
    var s = loadManualState();
    if (!s.queue.length || !json || !json.capabilities || !json.capabilities.manualAdds) return json;
    while (true) {
      s = loadManualState();
      if (!s.queue.length) break;
      var op = s.queue[0];
      try {
        json = await postAction(op);
      } catch (err) {
        var message = String((err && err.message) || "");
        // Validation errors returned by the bridge should not block later requests.
        if (/^(Invalid|Enter a bill|Missing)/.test(message)) {
          s = loadManualState();
          s.items = s.items.map(function (it) {
            return it.requestId === op.requestId ? Object.assign({}, it, { status: "not_found", details: message }) : it;
          });
          s.queue.shift();
          saveManualState(s.items, s.queue);
          continue;
        }
        throw err;
      }
      if (!json.capabilities || !json.capabilities.manualAdds) break;
      s = loadManualState();
      s.queue = s.queue.filter(function (q) { return q.queueId !== op.queueId; });
      saveManualState(Array.isArray(json.manualAdds) ? json.manualAdds : s.items, s.queue);
    }
    return json;
  }

  function manualRequests() {
    var s = loadManualState();
    var map = {};
    s.items.forEach(function (it) { map[it.requestId] = Object.assign({}, it); });
    s.queue.forEach(function (q) {
      if (q.op === "manual_add" && !map[q.requestId]) map[q.requestId] = Object.assign({}, q, { status: "pending" });
      if (map[q.requestId]) {
        map[q.requestId].unsent = true;
        if (q.op === "manual_add_retry") map[q.requestId].status = "pending";
      }
    });
    return Object.keys(map).map(function (k) { return map[k]; });
  }

  function renderManualAdds() {
    var dismissed = readJson(MANUAL_DISMISS_KEY, []);
    var list = manualRequests().filter(function (r) { return dismissed.indexOf(r.requestId + ":" + r.status) === -1; }).reverse();
    var html = list.slice(0, 10).map(function (r) {
      var bill = r.billId ? findBillById(r.billId) : null;
      var label = [r.jurisdiction, r.number].filter(Boolean).join(" ") || r.url || "Bill";
      var status = r.status || "pending";
      var badge = status === "done" ? (bill ? "Added" : "Found · awaiting publication") :
        status === "not_found" ? "Not found" : "Pending lookup";
      var detail = r.details || "";
      if (status === "pending") {
        detail = r.unsent
          ? "Saved on this device. It will be sent to the sheet when the updated sync is available."
          : (detail || "The tracker will look up this bill during its next 50-state sweep (twice daily).");
      }
      return '<div class="manual-request manual-request-' + esc(status) + '" data-manual-request="' + esc(r.requestId) + '">' +
        '<div class="manual-request-top"><strong class="manual-request-name">' + esc(label) + '</strong>' +
        '<span class="badge manual-status">' + esc(badge) + '</span></div>' +
        '<div class="manual-request-meta">' + esc(BILL_LABELS[r.triage] || "Watch for movement") +
        (r.position ? ' <span class="badge position-badge position-' + esc(normalizePosition(r.position)) + '">' + esc(POSITION_LABELS[normalizePosition(r.position)]) + "</span>" : "") +
        (r.notes ? " · " + esc(r.notes) : "") + "</div>" +
        (detail ? '<p class="manual-request-detail">' + esc(detail) + "</p>" : "") +
        '<div class="manual-request-actions">' +
        (bill ? '<button type="button" class="cc-linkbtn" data-jump-bill="' + esc(bill.id) + '">Open bill</button>' : "") +
        (status === "not_found" ? '<button type="button" class="cc-linkbtn" data-manual-retry="' + esc(r.requestId) + '">Retry lookup</button>' : "") +
        (status !== "pending" ? '<button type="button" class="cc-linkbtn" data-manual-dismiss="' + esc(r.requestId + ":" + status) + '">Dismiss</button>' : "") +
        "</div></div>";
    }).join("");
    document.querySelectorAll(".manual-requests").forEach(function (el) {
      el.innerHTML = html;
      el.hidden = !html;
    });
  }

  function queueManual(op) {
    op.queueId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    var s = loadManualState();
    s.queue.push(op);
    if (op.op === "manual_add") s.items.push(Object.assign({}, op, { status: "pending" }));
    saveManualState(s.items, s.queue);
    renderManualAdds();
    if (getActiveSyncUrl()) pullFromGoogle(true);
  }

  function bindManualAdds() {
    var dialog = document.getElementById("add-bill-dialog");
    var form = document.getElementById("add-bill-form");
    if (!dialog || !form) return;
    var jur = document.getElementById("add-bill-state");
    var num = document.getElementById("add-bill-number");
    var url = document.getElementById("add-bill-url");
    var err = document.getElementById("add-bill-error");
    var states = Object.keys(CC_ABBR).filter(function (n) { return n !== "Federal"; }).sort();
    jur.innerHTML = '<option value="">From the URL / select a state</option><option value="Federal">Federal</option>' +
      states.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + "</option>"; }).join("");

    document.querySelectorAll("[data-add-bill]").forEach(function (b) {
      b.addEventListener("click", function () {
        form.reset();
        err.textContent = "";
        dialog.showModal();
        jur.focus();
      });
    });
    document.getElementById("add-bill-cancel").addEventListener("click", function () { dialog.close(); });
    function applyUrl() {
      var info = identifyManualUrl(url.value.trim());
      if (info.jurisdiction && !jur.value) jur.value = info.jurisdiction;
      if (info.number && !num.value.trim()) num.value = info.number;
    }
    url.addEventListener("input", applyUrl);
    url.addEventListener("change", applyUrl);
    num.addEventListener("blur", function () {
      var n = normalizeManualNumber(num.value, jur.value);
      if (n) num.value = n;
    });
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      err.textContent = "";
      applyUrl();
      var raw = num.value.trim(), link = url.value.trim();
      var number = normalizeManualNumber(raw, jur.value);
      if (!raw && !link) { err.textContent = "Enter a bill number or paste a bill URL."; return; }
      if (raw && !number) { err.textContent = "Enter a bill number such as HF 12 or HB 12."; return; }
      if (link) {
        try {
          var parsed = new URL(link);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("protocol");
        } catch (ex) { err.textContent = "Paste a valid http or https bill URL."; return; }
      }
      var identified = link ? identifyManualUrl(link) : { jurisdiction: "", number: "" };
      if (identified.jurisdiction && jur.value && identified.jurisdiction !== jur.value) {
        err.textContent = "The selected jurisdiction does not match the pasted URL."; return;
      }
      var compact = function (n) { return String(n || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); };
      if (number && identified.number && compact(number) !== compact(identified.number)) {
        err.textContent = "The bill number does not match the pasted URL."; return;
      }
      if (number && !jur.value) { err.textContent = "Select the state or Federal for this bill."; return; }
      var duplicate = manualRequests().some(function (r) {
        return r.status === "pending" && (
          (number && r.jurisdiction === jur.value && compact(r.number) === compact(number)) ||
          (link && r.url === link));
      });
      if (duplicate) { err.textContent = "This bill is already waiting for lookup."; return; }
      queueManual({
        op: "manual_add",
        requestId: "ma-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10),
        requestedAt: nowCT(),
        jurisdiction: jur.value,
        number: number,
        url: link,
        triage: document.getElementById("add-bill-triage").value === "priority" ? "priority" : "watch",
        position: normalizePosition(document.getElementById("add-bill-position").value),
        notes: document.getElementById("add-bill-notes").value.trim()
      });
      dialog.close();
      toast("Bill added to the lookup queue");
    });
    document.querySelectorAll(".manual-requests").forEach(function (el) {
      el.addEventListener("click", function (e) {
        var retry = e.target.closest("[data-manual-retry]");
        var dismiss = e.target.closest("[data-manual-dismiss]");
        if (retry) queueManual({ op: "manual_add_retry", requestId: retry.dataset.manualRetry });
        if (dismiss) {
          var d = readJson(MANUAL_DISMISS_KEY, []);
          d.push(dismiss.dataset.manualDismiss);
          try { localStorage.setItem(MANUAL_DISMISS_KEY, JSON.stringify(d.slice(-200))); } catch (ex) { /* ignore */ }
          renderManualAdds();
        }
      });
    });
    renderManualAdds();
  }


  var exportSyncPromise = null;
  window.TrackerBatch5Ctx = {
    getData: function () { return data; },
    getNews: function () { return news; },
    getNewsStore: function () { return store.news; },
    getTriage: function (b) { return getTriage(b); },
    triageLabel: function (t) { return BILL_LABELS[t] || t; },
    getPosition: function (b) { return getPosition(b); },
    getNotes: function (id) { return getBillNotes(id); },
    getRecord: function (id) { return store.bills[id] || {}; },
    getExportFields: function (b) {
      var rec = store.bills[b.id] || {};
      var notes = getBillNotes(b.id);
      Object.keys(noteTimers).forEach(function (k) {
        var el = noteTimers[k] && noteTimers[k].el;
        if (el && el.dataset.notesKind === "bill" && el.dataset.notesId === b.id) notes = el.value;
      });
      return {
        triage: getTriage(b),
        position: getPosition(b),
        notes: notes,
        tags: getBillTags(b.id),
        followup: getBillFollowup(b.id),
        partners: getBillPartners(b.id),
        opponents: getBillOpponents(b.id),
        discussMonday: isDiscussMonday(b),
        important: isFlagged(b),
        snoozed: rec.snoozed || getSnoozeToken(b) || ""
      };
    },
    prepareExport: function () {
      if (!exportSyncPromise) {
        exportSyncPromise = (async function () {
      if (!getActiveSyncUrl()) return { synced: false, local: true };
      var timer;
      var timeout = new Promise(function (resolve) { timer = setTimeout(function () { resolve("timeout"); }, 20000); });
      try {
        var sync = (async function () {
          await syncChain.catch(function () {});
          await pullFromGoogle(true);
          await syncChain.catch(function () {});
        })();
        var result = await Promise.race([sync, timeout]);
        var badge = document.getElementById("sync-status-text");
        return { synced: result !== "timeout" && !!badge && badge.textContent === "Synced", timeout: result === "timeout" };
      } catch (e) {
        return { synced: false };
      } finally {
        clearTimeout(timer);
      }

        })().then(function (res) { exportSyncPromise = null; return res; }, function (err) { exportSyncPromise = null; throw err; });
      }
      return exportSyncPromise;
    },
    getSyncedAt: function () { return store.syncedAt || ""; },
    todayCT: function () { return todayCT(); },
    readableDate: function (d) { return readableDate(d); },
    toast: function (m) { toast(m); },
    syncConfig: function () { return { url: getActiveSyncUrl(), token: syncToken }; },
    getView: function () {
      return { search: state.search, jurisdiction: state.jurisdiction, issue: state.issue, stage: state.stage, position: state.position,
        sort: state.sort, triageTab: state.triageTab, tagFilter: state.tagFilter, coalitionFilter: state.coalitionFilter,
        discussOnly: state.discussOnly, flaggedOnly: state.flaggedOnly, special: state.special || "" };
    },
    applyView: function (v) {
      v = v || {};
      state.search = v.reset ? "" : (v.search || "");
      state.jurisdiction = v.reset ? "all" : (v.jurisdiction || "all");
      state.issue = v.reset ? "all" : (v.issue || "all");
      state.stage = v.reset ? "all" : (v.stage || "all");
      state.position = v.reset ? "all" : (v.position || "all");
      state.sort = v.reset ? "updated-desc" : (v.sort || "updated-desc");
      state.tagFilter = v.reset ? "" : (v.tagFilter || "");
      state.coalitionFilter = v.reset ? "" : (v.coalitionFilter || "");
      state.discussOnly = v.reset ? false : !!v.discussOnly;
      state.flaggedOnly = v.reset ? false : !!v.flaggedOnly;
      state.special = v.reset ? "" : (v.special || "");
      if (v.triageTab && !v.reset) state.triageTab = v.triageTab;
      else if (state.special || v.reset) state.triageTab = v.reset ? "inbox" : "all";
      var s = document.getElementById("search"); if (s) s.value = state.search;
      var j = document.getElementById("jurisdiction"); if (j) j.value = state.jurisdiction;
      var so = document.getElementById("sort"); if (so) so.value = state.sort;
      var tf = document.getElementById("tag-filter"); if (tf) tf.value = state.tagFilter;
      var cf = document.getElementById("coalition-filter"); if (cf) cf.value = state.coalitionFilter;
      document.querySelectorAll("#triage-tabs .triage-tab").forEach(function (t) {
        var on = t.dataset.triageTab === state.triageTab;
        t.classList.toggle("active", on); t.setAttribute("aria-pressed", String(on));
      });
      syncFilterControlsToState();
      renderBills();
    }
  };

  function renderAll() {
    if (isEditingNotes()) { renderDeferred = true; return; }
    renderDeferred = false;
    renderManualAdds();
    renderBills();
    renderHearings();
    renderLegislators();
    renderNewsBuzz();
    if (currentTab === "command") renderCommandCenter();
  }

  // ----- Tabs & routing -----
  function setTab(tab) {
    var ALL_TABS = ["command", "bills", "hearings", "legislators", "news"];
    if (ALL_TABS.indexOf(tab) === -1) tab = "command";
    currentTab = tab;
    ALL_TABS.forEach(function (t) {
      var a = document.getElementById("tab-" + t);
      var p = document.getElementById("panel-" + t);
      if (a) {
        a.classList.toggle("active", t === tab);
        a.setAttribute("aria-selected", String(t === tab));
        a.tabIndex = t === tab ? 0 : -1;
      }
      if (p) p.hidden = t !== tab;
    });
    if (location.hash !== "#" + tab) {
      try { history.replaceState(null, "", "#" + tab); } catch (e) { /* ignore */ }
    }
    if (tab === "bills" && billsDirty) renderBills();
    if (tab === "command") renderCommandCenter();
    if (tab === "hearings") renderHearings();
    if (tab === "legislators") renderLegislators();
    if (tab === "news") {
      if (newsDirty) renderNewsBuzz();
      var changelog = document.getElementById("news-list");
      if (changelog && !changelog.dataset.rendered) {
        renderChangelog();
        changelog.dataset.rendered = "1";
      }
    }
  }
  function syncFilterControlsToState() {
    var s = document.getElementById("search"); if (s) s.value = state.search;
    var j = document.getElementById("jurisdiction"); if (j) j.value = state.jurisdiction;
    var so = document.getElementById("sort"); if (so) so.value = state.sort;
    document.querySelectorAll("#issue-chips .chip").forEach(function (c) {
      var on = c.dataset.issue === state.issue;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll("#stance-chips .chip").forEach(function (c) {
      var on = c.dataset.stance === state.stance;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll("#position-chips .chip").forEach(function (c) {
      var on = c.dataset.positionFilter === state.position;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    updatePositionScope();
    document.querySelectorAll("#stage-chips .chip").forEach(function (c) {
      var on = c.dataset.stage === state.stage;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    document.querySelectorAll("#triage-tabs .triage-tab").forEach(function (t) {
      var on = t.dataset.triageTab === state.triageTab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-pressed", String(on));
    });
  }

  function updatePositionScope() {
    var el = document.getElementById("position-scope");
    if (el) el.hidden = !state.positionTrackedOnly;
  }

  // ----- Swipe (touch / pen): right, left, and up for Don't track on bills -----
  function bindSwipeContainer(listId, idAttr, onRight, onLeft, onUp) {
    var list = document.getElementById(listId);
    if (!list) return;
    var swipe = null;
    function ignore(el) {
      return !!(el && el.closest("button, a, input, textarea, select, label, summary, form, .position-control"));
    }
    list.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" || e.button !== 0 || ignore(e.target)) return;
      var wrap = e.target.closest(".swipe-wrap");
      if (!wrap) return;
      swipe = { wrap: wrap, card: wrap.querySelector(".card"), id: wrap.getAttribute(idAttr), x0: e.clientX, y0: e.clientY, dx: 0, dy: 0, axis: "" };
    });
    list.addEventListener("pointermove", function (e) {
      if (!swipe) return;
      var dx = e.clientX - swipe.x0;
      var dy = e.clientY - swipe.y0;
      if (!swipe.axis) {
        if (Math.abs(dx) < 14 && Math.abs(dy) < 14) return;
        if (Math.abs(dx) > Math.abs(dy)) swipe.axis = "x";
        else if (onUp && dy < 0) swipe.axis = "up";
        else swipe.axis = "y";
      }
      if (swipe.axis === "x") {
        swipe.dx = dx;
        swipe.card.style.transition = "none";
        swipe.card.style.transform = "translateX(" + dx + "px)";
        swipe.wrap.classList.toggle("swiping-right", dx > 20);
        swipe.wrap.classList.toggle("swiping-left", dx < -20);
      } else if (swipe.axis === "up") {
        swipe.dy = dy;
        swipe.card.style.transition = "none";
        swipe.card.style.transform = "translateY(" + Math.min(0, dy) + "px)";
        swipe.wrap.classList.toggle("swiping-up", dy < -20);
      }
    });
    function finishSwipe(cancelled) {
      if (!swipe) return;
      var s = swipe;
      swipe = null;
      s.card.style.transition = "";
      s.card.style.transform = "";
      s.wrap.classList.remove("swiping-right", "swiping-left", "swiping-up");
      if (cancelled) return;
      if (s.axis === "x") {
        var thresh = Math.max(80, s.wrap.offsetWidth * 0.25);
        if (Math.abs(s.dx) < thresh) return;
        if (s.dx > 0) onRight(s.id);
        else onLeft(s.id);
      } else if (s.axis === "up" && onUp) {
        if (s.dy > -90) return;
        onUp(s.id);
      }
    }
    list.addEventListener("pointerup", function () { finishSwipe(false); });
    list.addEventListener("pointercancel", function () { finishSwipe(true); });
  }

  // ----- Toast -----
  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById("toast");
    if (!el) return;
    clearTimeout(toastTimer);
    el.innerHTML = "<span>" + esc(msg) + "</span>";
    el.classList.add("show");
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 3200);
  }
  function undoToast(msg, onUndo) {
    var el = document.getElementById("toast");
    if (!el) return;
    clearTimeout(toastTimer);
    el.innerHTML = '<span>' + esc(msg) + '</span><button type="button" class="toast-undo">Undo</button>';
    el.classList.add("show");
    var btn = el.querySelector(".toast-undo");
    if (btn) {
      btn.addEventListener("click", function () {
        clearTimeout(toastTimer);
        el.classList.remove("show");
        onUndo();
      }, { once: true });
    }
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 5500);
  }

  // ----- Events -----
  function bindBillActions(listEl) {
    listEl.addEventListener("click", function (e) {
      var cardEl = e.target.closest(".card[data-card-id]");
      if (cardEl) kbActiveId = cardEl.dataset.cardId;
      var jumpBtn = e.target.closest("[data-jump-triage]");
      if (jumpBtn) {
        state.triageTab = jumpBtn.dataset.jumpTriage;
        syncFilterControlsToState();
        renderBills();
        return;
      }
      if (e.target.id === "reset-bill-filters-btn") {
        state.search = ""; state.jurisdiction = "all"; state.issue = "all";
        state.discussOnly = false; state.flaggedOnly = false;
        state.stance = "all"; state.position = "all"; state.positionTrackedOnly = false; state.stage = "all"; state.triageTab = "all"; updatePositionScope();
        syncFilterControlsToState(); renderBills(); return;
      }
      var pBtn = e.target.closest("[data-bill-position]");
      if (pBtn) {
        var pId = pBtn.dataset.billId, pWhere = pBtn.dataset.positionWhere, pVal = pBtn.dataset.billPosition;
        kbActiveId = pId;
        setBillPosition(findBillById(pId), pVal);
        var pCard = document.getElementById(pId);
        if (pCard) {
          var restore = Array.prototype.slice.call(pCard.querySelectorAll("[data-bill-position]")).find(function (x) {
            return x.dataset.positionWhere === pWhere && x.dataset.billPosition === pVal;
          });
          if (restore && !restore.disabled) restore.focus({ preventScroll: true });
        }
        return;
      }
      var tBtn = e.target.closest("[data-bill-triage]");
      if (tBtn) { moveBillTriage(findBillById(tBtn.dataset.billId), tBtn.dataset.billTriage, true); return; }
      var mBtn = e.target.closest("[data-bill-monday]");
      if (mBtn) {
        var bm = findBillById(mBtn.dataset.billMonday);
        var on = !isDiscussMonday(bm);
        updateBillMeta(bm, { discussMonday: on });
        toast(on ? "Marked Discuss Monday" : "Removed Discuss Monday");
        return;
      }
      var fBtn = e.target.closest("[data-bill-flag]");
      if (fBtn) {
        var bf = findBillById(fBtn.dataset.billFlag);
        var fon = !isFlagged(bf);
        updateBillMeta(bf, { important: fon });
        toast(fon ? "Marked Important" : "Removed Important flag");
      }
    });
    bindNotes(listEl);
  }

  function bindEvents() {
    bindManualAdds();
    document.getElementById("sync-status-btn").addEventListener("click", function () { pullFromGoogle(false); });
    document.getElementById("lock-btn").addEventListener("click", lockNow);
    document.querySelectorAll(".site-tabs .tab").forEach(function (a) {
      a.addEventListener("click", function (e) {
        e.preventDefault();
        setTab(a.getAttribute("href").replace("#", ""));
      });
    });
    document.getElementById("issue-chart").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-chart-issue]");
      if (!btn) return;
      var iss = btn.dataset.chartIssue;
      state.issue = (state.issue === iss) ? "all" : iss;
      syncFilterControlsToState();
      renderBills();
    });
    document.getElementById("search").addEventListener("input", function (e) { state.search = e.target.value.trim(); renderBills(); });
    document.getElementById("jurisdiction").addEventListener("change", function (e) { state.jurisdiction = e.target.value; renderBills(); });
    document.getElementById("sort").addEventListener("change", function (e) { state.sort = e.target.value; renderBills(); });
    document.getElementById("issue-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-issue]"); if (!c) return;
      state.issue = c.dataset.issue; syncFilterControlsToState(); renderBills();
    });
    document.getElementById("position-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-position-filter]"); if (!c) return;
      state.position = c.dataset.positionFilter; syncFilterControlsToState(); renderBills();
    });
    document.getElementById("position-scope-clear").addEventListener("click", function () {
      state.positionTrackedOnly = false; updatePositionScope(); renderBills();
    });
    document.getElementById("stance-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-stance]"); if (!c) return;
      state.stance = c.dataset.stance; syncFilterControlsToState(); renderBills();
    });
    document.getElementById("stage-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-stage]"); if (!c) return;
      state.stage = c.dataset.stage; syncFilterControlsToState(); renderBills();
    });
    function widenIfNeeded() {
      if (state.triageTab === "inbox") { state.triageTab = "all"; syncFilterControlsToState(); }
    }
    document.getElementById("discuss-chip").addEventListener("click", function () {
      state.discussOnly = !state.discussOnly;
      if (state.discussOnly) widenIfNeeded();
      renderBills();
    });
    document.getElementById("flagged-chip").addEventListener("click", function () {
      state.flaggedOnly = !state.flaggedOnly;
      if (state.flaggedOnly) widenIfNeeded();
      renderBills();
    });
    document.getElementById("triage-tabs").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-triage-tab]"); if (!btn) return;
      state.triageTab = btn.dataset.triageTab;
      state.positionTrackedOnly = false;
      syncFilterControlsToState();
      renderBills();
    });

    bindBillActions(document.getElementById("bill-list"));
    bindBillActions(document.getElementById("not-tracking-list"));
    var notTracking = document.getElementById("not-tracking");
    if (notTracking) notTracking.addEventListener("toggle", function () {
      if (currentTab === "bills") renderNotTracking();
    });

    // News
    document.getElementById("news-search").addEventListener("input", function (e) { newsFilter.search = e.target.value.trim(); renderNewsBuzz(); });
    document.getElementById("news-issue-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-news-issue]"); if (!c) return;
      newsFilter.issue = c.dataset.newsIssue;
      document.querySelectorAll("#news-issue-chips .chip").forEach(function (ch) {
        var on = ch.dataset.newsIssue === newsFilter.issue;
        ch.classList.toggle("active", on); ch.setAttribute("aria-pressed", String(on));
      });
      renderNewsBuzz();
    });
    document.getElementById("news-triage-tabs").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-news-tab]"); if (!btn) return;
      newsFilter.tab = btn.dataset.newsTab;
      document.querySelectorAll("#news-triage-tabs .triage-tab").forEach(function (t) {
        var on = t.dataset.newsTab === newsFilter.tab;
        t.classList.toggle("active", on); t.setAttribute("aria-pressed", String(on));
      });
      renderNewsBuzz();
    });
    var newsListEl = document.getElementById("news-buzz-list");
    newsListEl.addEventListener("click", function (e) {
      var cardEl = e.target.closest(".card[data-card-id]");
      if (cardEl) kbActiveId = cardEl.dataset.cardId;
      var btn = e.target.closest("[data-news-triage]");
      if (!btn) return;
      moveNewsTriage(findNewsById(btn.dataset.newsId), btn.dataset.newsTriage, true);
    });
    bindNotes(newsListEl);
    document.getElementById("copy-saved-news").addEventListener("click", function () {
      var saved = newsItems().filter(function (it) { return getNewsState(it) === "saved"; });
      var lines = saved.map(function (it) { return "- " + it.title + " (" + (it.source || "News") + ") — " + (it.url || ""); });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lines.join("\n")).then(function () { toast("Copied " + saved.length + " articles to clipboard"); });
      }
    });

    // Swipes
    bindSwipeContainer("bill-list", "data-bill-id",
      function (id) { moveBillTriage(findBillById(id), "priority", true); },
      function (id) { moveBillTriage(findBillById(id), "watch", true); },
      function (id) { moveBillTriage(findBillById(id), "donttrack", true); }
    );
    bindSwipeContainer("news-buzz-list", "data-news-id",
      function (id) { moveNewsTriage(findNewsById(id), "saved", true); },
      function (id) { moveNewsTriage(findNewsById(id), "skipped", true); }
    );

    // Global click handlers for Brief, Snooze, Compare, Sponsor Profile, Snoozed chip
        function updateBulkBar() {
      var bar = document.getElementById("bulk-action-bar");
      var cnt = Object.keys(bulkSelected).filter(function (k) { return bulkSelected[k]; }).length;
      if (bar) bar.hidden = !bulkMode || cnt === 0;
      var cEl = document.getElementById("bulk-selected-count");
      if (cEl) cEl.textContent = cnt + " selected";
    }
    window.TrackerBriefToDrive = function (payload) {
      var cfg = syncConfig();
      if (!cfg.url) return Promise.resolve({ ok: false, error: "Sync URL not configured" });
      var body = Object.assign({ op: "create_brief_doc", token: cfg.token || "" }, payload);
      return fetch(cfg.url, { method: "POST", body: JSON.stringify(body) })
        .then(function (r) { return r.json(); })
        .catch(function (err) { return { ok: false, error: String(err) }; });
    };
    var tagF = document.getElementById("tag-filter");
    if (tagF) tagF.addEventListener("input", function (e) { state.tagFilter = e.target.value.trim(); renderBills(); });
    var coalF = document.getElementById("coalition-filter");
    if (coalF) coalF.addEventListener("input", function (e) { state.coalitionFilter = e.target.value.trim(); renderBills(); });
    document.addEventListener("change", function (e) {
      var t = e.target;
      if (t.matches(".bulk-card-cb")) {
        bulkSelected[t.dataset.bulkId] = !!t.checked;
        updateBulkBar();
        return;
      }
      if (t.matches("[data-b3-tags]")) {
        var bid = t.dataset.b3Tags, b = findBillById(bid);
        if (!b) return;
        var op = Object.assign({ op: "bill_tags", tags: t.value.trim(), timestamp: nowCT() }, billPayload(b));
        applyOpLocally(op); enqueueOp(op); toast("Tags saved");
        return;
      }
      if (t.matches("[data-b3-followup]")) {
        var bid2 = t.dataset.b3Followup, b2 = findBillById(bid2);
        if (!b2) return;
        var op2 = Object.assign({ op: "bill_followup", followup: t.value, timestamp: nowCT() }, billPayload(b2));
        applyOpLocally(op2); enqueueOp(op2); toast(t.value ? "Follow-up set for " + t.value : "Follow-up cleared");
        return;
      }
      if (t.matches("[data-b3-partners], [data-b3-opponents]")) {
        var bid3 = t.dataset.b3Partners || t.dataset.b3Opponents, b3 = findBillById(bid3);
        if (!b3) return;
        var card = t.closest("article");
        var pVal = card && card.querySelector("[data-b3-partners]") ? card.querySelector("[data-b3-partners]").value.trim() : getBillPartners(bid3);
        var oVal = card && card.querySelector("[data-b3-opponents]") ? card.querySelector("[data-b3-opponents]").value.trim() : getBillOpponents(bid3);
        var op3 = Object.assign({ op: "bill_coalition", partners: pVal, opponents: oVal, timestamp: nowCT() }, billPayload(b3));
        applyOpLocally(op3); enqueueOp(op3); toast("Coalition updated");
        return;
      }
    });
    document.addEventListener("click", function (e) {
      var t = e.target;
      var bmBtn = t.closest("#bulk-mode-btn");
      if (bmBtn) {
        bulkMode = !bulkMode;
        if (!bulkMode) bulkSelected = {};
        bmBtn.setAttribute("aria-pressed", String(bulkMode));
        bmBtn.classList.toggle("active", bulkMode);
        updateBulkBar(); renderBills(); return;
      }
      if (t.closest("#bulk-clear-btn")) { bulkSelected = {}; updateBulkBar(); renderBills(); return; }
      var btBtn = t.closest("[data-bulk-triage]");
      if (btBtn) {
        var dec = btBtn.dataset.bulkTriage;
        var ids = Object.keys(bulkSelected).filter(function (k) { return bulkSelected[k]; });
        if (ids.length) {
          var items = ids.map(function (id) { var bb = findBillById(id); return bb ? billPayload(bb) : { billId: id }; });
          var opB = { op: "bulk_bill_triage", decision: dec, items: items, timestamp: nowCT() };
          applyOpLocally(opB); enqueueOp(opB);
          bulkSelected = {}; updateBulkBar(); renderAll();
          toast("Updated " + ids.length + " bills to " + (BILL_LABELS[dec] || dec));
        }
        return;
      }
      var rfBtn = t.closest("[data-redflag-bill]");
      if (rfBtn && window.TrackerBatch3) {
        var rfb = findBillById(rfBtn.dataset.redflagBill);
        if (rfb) window.TrackerBatch3.openRedFlagModal(rfb, (getBillCampaign(rfb.id) || {}).red_flags || []);
        return;
      }
      var snChip = t.closest("#snoozed-chip");
      if (snChip) { snoozeFilterOnly = !snoozeFilterOnly; renderBills(); return; }
      var snBtn = t.closest("[data-bill-snooze]");
      if (snBtn) { var sb = findBillById(snBtn.dataset.billSnooze); if (sb) toggleBillSnooze(sb); return; }
      var brBtn = t.closest("[data-bill-brief]");
      if (brBtn && window.TrackerFeatures) {
        var bb = findBillById(brBtn.dataset.billBrief);
        if (bb) {
          var tr = getTriage(bb), pos = getPosition(bb);
          window.TrackerFeatures.openBillBrief(bb, getBillCampaign(bb.id) || {}, BILL_LABELS[tr] || "Needs Triage", POSITION_LABELS[pos] || "", getBillNotes(bb.id), readableDate);
        }
        return;
      }
      var cmpBtn = t.closest("[data-bill-compare]");
      if (cmpBtn) {
        var cid = cmpBtn.dataset.billCompare;
        var ci = compareIds.indexOf(cid);
        if (ci !== -1) compareIds.splice(ci, 1);
        else if (compareIds.length < 3) compareIds.push(cid);
        else toast("Select up to 3 bills to compare");
        updateCompareBar();
        renderBills();
        return;
      }
      if (t.closest("#compare-open-btn") && window.TrackerFeatures) {
        var blist = compareIds.map(findBillById).filter(Boolean);
        if (blist.length >= 2) {
          window.TrackerFeatures.openCompareModal(blist, getBillCampaign, function (b) { return BILL_LABELS[getTriage(b)] || "Needs Triage"; });
        }
        return;
      }
      if (t.closest("#compare-clear-btn")) { compareIds = []; updateCompareBar(); renderBills(); return; }
      var spBtn = t.closest("[data-sponsor-modal]");
      if (spBtn && window.TrackerFeatures) {
        var sid = spBtn.dataset.sponsorModal;
        var sbid = spBtn.dataset.sponsorBill;
        var bc = getBillCampaign(sbid) || {};
        var sp = (bc.sponsors || []).find(function (x) { return (x.id || x.name) === sid; }) || { name: sid };
        var camp = getCampaign();
        var legs = Array.isArray(camp.legislators) ? camp.legislators : Object.values(camp.legislators || {});
        var fullLeg = legs.find(function (l) { return l.id === sp.id || (l.name === sp.name && (!sp.state || l.state === sp.state)); }) || {};
        var merged = Object.assign({}, fullLeg, sp, {
          state: fullLeg.state || (findBillById(sbid) || {}).jurisdiction || "",
          vote_scorecard: ((camp.legislator_scorecards || {})[sp.id || sp.name] || null),
          committees: (sp.committees && sp.committees.length) ? sp.committees : (fullLeg.committees || []),
          email: sp.email || fullLeg.email || "",
          phone: sp.phone || fullLeg.phone || "",
          office: sp.office || fullLeg.office || ""
        });
        window.TrackerFeatures.openSponsorModal(merged, fullLeg.sponsored || [], function (jumpId) {
          setTab("bills");
          setTimeout(function () {
            var cardEl = document.getElementById("bill-" + jumpId) || document.querySelector('[data-card-id="' + jumpId + '"]');
            if (cardEl) cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 80);
        });
        return;
      }
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && window.TrackerFeatures) { window.TrackerFeatures.closeModal(); return; }
      if (e.target && e.target.closest("input, textarea, select, [contenteditable], dialog")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?" && window.TrackerFeatures) {
        e.preventDefault();
        if (document.getElementById("tf-modal-backdrop")) window.TrackerFeatures.closeModal();
        else window.TrackerFeatures.openShortcutsModal();
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        if (currentTab !== "bills") setTab("bills");
        var s = document.getElementById("search");
        if (s) { s.focus(); s.select(); }
        return;
      }
      if (currentTab !== "bills" && currentTab !== "news") return;
      var container = document.getElementById(currentTab === "bills" ? "bill-list" : "news-buzz-list");
      if (!container) return;
      var cards = Array.prototype.slice.call(container.querySelectorAll(".card[data-card-id]"));
      if (currentTab === "bills") {
        var nt = document.getElementById("not-tracking");
        if (nt && nt.open) cards = cards.concat(Array.prototype.slice.call(nt.querySelectorAll(".card[data-card-id]")));
      }
      if (!cards.length) return;
      var idx = cards.findIndex(function (c) { return c.dataset.cardId === kbActiveId; });
      if (e.key === "ArrowDown" || e.key === "j") {
        e.preventDefault();
        idx = idx < cards.length - 1 ? idx + 1 : 0;
        kbActiveId = cards[idx].dataset.cardId;
        cards.forEach(function (c, i) { c.classList.toggle("is-kb-active", i === idx); });
        cards[idx].scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      if (e.key === "ArrowUp" || e.key === "k") {
        e.preventDefault();
        idx = idx > 0 ? idx - 1 : cards.length - 1;
        kbActiveId = cards[idx].dataset.cardId;
        cards.forEach(function (c, i) { c.classList.toggle("is-kb-active", i === idx); });
        cards[idx].scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      if (idx === -1) { idx = 0; kbActiveId = cards[0].dataset.cardId; }
      var activeId = cards[idx].dataset.cardId;
      if (currentTab === "bills") {
        var b = findBillById(activeId);
        if (!b) return;
        if (e.key === "ArrowRight" || e.key === "p" || e.key === "P") { e.preventDefault(); moveBillTriage(b, "priority", true); }
        else if (e.key === "ArrowLeft" || e.key === "w" || e.key === "W") { e.preventDefault(); moveBillTriage(b, "watch", true); }
        else if (e.key === "d" || e.key === "D") { e.preventDefault(); moveBillTriage(b, "donttrack", true); }
        else if (e.key === "m" || e.key === "M") { e.preventDefault(); var on = !isDiscussMonday(b); updateBillMeta(b, { discussMonday: on }); toast(on ? "Marked Discuss Monday" : "Removed Discuss Monday"); }
        else if (Object.prototype.hasOwnProperty.call(POSITION_KEYS, e.key) && !e.shiftKey) {
          e.preventDefault();
          if (e.repeat) return;
          kbActiveId = b.id;
          setBillPosition(b, POSITION_KEYS[e.key]);
        }
        else if (e.key === "f" || e.key === "F") { e.preventDefault(); var fon = !isFlagged(b); updateBillMeta(b, { important: fon }); toast(fon ? "Marked Important" : "Removed Important flag"); }
      } else if (currentTab === "news") {
        var it = findNewsById(activeId);
        if (!it) return;
        if (e.key === "ArrowRight" || e.key === "s" || e.key === "S") { e.preventDefault(); moveNewsTriage(it, "saved", true); }
        else if (e.key === "ArrowLeft" || e.key === "x" || e.key === "X") { e.preventDefault(); moveNewsTriage(it, "skipped", true); }
      }
    });

    document.addEventListener("focusout", function (e) {
      if (renderDeferred && e.target && e.target.classList && e.target.classList.contains("notes-input")) {
        setTimeout(function () { if (!isEditingNotes()) renderAll(); }, 0);
      }
    });
    document.addEventListener("click", function (e) {
      var jb = e.target && e.target.closest ? e.target.closest("[data-jump-bill]") : null;
      if (jb) {
        e.preventDefault();
        jumpToBill(jb.getAttribute("data-jump-bill"));
      }
    });
    var hs = document.getElementById("hearings-state");
    if (hs) hs.addEventListener("change", function () { hearingsFilter.state = hs.value; renderHearings(); });
    var hpw = document.getElementById("hearings-pw-only");
    if (hpw) hpw.addEventListener("change", function () { hearingsFilter.pwOnly = hpw.checked; renderHearings(); });
    var ls = document.getElementById("leg-search");
    if (ls) ls.addEventListener("input", function () { legFilter.search = ls.value; renderLegislators(); });
    var lst = document.getElementById("leg-state");
    if (lst) lst.addEventListener("change", function () { legFilter.state = lst.value; renderLegislators(); });
    var lp = document.getElementById("leg-party");
    if (lp) lp.addEventListener("change", function () { legFilter.party = lp.value; renderLegislators(); });
    var lvo = document.getElementById("leg-votes-only");
    if (lvo) lvo.addEventListener("change", function () { legFilter.votesOnly = lvo.checked; renderLegislators(); });
    window.addEventListener("beforeunload", flushNoteTimers);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) flushNoteTimers();
      else pullFromGoogle(true);
    });
    setInterval(function () { if (!document.hidden) pullFromGoogle(true); }, 45000);
  }

  function buildJurisdictions() {
    var sel = document.getElementById("jurisdiction");
    if (!sel || !data) return;
    var set = {};
    (data.bills || []).forEach(function (b) { if (b.jurisdiction) set[b.jurisdiction] = true; });
    var list = Object.keys(set).sort(function (a, b) {
      if (a === "Federal") return -1;
      if (b === "Federal") return 1;
      return a.localeCompare(b);
    });
    sel.innerHTML = '<option value="all">All</option>' + list.map(function (j) {
      return '<option value="' + esc(j) + '">' + esc(j) + "</option>";
    }).join("");
  }

  function startTracker(payload) {
    data = payload.bills || { bills: [] };
    if (window.TrackerReference) window.TrackerReference.init(payload, {
      renderMap: function () { ccRenderMap(); },
      showStateBills: function (name) { ccGoBills("all", { jurisdiction: name }); }
    });
    news = payload.news || { items: [], posts: [] };
    var cfg = payload.config || {};
    syncWebhookUrl = String(cfg.syncWebhookUrl || payload.syncWebhookUrl || "").trim();
    syncToken = String(cfg.syncToken || "").trim();
    sheetUrl = String(cfg.sheetUrl || DEFAULT_SHEET_URL).trim();

    loadLocalState();

    var tpl = document.getElementById("app-template");
    var lockScreen = document.getElementById("lock-screen");
    if (lockScreen) lockScreen.remove();
    document.body.classList.remove("locked");
    document.title = "National Companion Animal Bill Action Tracker";
    var frag = tpl.content.cloneNode(true);
    document.body.insertBefore(frag, document.getElementById("toast"));

    var sl = document.getElementById("sheet-link-btn");
    if (sl) sl.href = sheetUrl;
    var upd = document.getElementById("updated");
    var lastUpd = data.updated || (data.meta && data.meta.last_updated) || "";
    if (upd && lastUpd) upd.textContent = "Bill data last refreshed: " + lastUpd;
    var cov = document.getElementById("coverage-note");
    if (cov) {
      var covLabel = (data.meta && data.meta.coverage) || "Monitoring 50 states + Congress";
      var sweepTime = (data.meta && data.meta.last_sweep) || "";
      cov.textContent = sweepTime ? (covLabel + " · Last 50-state sweep: " + sweepTime) : (covLabel + ".");
    }
    var nUpd = document.getElementById("news-updated");
    if (nUpd && news.updated) nUpd.textContent = "Updated: " + news.updated;

    buildJurisdictions();
    if (window.TrackerReference) window.TrackerReference.applyMap();
    bindEvents();
    var initialHash = (location.hash || "").replace("#", "");
    bindCommandCenter();
    setTab(initialHash || "command");
    renderAll();
    if (getActiveSyncUrl()) {
      updateSyncBadge("syncing", "Syncing…");
      // Queue the sync now to preserve write ordering, but don't start it until the tracker has painted.
      pullFromGoogle(true, nextPaint(1000));
    } else {
      pullFromGoogle(true);
    }
  }

  function nextPaint(timeout) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = null;
      function finish() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      }
      timer = setTimeout(finish, timeout);
      if (!document.hidden && window.requestAnimationFrame) {
        window.requestAnimationFrame(function () { setTimeout(finish, 0); });
      } else {
        setTimeout(finish, 0);
      }
    });
  }
  // ----- Encryption / Lock Screen (preserved verbatim for existing password) -----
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
  async function loadEnvelope() {
    var res = await fetch("data/tracker.enc.json?v=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("Could not load encrypted data.");
    return res.json();
  }
  async function deriveKey(password, env) {
    var base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits", "deriveKey"]);
    var key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: b64ToBytes(env.salt), iterations: env.iterations, hash: env.hash },
      base,
      { name: "AES-GCM", length: 256 },
      true,
      ["decrypt"]
    );
    var raw = await crypto.subtle.exportKey("raw", key);
    return { key: key, rawB64: bytesToB64(raw) };
  }
  async function importRawKey(b64) {
    return crypto.subtle.importKey("raw", b64ToBytes(b64), { name: "AES-GCM" }, false, ["decrypt"]);
  }
  async function decryptWith(key, env) {
    var pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(env.iv), additionalData: AAD }, key, b64ToBytes(env.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  function readStored() {
    try {
      var s = sessionStorage.getItem(STORE_KEY) || localStorage.getItem(STORE_KEY);
      return s ? JSON.parse(s) : null;
    } catch (e) { return null; }
  }
  function saveStored(record, remember) {
    try {
      var txt = JSON.stringify(record);
      sessionStorage.setItem(STORE_KEY, txt);
      if (remember) localStorage.setItem(STORE_KEY, txt);
      else localStorage.removeItem(STORE_KEY);
    } catch (e) { /* ignore */ }
  }
  function clearStored() {
    try { sessionStorage.removeItem(STORE_KEY); localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
  }
  function lockNow() {
    clearStored();
    location.reload();
  }
  function setLockError(msg) {
    var el = document.getElementById("lock-error");
    if (el) el.textContent = msg || "";
  }

  function bindLockForm(envPromise) {
    var form = document.getElementById("lock-form");
    var pwInput = document.getElementById("lock-password");
    var remInput = document.getElementById("lock-remember");
    var btn = document.getElementById("unlock-btn");
    if (!form) return;
    var busy = false;
    function setBusy(text) {
      btn.replaceChildren();
      var spinner = document.createElement("span");
      spinner.className = "unlock-spinner";
      spinner.setAttribute("aria-hidden", "true");
      btn.appendChild(spinner);
      btn.appendChild(document.createTextNode(text));
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
    }
    function reset() {
      busy = false;
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      btn.textContent = "Unlock";
      pwInput.select();
    }
    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      if (busy) return;
      var pw = pwInput.value;
      if (!pw) { setLockError("Enter the password."); return; }
      busy = true;
      setLockError("");
      setBusy("Checking password…");
      var payload;
      try {
        await nextPaint(100);
        var env;
        try { env = await envPromise; }
        catch (loadErr) {
          setLockError("Could not load tracker data. Refresh the page to try again.");
          reset();
          return;
        }
        var dk = await deriveKey(pw, env);
        payload = await decryptWith(dk.key, env);
        saveStored({ key: dk.rawB64, salt: env.salt }, !!(remInput && remInput.checked));
      } catch (err) {
        setLockError("Incorrect password. Please try again.");
        reset();
        return;
      }
      setBusy("Opening tracker…");
      try {
        startTracker(payload);
      } catch (startErr) {
        setLockError("The password was accepted, but the tracker could not open. Refresh the page to try again.");
        reset();
        throw startErr;
      }
    });
  }

  async function init() {
    // Bind immediately so an early submission cannot reload the form.
    var envPromise = loadEnvelope();
    envPromise.catch(function () { /* handled below */ });
    bindLockForm(envPromise);
    try {
      var env = await envPromise;
      var stored = readStored();
      if (stored && stored.key && stored.salt === env.salt) {
        try {
          var key = await importRawKey(stored.key);
          var payload = await decryptWith(key, env);
          startTracker(payload);
          return;
        } catch (e) {
          clearStored();
        }
      }
    } catch (err) {
      setLockError("Could not load tracker data. Refresh the page to try again.");
    }
  }

  init();
})();
