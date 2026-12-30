(function () {
  "use strict";

  var DEFAULT_ROSTER = ["Preston", "Danielle", "Lisa", "Mary", "Vicki", "Heidi", "Intern", "New hire"];
  var DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1LEmsoGx-yE4UaXsZ3N_YVqPwbS72O-CfVfWGhvsrxVw/edit";

  var PERSON_KEY = "tracker.activePerson.v1";
  var STATE_KEY = "tracker.teamState.v2";
  var PENDING_KEY = "tracker.pendingQueue.v2";
  var SYNC_URL_OVERRIDE_KEY = "tracker.syncUrlOverride.v1";
  var SYNCED_ONCE_KEY = "tracker.syncedOnce.v2";
  var STORE_KEY = "tracker.unlock.v1";
  var AAD = new TextEncoder().encode("tracker.enc.json.v1");

  var data = null;
  var news = null;
  var syncWebhookUrl = "";
  var syncToken = "";
  var sheetUrl = DEFAULT_SHEET_URL;
  var activePerson = "";
  var currentTab = "bills";
  var kbActiveId = "";

  var sharedState = {
    roster: DEFAULT_ROSTER.slice(),
    bills: {},
    news: {},
    activity: [],
    syncedAt: ""
  };

  // Tracks freshest local mutation timestamps so stale remote reads never clobber recent actions
  var localMutationAt = {};

  var state = {
    search: "",
    jurisdiction: "all",
    assignee: "all",
    issue: "all",
    unseenOnly: false,
    discussOnly: false,
    flaggedOnly: false,
    splitOnly: false,
    stance: "all",
    stage: "all",
    sort: "updated-desc",
    triageTab: "inbox"
  };

  var newsFilter = {
    search: "",
    issue: "all",
    unseenOnly: false,
    splitOnly: false,
    tab: "review"
  };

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

  function nowCT() {
    try {
      var d = new Date();
      var parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Chicago",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hour12: false
      }).formatToParts(d);
      var m = {};
      parts.forEach(function (p) { m[p.type] = p.value; });
      return m.year + "-" + m.month + "-" + m.day + "T" + m.hour + ":" + m.minute + ":" + m.second + "-06:00";
    } catch (e) {
      return new Date().toISOString();
    }
  }

  function todayCT() {
    return nowCT().slice(0, 10);
  }

  function formatShortTime(ts) {
    if (!ts) return "";
    try {
      var d = new Date(ts);
      if (isNaN(d.getTime())) return String(ts).slice(0, 10);
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago",
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      }).format(d) + " CT";
    } catch (e) {
      return String(ts).slice(0, 10);
    }
  }

  function formatShortDate(ts) {
    if (!ts) return "";
    try {
      var d = new Date(ts.length === 10 ? ts + "T12:00:00-06:00" : ts);
      if (isNaN(d.getTime())) return String(ts).slice(0, 10);
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago", month: "short", day: "numeric"
      }).format(d);
    } catch (e) {
      return String(ts).slice(0, 10);
    }
  }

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
    if (bill.last_action) {
      parts.push(bill.last_action + (bill.last_action_date ? " (" + bill.last_action_date + ")" : ""));
    } else if (bill.status) {
      parts.push(bill.status);
    }
    return parts.join(" — ");
  }

  function currentActor() {
    return activePerson || "Preston";
  }

  function ensureIdentity() {
    if (activePerson) return true;
    openIdentityModal(true);
    toast("Pick who you are first so your action is recorded under your name.");
    return false;
  }

  // ----- Persistence & Offline Queue -----
  function loadLocalState() {
    try {
      var raw = localStorage.getItem(STATE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          if (Array.isArray(parsed.roster) && parsed.roster.length) sharedState.roster = parsed.roster;
          if (parsed.bills && typeof parsed.bills === "object") sharedState.bills = parsed.bills;
          if (parsed.news && typeof parsed.news === "object") sharedState.news = parsed.news;
          if (Array.isArray(parsed.activity)) sharedState.activity = parsed.activity;
          if (parsed.syncedAt) sharedState.syncedAt = parsed.syncedAt;
        }
      }
    } catch (e) { /* ignore */ }
    try {
      var p = localStorage.getItem(PERSON_KEY) || "";
      if (p) activePerson = p;
    } catch (e) { /* ignore */ }
  }

  function saveLocalState() {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(sharedState)); } catch (e) { /* ignore */ }
  }

  function loadPending() {
    try {
      var arr = JSON.parse(localStorage.getItem(PENDING_KEY) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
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
    if (btn) {
      btn.className = "sync-pill sync-" + mode;
    }
    if (lbl) lbl.textContent = text;
    var stEl = document.getElementById("sync-settings-status");
    if (stEl) {
      var pendingCount = loadPending().length;
      stEl.textContent = "Status: " + text + (sharedState.syncedAt ? " · Last synced " + formatShortTime(sharedState.syncedAt) : "") + (pendingCount ? " · " + pendingCount + " queued offline" : "");
    }
    var lastSyncEl = document.getElementById("team-last-sync");
    if (lastSyncEl) {
      lastSyncEl.textContent = sharedState.syncedAt ? "Last synced " + formatShortTime(sharedState.syncedAt) : "Not yet synced with Google Sheets";
    }
  }

  // ----- Shared State Accessors (Bills) -----
  function ensureBillRec(billId) {
    if (!sharedState.bills[billId]) {
      sharedState.bills[billId] = {
        billId: billId,
        triage: "inbox",
        triagedBy: "",
        triagedAt: "",
        assignee: "",
        discussMonday: false,
        important: false,
        votes: {},
        comments: []
      };
    }
    return sharedState.bills[billId];
  }

  function getBillVotesList(billId) {
    var rec = sharedState.bills[billId];
    if (!rec || !rec.votes) return [];
    return Object.keys(rec.votes).map(function (k) { return rec.votes[k]; })
      .filter(function (v) { return v && (v.decision === "priority" || v.decision === "watch"); })
      .sort(function (a, b) { return String(a.timestamp || "").localeCompare(String(b.timestamp || "")); });
  }

  function isBillSplit(billId) {
    var list = getBillVotesList(billId);
    var seen = {};
    list.forEach(function (v) { seen[v.decision] = true; });
    return !!(seen.priority && seen.watch);
  }

  function getTriage(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    var list = getBillVotesList(id);
    if (list.length) return list[list.length - 1].decision;
    var rec = sharedState.bills[id];
    if (rec && (rec.triage === "priority" || rec.triage === "watch")) return rec.triage;
    return "inbox";
  }

  function getMyBillVote(billId) {
    var rec = sharedState.bills[billId];
    if (!rec || !rec.votes || !activePerson) return "";
    var v = rec.votes[activePerson];
    return (v && v.decision) ? v.decision : "";
  }

  function isFlagged(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    return !!(sharedState.bills[id] && sharedState.bills[id].important);
  }

  function isDiscussMonday(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    return !!(sharedState.bills[id] && sharedState.bills[id].discussMonday);
  }

  function getAssignee(bill) {
    var id = typeof bill === "string" ? bill : bill.id;
    return (sharedState.bills[id] && sharedState.bills[id].assignee) || "";
  }

  function getBillComments(billId) {
    return (sharedState.bills[billId] && Array.isArray(sharedState.bills[billId].comments)) ? sharedState.bills[billId].comments : [];
  }

  // ----- Shared State Accessors (News) -----
  function ensureNewsRec(articleId) {
    if (!sharedState.news[articleId]) {
      sharedState.news[articleId] = {
        articleId: articleId,
        state: "review",
        dateAdded: "",
        triagedBy: "",
        votes: {},
        comments: []
      };
    }
    return sharedState.news[articleId];
  }

  function getNewsVotesList(articleId) {
    var rec = sharedState.news[articleId];
    if (!rec || !rec.votes) return [];
    return Object.keys(rec.votes).map(function (k) { return rec.votes[k]; })
      .filter(function (v) { return v && (v.decision === "saved" || v.decision === "skipped"); })
      .sort(function (a, b) { return String(a.timestamp || "").localeCompare(String(b.timestamp || "")); });
  }

  function isNewsSplit(articleId) {
    var list = getNewsVotesList(articleId);
    var seen = {};
    list.forEach(function (v) { seen[v.decision] = true; });
    return !!(seen.saved && seen.skipped);
  }

  function getNewsState(item) {
    var id = typeof item === "string" ? item : item.id;
    var list = getNewsVotesList(id);
    if (list.length) return list[list.length - 1].decision;
    var rec = sharedState.news[id];
    if (rec && (rec.state === "saved" || rec.state === "skipped")) return rec.state;
    return "review";
  }

  function getMyNewsVote(articleId) {
    var rec = sharedState.news[articleId];
    if (!rec || !rec.votes || !activePerson) return "";
    var v = rec.votes[activePerson];
    return (v && v.decision) ? v.decision : "";
  }

  function getNewsComments(articleId) {
    return (sharedState.news[articleId] && Array.isArray(sharedState.news[articleId].comments)) ? sharedState.news[articleId].comments : [];
  }

  // ----- Apply Local Ops & Merge Remote State (Stale-Read Protection) -----
  function applyOpLocally(op, recordActivity) {
    var ts = op.timestamp || nowCT();
    var person = op.person || currentActor();

    if (op.op === "bill_triage" && op.billId) {
      var rec = ensureBillRec(op.billId);
      if (op.decision === "priority" || op.decision === "watch") {
        rec.votes[person] = { person: person, decision: op.decision, timestamp: ts };
        rec.triage = op.decision;
        rec.triagedBy = person;
        rec.triagedAt = ts;
      } else {
        delete rec.votes[person];
        var rem = getBillVotesList(op.billId);
        if (rem.length) {
          rec.triage = rem[rem.length - 1].decision;
          rec.triagedBy = rem[rem.length - 1].person;
          rec.triagedAt = rem[rem.length - 1].timestamp;
        } else {
          rec.triage = "inbox";
          rec.triagedBy = "";
          rec.triagedAt = "";
        }
      }
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
      if (recordActivity) {
        var lbl = op.decision === "priority" ? "Priority monitoring" : (op.decision === "watch" ? "Watch for movement" : "Cleared vote");
        sharedState.activity.unshift({
          timestamp: ts, person: person, itemType: "Bill",
          item: ((op.jurisdiction || "") + " " + (op.number || "")).trim(),
          action: "Triaged: " + lbl, details: op.title || "", itemId: op.billId
        });
      }
    } else if (op.op === "bill_meta" && op.billId) {
      var brec = ensureBillRec(op.billId);
      var changes = [];
      if (op.assignee !== undefined) { brec.assignee = op.assignee; changes.push("Assignee: " + (op.assignee || "Unassigned")); }
      if (op.discussMonday !== undefined) { brec.discussMonday = !!op.discussMonday; changes.push("Discuss Monday: " + (op.discussMonday ? "Yes" : "Off")); }
      if (op.important !== undefined) { brec.important = !!op.important; changes.push("Important: " + (op.important ? "Yes" : "Off")); }
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
      if (recordActivity && changes.length) {
        sharedState.activity.unshift({
          timestamp: ts, person: person, itemType: "Bill",
          item: ((op.jurisdiction || "") + " " + (op.number || "")).trim(),
          action: changes.join(", "), details: op.title || "", itemId: op.billId
        });
      }
    } else if (op.op === "bill_comment" && op.billId && op.text) {
      var crec = ensureBillRec(op.billId);
      var cid = op.commentId || ("c-" + Date.now());
      if (!crec.comments.some(function (c) { return c.id === cid; })) {
        crec.comments.push({ id: cid, person: person, text: op.text, timestamp: ts });
      }
      localMutationAt["bill:" + op.billId] = Math.max(localMutationAt["bill:" + op.billId] || 0, tsMillis(ts));
      if (recordActivity) {
        sharedState.activity.unshift({
          timestamp: ts, person: person, itemType: "Bill",
          item: ((op.jurisdiction || "") + " " + (op.number || "")).trim(),
          action: "Commented", details: op.text.slice(0, 120), itemId: op.billId
        });
      }
    } else if (op.op === "news_triage" && op.articleId) {
      var nrec = ensureNewsRec(op.articleId);
      if (op.decision === "saved" || op.decision === "skipped") {
        nrec.votes[person] = { person: person, decision: op.decision, timestamp: ts };
        nrec.state = op.decision;
        nrec.triagedBy = person;
        if (!nrec.dateAdded) nrec.dateAdded = todayCT();
      } else {
        delete nrec.votes[person];
        var nrem = getNewsVotesList(op.articleId);
        if (nrem.length) {
          nrec.state = nrem[nrem.length - 1].decision;
          nrec.triagedBy = nrem[nrem.length - 1].person;
        } else {
          nrec.state = "review";
          nrec.triagedBy = "";
        }
      }
      localMutationAt["news:" + op.articleId] = Math.max(localMutationAt["news:" + op.articleId] || 0, tsMillis(ts));
      if (recordActivity) {
        var nlbl = op.decision === "saved" ? "Share" : (op.decision === "skipped" ? "Skip" : "Cleared vote");
        sharedState.activity.unshift({
          timestamp: ts, person: person, itemType: "News",
          item: String(op.title || op.articleId).slice(0, 80),
          action: "News: " + nlbl, details: op.source || "", itemId: op.articleId
        });
      }
    } else if (op.op === "news_comment" && op.articleId && op.text) {
      var ncrec = ensureNewsRec(op.articleId);
      var ncid = op.commentId || ("nc-" + Date.now());
      if (!ncrec.comments.some(function (c) { return c.id === ncid; })) {
        ncrec.comments.push({ id: ncid, person: person, text: op.text, timestamp: ts });
      }
      localMutationAt["news:" + op.articleId] = Math.max(localMutationAt["news:" + op.articleId] || 0, tsMillis(ts));
      if (recordActivity) {
        sharedState.activity.unshift({
          timestamp: ts, person: person, itemType: "News",
          item: String(op.title || op.articleId).slice(0, 80),
          action: "Commented", details: op.text.slice(0, 120), itemId: op.articleId
        });
      }
    } else if (op.op === "roster_add" && op.name) {
      if (!sharedState.roster.some(function (n) { return n.toLowerCase() === op.name.toLowerCase(); })) {
        sharedState.roster.push(op.name);
      }
    } else if (op.op === "roster_rename" && op.oldName && op.newName) {
      var idx = sharedState.roster.indexOf(op.oldName);
      if (idx !== -1) sharedState.roster[idx] = op.newName;
      Object.keys(sharedState.bills).forEach(function (bid) {
        if (sharedState.bills[bid].assignee === op.oldName) sharedState.bills[bid].assignee = op.newName;
      });
      if (activePerson === op.oldName) {
        setActivePerson(op.newName);
      }
    }
    if (sharedState.activity.length > 150) sharedState.activity = sharedState.activity.slice(0, 150);
    saveLocalState();
  }

  function applyRemoteState(remote) {
    if (!remote || !remote.ok) return;
    if (Array.isArray(remote.roster) && remote.roster.length) {
      sharedState.roster = remote.roster.slice();
    }
    var remoteSyncedMs = tsMillis(remote.syncedAt);

    // Merge bills protecting very recent local mutations (< 15s newer than remote)
    var nextBills = {};
    var remoteBills = remote.bills || {};
    Object.keys(remoteBills).forEach(function (bid) {
      nextBills[bid] = JSON.parse(JSON.stringify(remoteBills[bid]));
    });
    Object.keys(sharedState.bills).forEach(function (bid) {
      var localTs = localMutationAt["bill:" + bid] || 0;
      if (localTs && remoteSyncedMs && localTs > remoteSyncedMs) {
        nextBills[bid] = sharedState.bills[bid];
      }
    });
    sharedState.bills = nextBills;

    var nextNews = {};
    var remoteNews = remote.news || {};
    Object.keys(remoteNews).forEach(function (aid) {
      nextNews[aid] = JSON.parse(JSON.stringify(remoteNews[aid]));
    });
    Object.keys(sharedState.news).forEach(function (aid) {
      var localTs = localMutationAt["news:" + aid] || 0;
      if (localTs && remoteSyncedMs && localTs > remoteSyncedMs) {
        nextNews[aid] = sharedState.news[aid];
      }
    });
    sharedState.news = nextNews;

    if (Array.isArray(remote.activity)) {
      sharedState.activity = remote.activity.slice(0, 150);
    }
    sharedState.syncedAt = remote.syncedAt || nowCT();

    // Re-apply any still-pending offline operations on top of remote state
    loadPending().forEach(function (p) { applyOpLocally(p, false); });
    saveLocalState();
  }

  // ----- Serialized Google Sheets Sync Engine -----
  var syncChain = Promise.resolve();
  function enqueueSync(task) {
    syncChain = syncChain.then(task, task);
    return syncChain;
  }

  async function postAction(payload) {
    var url = getActiveSyncUrl();
    if (!url) throw new Error("No sync URL");
    var body = Object.assign({}, payload, { token: syncToken });
    var res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body)
    });
    var json = await res.json();
    if (!json || !json.ok) throw new Error((json && json.error) || "Sync error");
    return json;
  }

  async function flushPending() {
    var url = getActiveSyncUrl();
    if (!url) return null;
    var lastData = null;
    var list = loadPending();
    while (list.length) {
      lastData = await postAction(list[0]);
      list = loadPending();
      list.shift();
      savePending(list);
    }
    return lastData;
  }

  async function pullFromGoogle(silent) {
    var url = getActiveSyncUrl();
    if (!url) {
      updateSyncBadge("local", "Local");
      return;
    }
    return enqueueSync(async function () {
      updateSyncBadge("syncing", "Syncing");
      try {
        await flushPending();
        var getUrl = url + (url.indexOf("?") !== -1 ? "&" : "?") + "token=" + encodeURIComponent(syncToken) + "&_=" + Date.now();
        var res = await fetch(getUrl, { method: "GET" });
        var json = await res.json();
        if (json && json.ok) {
          applyRemoteState(json);
          try { localStorage.setItem(SYNCED_ONCE_KEY, "1"); } catch (e) { /* ignore */ }
          updateSyncBadge("live", "Synced");
          renderAll();
          if (!silent) toast("Synced with Google Sheets");
        } else {
          throw new Error((json && json.error) || "Sync error");
        }
      } catch (err) {
        var pend = loadPending().length;
        updateSyncBadge(pend ? "waiting" : "local", pend ? ("Waiting (" + pend + ")") : "Sync setup");
        if (!silent) toast("Could not reach team sync backend yet — changes saved locally.");
      }
    });
  }

  async function pushAction(opPayload) {
    opPayload.timestamp = opPayload.timestamp || nowCT();
    opPayload.person = opPayload.person || currentActor();
    applyOpLocally(opPayload, true);
    enqueuePending(opPayload);
    renderAll();

    var url = getActiveSyncUrl();
    if (!url) {
      updateSyncBadge("local", "Local");
      return;
    }
    return enqueueSync(async function () {
      updateSyncBadge("syncing", "Saving");
      try {
        var json = await flushPending();
        if (json && json.ok) {
          applyRemoteState(json);
          try { localStorage.setItem(SYNCED_ONCE_KEY, "1"); } catch (e) { /* ignore */ }
          updateSyncBadge("live", "Synced");
          renderAll();
        }
      } catch (err) {
        var pend = loadPending().length;
        updateSyncBadge("waiting", "Waiting (" + pend + ")");
      }
    });
  }

  // ----- Identity & Roster UI -----
  function setActivePerson(name) {
    activePerson = String(name || "").trim();
    try { localStorage.setItem(PERSON_KEY, activePerson); } catch (e) { /* ignore */ }
    var lbl = document.getElementById("identity-label");
    if (lbl) lbl.textContent = activePerson || "Choose who you are";
    renderRosterModal();
    renderAll();
  }

  function renderRosterModal() {
    var picker = document.getElementById("roster-picker");
    var renameSel = document.getElementById("roster-rename-select");
    if (picker) {
      picker.innerHTML = sharedState.roster.map(function (name) {
        var sel = name === activePerson ? " is-selected" : "";
        return '<button type="button" class="roster-btn' + sel + '" data-pick-person="' + esc(name) + '">' + esc(name) + "</button>";
      }).join("");
    }
    if (renameSel) {
      renameSel.innerHTML = sharedState.roster.map(function (name) {
        return '<option value="' + esc(name) + '">' + esc(name) + "</option>";
      }).join("");
    }
    var urlInput = document.getElementById("sync-url-input");
    if (urlInput) {
      try { urlInput.value = localStorage.getItem(SYNC_URL_OVERRIDE_KEY) || ""; } catch (e) { /* ignore */ }
    }
  }

  function openIdentityModal(force) {
    var modal = document.getElementById("identity-modal");
    if (!modal) return;
    renderRosterModal();
    modal.hidden = false;
    var closeBtn = document.getElementById("identity-modal-close");
    if (closeBtn) closeBtn.hidden = !!force && !activePerson;
  }

  function closeIdentityModal() {
    var modal = document.getElementById("identity-modal");
    if (modal) modal.hidden = true;
  }

  function populateAssigneeFilter() {
    var sel = document.getElementById("assignee-filter");
    if (!sel) return;
    var cur = state.assignee;
    var opts = '<option value="all">All assignees</option><option value="__unassigned">Unassigned</option>';
    sharedState.roster.forEach(function (name) {
      opts += '<option value="' + esc(name) + '">' + esc(name) + "</option>";
    });
    sel.innerHTML = opts;
    sel.value = cur;
    if (sel.value !== cur) {
      state.assignee = "all";
      sel.value = "all";
    }
  }

  // ----- Dates, Sorting & Filtering (Bills) -----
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
    if (state.stage !== "all" && bill.stage !== state.stage) return false;
    if (state.assignee === "__unassigned" && getAssignee(bill)) return false;
    if (state.assignee !== "all" && state.assignee !== "__unassigned" && getAssignee(bill) !== state.assignee) return false;
    if (state.unseenOnly && getMyBillVote(bill.id)) return false;
    if (state.discussOnly && !isDiscussMonday(bill)) return false;
    if (state.flaggedOnly && !isFlagged(bill)) return false;
    if (state.splitOnly && !isBillSplit(bill.id)) return false;
    if (state.search) {
      var q = state.search.toLowerCase();
      var commentsTxt = getBillComments(bill.id).map(function (c) { return c.person + " " + c.text; }).join(" ");
      var hay = [
        bill.jurisdiction, bill.number, bill.title, bill.summary, bill.issue,
        bill.status, bill.last_action, companionBillsText(bill), getAssignee(bill), commentsTxt
      ].join(" ").toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  }

  // ----- Issue Stacked Bar Chart -----
  function issueColor(issue) { return ISSUE_COLORS[issue] || ISSUE_COLORS.Misc; }
  function issueDotHtml(issue) { return '<span class="issue-dot" aria-hidden="true" style="background:' + issueColor(issue) + '"></span>'; }

  function issueCounts() {
    var counts = {};
    ISSUE_ORDER.forEach(function (iss) { counts[iss] = 0; });
    var bills = (data && data.bills) || [];
    bills.forEach(function (b) {
      var iss = counts.hasOwnProperty(b.issue) ? b.issue : "Misc";
      counts[iss] += 1;
    });
    return { counts: counts, total: bills.length };
  }

  function buildIssueChart() {
    var bar = document.getElementById("issue-bar");
    var leg = document.getElementById("issue-legend");
    var tot = document.getElementById("issue-chart-total");
    if (!bar || !leg) return;
    var ic = issueCounts();
    if (tot) tot.textContent = ic.total + " bills tracked";
    bar.innerHTML = "";
    leg.innerHTML = "";
    ISSUE_ORDER.forEach(function (iss) {
      var n = ic.counts[iss] || 0;
      if (!n) return;
      var pct = ic.total ? (n / ic.total * 100) : 0;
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

  // ----- Bill Card Rendering (NO take-action section!) -----
  function renderBillVotesHtml(billId) {
    var votes = getBillVotesList(billId);
    var split = isBillSplit(billId);
    if (!votes.length) {
      return '<div class="team-votes-box"><p class="rail-section-label">Team votes</p><p class="votes-empty">Not triaged yet</p></div>';
    }
    var html = '<div class="team-votes-box' + (split ? " is-split" : "") + '">';
    html += '<p class="rail-section-label">' + (split ? "&#9889; Team split — both choices" : "Team votes") + "</p>";
    html += '<ul class="vote-list">';
    votes.forEach(function (v) {
      var lbl = v.decision === "priority" ? "Priority monitoring" : "Watch for movement";
      var cls = v.decision === "priority" ? "choice-priority" : "choice-watch";
      html += '<li class="vote-row"><span class="vote-person">' + esc(v.person) + '</span>' +
        '<span><span class="vote-choice ' + cls + '">' + esc(lbl) + '</span> ' +
        '<span class="vote-date">' + esc(formatShortDate(v.timestamp)) + "</span></span></li>";
    });
    html += "</ul></div>";
    return html;
  }

  function renderCommentsHtml(kind, itemId, comments) {
    var html = '<div class="comments-box">';
    html += '<p class="comments-title">Team notes &amp; comments (' + comments.length + ")</p>";
    if (comments.length) {
      html += '<div class="comments-list">';
      comments.forEach(function (c) {
        html += '<div class="comment-item">' +
          '<div class="comment-meta"><span class="comment-author">' + esc(c.person || "Team") + '</span>' +
          '<span class="comment-time">' + esc(formatShortTime(c.timestamp)) + "</span></div>" +
          '<p class="comment-text">' + esc(c.text) + "</p></div>";
      });
      html += "</div>";
    }
    html += '<form class="comment-form" data-comment-kind="' + esc(kind) + '" data-comment-id="' + esc(itemId) + '">' +
      '<input type="text" class="comment-input" placeholder="Add a team note as ' + esc(currentActor()) + '..." maxlength="600" required>' +
      '<button type="submit" class="btn secondary">Post</button></form>';
    html += "</div>";
    return html;
  }

  function card(bill) {
    var st = bill.stance || "Watch";
    var tr = getTriage(bill);
    var myVote = getMyBillVote(bill.id);
    var split = isBillSplit(bill.id);
    var monday = isDiscussMonday(bill);
    var flagged = isFlagged(bill);
    var assignee = getAssignee(bill);
    var comp = companionBillsText(bill);
    var comments = getBillComments(bill.id);
    var isKb = kbActiveId === bill.id;

    var cardClasses = ["card", "triage-is-" + tr];
    if (flagged) cardClasses.push("is-flagged");
    if (monday) cardClasses.push("is-monday");
    if (split) cardClasses.push("is-split");
    if (isKb) cardClasses.push("is-kb-active");

    var assigneeOpts = '<option value="">Unassigned</option>' + sharedState.roster.map(function (name) {
      return '<option value="' + esc(name) + '"' + (assignee === name ? " selected" : "") + ">" + esc(name) + "</option>";
    }).join("");

    var html = '<div class="swipe-wrap" data-bill-id="' + esc(bill.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-priority">&rarr; Priority monitoring</span><span class="swipe-hint swipe-hint-watch">Watch for movement &larr;</span></div>' +
      '<article class="' + cardClasses.join(" ") + '" id="' + esc(bill.id) + '" data-card-id="' + esc(bill.id) + '">' +
      '<div class="card-grid">' +
      '<div class="card-main">';

    html += '<div class="card-top">';
    if (bill.jurisdiction) html += '<span class="badge jurisdiction">' + esc(bill.jurisdiction) + "</span>";
    html += '<h2 class="bill-number">' + esc(bill.number) + "</h2>";
    if (comp) html += '<span class="badge companion">Companion: ' + esc(comp) + "</span>";
    html += '<span class="badge ' + esc(st.toLowerCase()) + '">' + esc(st) + "</span>";
    if (bill.stage) html += '<span class="badge stage">' + esc(bill.stage) + "</span>";
    if (bill.chamber) html += '<span class="badge chamber">' + esc(bill.chamber) + "</span>";
    if (bill.issue) html += '<span class="badge issue">' + issueDotHtml(bill.issue) + esc(bill.issue) + "</span>";
    if (monday) html += '<span class="badge monday-badge">&#128197; Discuss Monday</span>';
    if (split) html += '<span class="badge split-badge">&#9889; Split vote</span>';
    html += "</div>";

    html += '<h3 class="title">' + esc(bill.title) + "</h3>";
    html += '<p class="summary">' + esc(bill.summary) + "</p>";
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
    if (bill.stance_note) html += '<p class="meta-line">' + esc(bill.stance_note) + "</p>";
    html += renderCommentsHtml("bill", bill.id, comments);

    html += '</div><aside class="card-rail" aria-label="Bill triage controls">';
    html += '<div><p class="rail-section-label">Triage decision</p><div class="triage-btn-stack">' +
      '<button type="button" class="triage-action-btn btn-priority' + (myVote === "priority" ? " is-active" : "") + '" data-bill-triage="priority" data-bill-id="' + esc(bill.id) + '" aria-pressed="' + (myVote === "priority") + '">&#10003; Priority monitoring</button>' +
      '<button type="button" class="triage-action-btn btn-watch' + (myVote === "watch" ? " is-active" : "") + '" data-bill-triage="watch" data-bill-id="' + esc(bill.id) + '" aria-pressed="' + (myVote === "watch") + '">&#128065; Watch for movement</button>' +
      (myVote ? '<button type="button" class="triage-action-btn btn-clear" data-bill-triage="inbox" data-bill-id="' + esc(bill.id) + '">&#8634; Clear my vote</button>' : "") +
      "</div></div>";

    html += renderBillVotesHtml(bill.id);

    html += '<div class="rail-meta-controls">' +
      '<div class="assignee-row"><label for="assign-' + esc(bill.id) + '">Assignee</label>' +
      '<select id="assign-' + esc(bill.id) + '" class="assignee-select" data-bill-assignee="' + esc(bill.id) + '">' + assigneeOpts + "</select></div>" +
      '<div class="toggle-row">' +
      '<button type="button" class="meta-toggle-btn' + (monday ? " is-monday-on" : "") + '" data-bill-monday="' + esc(bill.id) + '" aria-pressed="' + monday + '">&#128197; ' + (monday ? "Monday ✓" : "Discuss Mon") + "</button>" +
      '<button type="button" class="meta-toggle-btn' + (flagged ? " is-flag-on" : "") + '" data-bill-flag="' + esc(bill.id) + '" aria-pressed="' + flagged + '">' + (flagged ? "&#9733; Important" : "&#9734; Important") + "</button>" +
      "</div></div>";

    html += "</aside></div></article></div>";
    return html;
  }

  function updateBillCountsAndChips() {
    var bills = (data && data.bills) || [];
    var counts = { inbox: 0, priority: 0, watch: 0, all: bills.length };
    var unseen = 0, discuss = 0, flagged = 0, splits = 0;

    bills.forEach(function (b) {
      var tr = getTriage(b);
      if (counts[tr] != null) counts[tr] += 1;
      if (!getMyBillVote(b.id)) unseen += 1;
      if (isDiscussMonday(b)) discuss += 1;
      if (isFlagged(b)) flagged += 1;
      if (isBillSplit(b.id)) splits += 1;
    });

    ["inbox", "priority", "watch", "all"].forEach(function (k) {
      var el = document.querySelector('[data-triage-count="' + k + '"]');
      if (el) el.textContent = "(" + counts[k] + ")";
    });

    var bc = document.getElementById("bills-count");
    if (bc) { bc.textContent = String(counts.inbox); bc.hidden = counts.inbox === 0; }

    var uChip = document.getElementById("unseen-chip");
    if (uChip) { uChip.textContent = "Not yet seen by me (" + unseen + ")"; uChip.classList.toggle("active", state.unseenOnly); uChip.setAttribute("aria-pressed", String(state.unseenOnly)); }
    var dChip = document.getElementById("discuss-chip");
    if (dChip) { dChip.innerHTML = "&#128197; Discuss Monday (" + discuss + ")"; dChip.className = "chip chip-monday" + (state.discussOnly ? " active" : ""); dChip.setAttribute("aria-pressed", String(state.discussOnly)); }
    var fChip = document.getElementById("flagged-chip");
    if (fChip) { fChip.innerHTML = (state.flaggedOnly ? "&#9733;" : "&#9734;") + " Important (" + flagged + ")"; fChip.classList.toggle("active", state.flaggedOnly); fChip.setAttribute("aria-pressed", String(state.flaggedOnly)); }
    var sChip = document.getElementById("split-chip");
    if (sChip) { sChip.innerHTML = "&#9889; Split votes (" + splits + ")"; sChip.className = "chip chip-split" + (state.splitOnly ? " active" : ""); sChip.setAttribute("aria-pressed", String(state.splitOnly)); }
  }

  function renderBills() {
    if (!data) return;
    populateAssigneeFilter();
    updateBillCountsAndChips();
    updateIssueChartActive();

    var allBills = data.bills || [];
    var filtered = allBills.filter(function (b) {
      if (state.triageTab !== "all" && getTriage(b) !== state.triageTab) return false;
      return billMatchesFilters(b);
    });
    filtered = sortBills(filtered);

    var rc = document.getElementById("result-count");
    if (rc) rc.textContent = "Showing " + filtered.length + " of " + allBills.length + " bills";

    var listEl = document.getElementById("bill-list");
    if (!listEl) return;

    if (!filtered.length) {
      if (state.triageTab === "inbox" && !state.search && state.jurisdiction === "all" && state.issue === "all" && state.assignee === "all" && !state.discussOnly && !state.flaggedOnly && !state.splitOnly && !state.unseenOnly) {
        listEl.innerHTML = '<div class="caught-up"><h3>All caught up!</h3><p>Every bill in the shared queue has been triaged by the team.</p>' +
          '<div class="caught-up-actions">' +
          '<button type="button" class="btn primary" data-jump-triage="priority">View Priority Monitoring</button>' +
          '<button type="button" class="btn secondary" data-jump-triage="watch">View Watch for Movement</button>' +
          '<button type="button" class="btn secondary" data-jump-triage="all">View All Bills</button></div></div>';
      } else {
        listEl.innerHTML = '<div class="caught-up"><h3>No matching bills</h3><p>Try clearing a filter or switching triage tabs.</p>' +
          '<div class="caught-up-actions"><button type="button" class="btn secondary" id="reset-bill-filters-btn">Reset filters</button></div></div>';
      }
      return;
    }

    if (kbActiveId && !filtered.some(function (b) { return b.id === kbActiveId; })) {
      kbActiveId = filtered[0].id;
    }
    listEl.innerHTML = filtered.map(card).join("");
  }

  // ----- Bill Actions -----
  function findBillById(id) {
    return ((data && data.bills) || []).find(function (b) { return b.id === id; }) || null;
  }

  function moveBillTriage(bill, decision, withUndo) {
    if (!bill || !ensureIdentity()) return;
    var prevVote = getMyBillVote(bill.id) || "inbox";
    if (prevVote === decision) return;
    var op = {
      op: "bill_triage",
      billId: bill.id,
      decision: decision,
      jurisdiction: bill.jurisdiction || "",
      number: bill.number || "",
      companionBills: companionBillsText(bill),
      title: bill.title || "",
      issue: bill.issue || "",
      statusLatest: billStatusLatest(bill),
      stage: bill.stage || "",
      url: bill.official_url || ""
    };
    pushAction(op);
    var label = decision === "priority" ? "Priority monitoring" : (decision === "watch" ? "Watch for movement" : "Needs Triage");
    if (withUndo) {
      undoToast(billShortName(bill) + " → " + label + " (" + currentActor() + ")", function () {
        moveBillTriage(bill, prevVote, false);
      });
    } else {
      toast(billShortName(bill) + " → " + label);
    }
  }

  function updateBillMeta(bill, patch) {
    if (!bill || !ensureIdentity()) return;
    var op = Object.assign({
      op: "bill_meta",
      billId: bill.id,
      jurisdiction: bill.jurisdiction || "",
      number: bill.number || "",
      companionBills: companionBillsText(bill),
      title: bill.title || "",
      issue: bill.issue || "",
      statusLatest: billStatusLatest(bill),
      stage: bill.stage || "",
      url: bill.official_url || ""
    }, patch);
    pushAction(op);
  }

  function addBillComment(bill, text) {
    if (!bill || !text.trim() || !ensureIdentity()) return;
    pushAction({
      op: "bill_comment",
      billId: bill.id,
      commentId: "c-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      text: text.trim(),
      jurisdiction: bill.jurisdiction || "",
      number: bill.number || "",
      companionBills: companionBillsText(bill),
      title: bill.title || "",
      issue: bill.issue || "",
      statusLatest: billStatusLatest(bill),
      url: bill.official_url || ""
    });
    toast("Comment posted as " + currentActor());
  }

  // ----- News & Buzz -----
  function newsItems() {
    return (news && Array.isArray(news.items)) ? news.items : [];
  }

  function findNewsById(id) {
    return newsItems().find(function (it) { return it.id === id; }) || null;
  }

  function newsMatches(it) {
    if (newsFilter.issue !== "all" && it.issue !== newsFilter.issue) return false;
    if (newsFilter.unseenOnly && getMyNewsVote(it.id)) return false;
    if (newsFilter.splitOnly && !isNewsSplit(it.id)) return false;
    if (newsFilter.search) {
      var q = newsFilter.search.toLowerCase();
      var cTxt = getNewsComments(it.id).map(function (c) { return c.person + " " + c.text; }).join(" ");
      var hay = [it.title, it.source, it.issue, it.summary, cTxt].join(" ").toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  }

  function renderNewsVotesHtml(articleId) {
    var votes = getNewsVotesList(articleId);
    var split = isNewsSplit(articleId);
    if (!votes.length) {
      return '<div class="team-votes-box"><p class="rail-section-label">Team votes</p><p class="votes-empty">Not reviewed yet</p></div>';
    }
    var html = '<div class="team-votes-box' + (split ? " is-split" : "") + '">';
    html += '<p class="rail-section-label">' + (split ? "&#9889; Team split — both choices" : "Team votes") + "</p>";
    html += '<ul class="vote-list">';
    votes.forEach(function (v) {
      var lbl = v.decision === "saved" ? "Share" : "Skip";
      var cls = v.decision === "saved" ? "choice-priority" : "choice-watch";
      html += '<li class="vote-row"><span class="vote-person">' + esc(v.person) + '</span>' +
        '<span><span class="vote-choice ' + cls + '">' + esc(lbl) + '</span> ' +
        '<span class="vote-date">' + esc(formatShortDate(v.timestamp)) + "</span></span></li>";
    });
    html += "</ul></div>";
    return html;
  }

  function newsCard(it) {
    var ns = getNewsState(it);
    var myVote = getMyNewsVote(it.id);
    var split = isNewsSplit(it.id);
    var comments = getNewsComments(it.id);
    var isKb = kbActiveId === it.id;
    var cls = ["card", "news-card", "triage-is-" + ns];
    if (split) cls.push("is-split");
    if (isKb) cls.push("is-kb-active");

    var html = '<div class="swipe-wrap" data-news-id="' + esc(it.id) + '">' +
      '<div class="swipe-bg" aria-hidden="true"><span class="swipe-hint swipe-hint-priority">&rarr; Share</span><span class="swipe-hint swipe-hint-watch">Skip &larr;</span></div>' +
      '<article class="' + cls.join(" ") + '" id="news-' + esc(it.id) + '" data-card-id="' + esc(it.id) + '">' +
      '<div class="card-grid"><div class="card-main">';

    html += '<div class="card-top">';
    if (it.source) html += '<span class="badge jurisdiction">' + esc(it.source) + "</span>";
    if (it.type) html += '<span class="badge">' + esc(it.type) + "</span>";
    if (it.issue) html += '<span class="badge issue">' + issueDotHtml(it.issue) + esc(it.issue) + "</span>";
    if (split) html += '<span class="badge split-badge">&#9889; Split vote</span>';
    html += "</div>";

    html += '<h3 class="title">' + esc(it.title) + "</h3>";
    if (it.summary) html += '<p class="summary">' + esc(it.summary) + "</p>";
    html += '<p class="meta-line"><strong>Published:</strong> ' + esc(it.publishedDate ? readableDate(it.publishedDate) : "Recent") +
      (it.url ? ' &middot; <a href="' + esc(it.url) + '" target="_blank" rel="noopener">Open article &#8599;</a>' : "") + "</p>";
    html += renderCommentsHtml("news", it.id, comments);

    html += '</div><aside class="card-rail" aria-label="News triage controls">';
    html += '<div><p class="rail-section-label">Triage decision</p><div class="triage-btn-stack">' +
      '<button type="button" class="triage-action-btn btn-priority' + (myVote === "saved" ? " is-active" : "") + '" data-news-triage="saved" data-news-id="' + esc(it.id) + '" aria-pressed="' + (myVote === "saved") + '">&#10003; Share</button>' +
      '<button type="button" class="triage-action-btn btn-watch' + (myVote === "skipped" ? " is-active" : "") + '" data-news-triage="skipped" data-news-id="' + esc(it.id) + '" aria-pressed="' + (myVote === "skipped") + '">&#10005; Skip</button>' +
      (myVote ? '<button type="button" class="triage-action-btn btn-clear" data-news-triage="review" data-news-id="' + esc(it.id) + '">&#8634; Clear my vote</button>' : "") +
      "</div></div>";
    html += renderNewsVotesHtml(it.id);
    html += "</aside></div></article></div>";
    return html;
  }

  function moveNewsTriage(item, decision, withUndo) {
    if (!item || !ensureIdentity()) return;
    var prev = getMyNewsVote(item.id) || "review";
    if (prev === decision) return;
    pushAction({
      op: "news_triage",
      articleId: item.id,
      decision: decision,
      dateAdded: todayCT(),
      title: item.title || "",
      source: item.source || "",
      publishedDate: item.publishedDate || "",
      issue: item.issue || "",
      url: item.url || ""
    });
    var lbl = decision === "saved" ? "Share" : (decision === "skipped" ? "Skip" : "Needs Review");
    if (withUndo) {
      undoToast("Article → " + lbl + " (" + currentActor() + ")", function () {
        moveNewsTriage(item, prev, false);
      });
    } else {
      toast("Article → " + lbl);
    }
  }

  function addNewsComment(item, text) {
    if (!item || !text.trim() || !ensureIdentity()) return;
    pushAction({
      op: "news_comment",
      articleId: item.id,
      commentId: "nc-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      text: text.trim(),
      dateAdded: todayCT(),
      title: item.title || "",
      source: item.source || "",
      publishedDate: item.publishedDate || "",
      issue: item.issue || "",
      url: item.url || ""
    });
    toast("Note posted as " + currentActor());
  }

  function renderNewsBuzz() {
    var items = newsItems();
    var counts = { review: 0, saved: 0, skipped: 0, all: items.length };
    var unseen = 0, splits = 0;
    items.forEach(function (it) {
      var s = getNewsState(it);
      if (counts[s] != null) counts[s] += 1;
      if (!getMyNewsVote(it.id)) unseen += 1;
      if (isNewsSplit(it.id)) splits += 1;
    });
    ["review", "saved", "skipped", "all"].forEach(function (k) {
      var el = document.querySelector('[data-news-count="' + k + '"]');
      if (el) el.textContent = "(" + counts[k] + ")";
    });
    var nc = document.getElementById("news-count");
    if (nc) { nc.textContent = String(counts.review); nc.hidden = counts.review === 0; }

    var nu = document.getElementById("news-unseen-chip");
    if (nu) { nu.textContent = "Not yet seen by me (" + unseen + ")"; nu.classList.toggle("active", newsFilter.unseenOnly); nu.setAttribute("aria-pressed", String(newsFilter.unseenOnly)); }
    var ns = document.getElementById("news-split-chip");
    if (ns) { ns.innerHTML = "&#9889; Split votes (" + splits + ")"; ns.className = "chip chip-split" + (newsFilter.splitOnly ? " active" : ""); ns.setAttribute("aria-pressed", String(newsFilter.splitOnly)); }

    var copyBtn = document.getElementById("copy-saved-news");
    if (copyBtn) copyBtn.hidden = counts.saved === 0;

    var filtered = items.filter(function (it) {
      if (newsFilter.tab !== "all" && getNewsState(it) !== newsFilter.tab) return false;
      return newsMatches(it);
    });

    var rc = document.getElementById("news-result-count");
    if (rc) rc.textContent = "Showing " + filtered.length + " of " + items.length + " articles";

    var listEl = document.getElementById("news-buzz-list");
    if (!listEl) return;
    if (!filtered.length) {
      listEl.innerHTML = '<div class="caught-up"><h3>All caught up!</h3><p>No articles in this view right now.</p></div>';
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

  // ----- Team Activity Tab -----
  function renderTeamTab() {
    var bills = (data && data.bills) || [];
    var byAssignee = {};
    sharedState.roster.forEach(function (n) { byAssignee[n] = 0; });
    var unassigned = 0;
    var mondayBills = [];
    var splitBills = [];

    bills.forEach(function (b) {
      var a = getAssignee(b);
      if (a) byAssignee[a] = (byAssignee[a] || 0) + 1;
      else unassigned += 1;
      if (isDiscussMonday(b)) mondayBills.push(b);
      if (isBillSplit(b.id)) splitBills.push(b);
    });

    var assignEl = document.getElementById("team-assignees-list");
    if (assignEl) {
      var rows = sharedState.roster.map(function (name) {
        return '<button type="button" class="summary-row-btn" data-team-filter-assignee="' + esc(name) + '"><span>' + esc(name) + '</span><span class="summary-pill">' + (byAssignee[name] || 0) + "</span></button>";
      });
      rows.push('<button type="button" class="summary-row-btn" data-team-filter-assignee="__unassigned"><span>Unassigned</span><span class="summary-pill">' + unassigned + "</span></button>");
      assignEl.innerHTML = rows.join("");
    }

    var monEl = document.getElementById("team-monday-list");
    if (monEl) {
      if (!mondayBills.length) {
        monEl.innerHTML = '<p class="votes-empty">No bills flagged for Monday discussion yet.</p>';
      } else {
        monEl.innerHTML = mondayBills.map(function (b) {
          var a = getAssignee(b);
          return '<button type="button" class="summary-row-btn" data-jump-bill="' + esc(b.id) + '"><span>' + esc(billShortName(b)) + (a ? " · " + esc(a) : "") + '</span><span class="summary-pill">View</span></button>';
        }).join("");
      }
    }

    var splEl = document.getElementById("team-splits-list");
    if (splEl) {
      if (!splitBills.length) {
        splEl.innerHTML = '<p class="votes-empty">No split votes right now.</p>';
      } else {
        splEl.innerHTML = splitBills.map(function (b) {
          return '<button type="button" class="summary-row-btn" data-jump-bill="' + esc(b.id) + '"><span>' + esc(billShortName(b)) + '</span><span class="summary-pill">Split</span></button>';
        }).join("");
      }
    }

    var tc = document.getElementById("team-count");
    if (tc) {
      var badgeN = mondayBills.length + splitBills.length;
      tc.textContent = String(badgeN);
      tc.hidden = badgeN === 0;
    }

    var feedEl = document.getElementById("team-activity-feed");
    if (feedEl) {
      var acts = sharedState.activity || [];
      if (!acts.length) {
        feedEl.innerHTML = '<p class="votes-empty">No team activity recorded yet.</p>';
      } else {
        feedEl.innerHTML = acts.slice(0, 60).map(function (a) {
          var itemHtml = (a.itemType === "Bill" && a.itemId)
            ? '<button type="button" class="activity-item-link" data-jump-bill="' + esc(a.itemId) + '">' + esc(a.item || a.itemId) + "</button>"
            : "<strong>" + esc(a.item || "") + "</strong>";
          return '<div class="activity-row"><div class="activity-main"><span class="activity-person">' + esc(a.person || "Team") + "</span> " +
            esc(a.action || "") + " &middot; " + itemHtml +
            (a.details ? ' <span class="meta-line">— ' + esc(a.details) + "</span>" : "") +
            '</div><span class="activity-time">' + esc(formatShortTime(a.timestamp)) + "</span></div>";
        }).join("");
      }
    }
  }

  function renderAll() {
    renderBills();
    renderNewsBuzz();
    renderTeamTab();
  }

  // ----- Tabs & Routing -----
  function setTab(tab) {
    if (["bills", "news", "team"].indexOf(tab) === -1) tab = "bills";
    currentTab = tab;
    ["bills", "news", "team"].forEach(function (t) {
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
  }

  function jumpToBill(billId) {
    state.triageTab = "all";
    state.search = "";
    state.jurisdiction = "all";
    state.assignee = "all";
    state.issue = "all";
    state.unseenOnly = false;
    state.discussOnly = false;
    state.flaggedOnly = false;
    state.splitOnly = false;
    state.stance = "all";
    state.stage = "all";
    syncFilterControlsToState();
    setTab("bills");
    kbActiveId = billId;
    renderBills();
    var el = document.getElementById(billId);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function syncFilterControlsToState() {
    var s = document.getElementById("search"); if (s) s.value = state.search;
    var j = document.getElementById("jurisdiction"); if (j) j.value = state.jurisdiction;
    var a = document.getElementById("assignee-filter"); if (a) a.value = state.assignee;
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

  // ----- Mobile Swipe Binding -----
  function bindSwipeContainer(listId, idAttr, onRight, onLeft) {
    var list = document.getElementById(listId);
    if (!list) return;
    var swipe = null;
    function ignore(el) {
      return !!(el && el.closest("button, a, input, textarea, select, label, summary, form"));
    }
    list.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" || e.button !== 0 || ignore(e.target)) return;
      var wrap = e.target.closest(".swipe-wrap");
      if (!wrap) return;
      var cardEl = wrap.querySelector(".card");
      swipe = { wrap: wrap, card: cardEl, id: wrap.getAttribute(idAttr), x0: e.clientX, y0: e.clientY, dx: 0, axis: "" };
    });
    list.addEventListener("pointermove", function (e) {
      if (!swipe) return;
      var dx = e.clientX - swipe.x0;
      var dy = e.clientY - swipe.y0;
      if (!swipe.axis) {
        if (Math.abs(dx) < 14 && Math.abs(dy) < 14) return;
        swipe.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      }
      if (swipe.axis !== "x") return;
      swipe.dx = dx;
      swipe.card.style.transition = "none";
      swipe.card.style.transform = "translateX(" + dx + "px)";
      swipe.wrap.classList.toggle("swiping-right", dx > 20);
      swipe.wrap.classList.toggle("swiping-left", dx < -20);
    });
    function finishSwipe(cancelled) {
      if (!swipe) return;
      var s = swipe;
      swipe = null;
      s.card.style.transition = "";
      s.card.style.transform = "";
      s.wrap.classList.remove("swiping-right", "swiping-left");
      if (cancelled || s.axis !== "x") return;
      var thresh = Math.max(80, s.wrap.offsetWidth * 0.25);
      if (Math.abs(s.dx) < thresh) return;
      if (s.dx > 0) onRight(s.id);
      else onLeft(s.id);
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

  // ----- Event Binding -----
  function bindEvents() {
    // Header controls
    document.getElementById("identity-btn").addEventListener("click", function () { openIdentityModal(false); });
    document.getElementById("identity-modal-close").addEventListener("click", closeIdentityModal);
    document.getElementById("identity-modal").addEventListener("click", function (e) {
      if (e.target.id === "identity-modal" && activePerson) closeIdentityModal();
    });
    document.getElementById("sync-status-btn").addEventListener("click", function () { pullFromGoogle(false); });
    document.getElementById("team-sync-now").addEventListener("click", function () { pullFromGoogle(false); });
    document.getElementById("lock-btn").addEventListener("click", lockNow);

    // Roster picker & management
    document.getElementById("roster-picker").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-pick-person]");
      if (!btn) return;
      setActivePerson(btn.dataset.pickPerson);
      closeIdentityModal();
      toast("Signed in as " + activePerson);
    });
    document.getElementById("roster-add-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var inp = document.getElementById("roster-add-input");
      var name = (inp.value || "").trim();
      if (!name) return;
      inp.value = "";
      pushAction({ op: "roster_add", name: name });
      setActivePerson(name);
      toast("Added " + name + " to the team roster");
    });
    document.getElementById("roster-rename-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var oldName = document.getElementById("roster-rename-select").value;
      var inp = document.getElementById("roster-rename-input");
      var newName = (inp.value || "").trim();
      if (!oldName || !newName || oldName === newName) return;
      inp.value = "";
      pushAction({ op: "roster_rename", oldName: oldName, newName: newName });
      renderRosterModal();
      toast("Renamed " + oldName + " → " + newName);
    });
    document.getElementById("sync-url-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var val = (document.getElementById("sync-url-input").value || "").trim();
      try {
        if (val) localStorage.setItem(SYNC_URL_OVERRIDE_KEY, val);
        else localStorage.removeItem(SYNC_URL_OVERRIDE_KEY);
      } catch (err) { /* ignore */ }
      toast(val ? "Saved custom sync URL — syncing..." : "Cleared custom sync URL");
      pullFromGoogle(false);
    });

    // Main site tabs
    document.querySelectorAll(".site-tabs .tab").forEach(function (a) {
      a.addEventListener("click", function (e) {
        e.preventDefault();
        setTab(a.getAttribute("href").replace("#", ""));
      });
    });

    // Issue stacked bar chart click
    document.getElementById("issue-chart").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-chart-issue]");
      if (!btn) return;
      var iss = btn.dataset.chartIssue;
      state.issue = (state.issue === iss) ? "all" : iss;
      syncFilterControlsToState();
      renderBills();
    });

    // Bill filters
    document.getElementById("search").addEventListener("input", function (e) { state.search = e.target.value.trim(); renderBills(); });
    document.getElementById("jurisdiction").addEventListener("change", function (e) { state.jurisdiction = e.target.value; renderBills(); });
    document.getElementById("assignee-filter").addEventListener("change", function (e) { state.assignee = e.target.value; renderBills(); });
    document.getElementById("sort").addEventListener("change", function (e) { state.sort = e.target.value; renderBills(); });

    document.getElementById("issue-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-issue]"); if (!c) return;
      state.issue = c.dataset.issue; syncFilterControlsToState(); renderBills();
    });
    document.getElementById("stance-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-stance]"); if (!c) return;
      state.stance = c.dataset.stance; syncFilterControlsToState(); renderBills();
    });
    document.getElementById("stage-chips").addEventListener("click", function (e) {
      var c = e.target.closest("[data-stage]"); if (!c) return;
      state.stage = c.dataset.stage; syncFilterControlsToState(); renderBills();
    });

    document.getElementById("unseen-chip").addEventListener("click", function () {
      if (!ensureIdentity()) return;
      state.unseenOnly = !state.unseenOnly;
      if (state.unseenOnly && state.triageTab === "inbox") {
        state.triageTab = "all";
        syncFilterControlsToState();
      }
      renderBills();
    });
    document.getElementById("discuss-chip").addEventListener("click", function () {
      state.discussOnly = !state.discussOnly;
      if (state.discussOnly && state.triageTab === "inbox") {
        state.triageTab = "all";
        syncFilterControlsToState();
      }
      renderBills();
    });
    document.getElementById("flagged-chip").addEventListener("click", function () {
      state.flaggedOnly = !state.flaggedOnly;
      if (state.flaggedOnly && state.triageTab === "inbox") {
        state.triageTab = "all";
        syncFilterControlsToState();
      }
      renderBills();
    });
    document.getElementById("split-chip").addEventListener("click", function () {
      state.splitOnly = !state.splitOnly;
      if (state.splitOnly && state.triageTab === "inbox") {
        state.triageTab = "all";
        syncFilterControlsToState();
      }
      renderBills();
    });

    document.getElementById("triage-tabs").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-triage-tab]"); if (!btn) return;
      state.triageTab = btn.dataset.triageTab;
      syncFilterControlsToState();
      renderBills();
    });

    // Bill list delegated actions
    var billList = document.getElementById("bill-list");
    billList.addEventListener("click", function (e) {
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
        state.search = ""; state.jurisdiction = "all"; state.assignee = "all"; state.issue = "all";
        state.unseenOnly = false; state.discussOnly = false; state.flaggedOnly = false; state.splitOnly = false;
        state.stance = "all"; state.stage = "all"; state.triageTab = "all";
        syncFilterControlsToState(); renderBills(); return;
      }
      var tBtn = e.target.closest("[data-bill-triage]");
      if (tBtn) {
        var b = findBillById(tBtn.dataset.billId);
        moveBillTriage(b, tBtn.dataset.billTriage, true);
        return;
      }
      var mBtn = e.target.closest("[data-bill-monday]");
      if (mBtn) {
        var bm = findBillById(mBtn.dataset.billMonday);
        updateBillMeta(bm, { discussMonday: !isDiscussMonday(bm) });
        toast(isDiscussMonday(bm) ? "Added to Discuss Monday" : "Removed from Discuss Monday");
        return;
      }
      var fBtn = e.target.closest("[data-bill-flag]");
      if (fBtn) {
        var bf = findBillById(fBtn.dataset.billFlag);
        updateBillMeta(bf, { important: !isFlagged(bf) });
        toast(isFlagged(bf) ? "Marked Important" : "Removed Important flag");
        return;
      }
    });
    billList.addEventListener("change", function (e) {
      var sel = e.target.closest("[data-bill-assignee]");
      if (!sel) return;
      var b = findBillById(sel.dataset.billAssignee);
      updateBillMeta(b, { assignee: sel.value });
      toast(billShortName(b) + " assigned to " + (sel.value || "Unassigned"));
    });
    billList.addEventListener("submit", function (e) {
      var form = e.target.closest(".comment-form");
      if (!form) return;
      e.preventDefault();
      var inp = form.querySelector(".comment-input");
      var text = (inp && inp.value || "").trim();
      if (!text) return;
      var b = findBillById(form.dataset.commentId);
      inp.value = "";
      addBillComment(b, text);
    });

    // News filters & actions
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
    document.getElementById("news-unseen-chip").addEventListener("click", function () {
      if (!ensureIdentity()) return;
      newsFilter.unseenOnly = !newsFilter.unseenOnly;
      if (newsFilter.unseenOnly && newsFilter.tab === "review") newsFilter.tab = "all";
      renderNewsBuzz();
    });
    document.getElementById("news-split-chip").addEventListener("click", function () {
      newsFilter.splitOnly = !newsFilter.splitOnly;
      if (newsFilter.splitOnly && newsFilter.tab === "review") newsFilter.tab = "all";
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
      var it = findNewsById(btn.dataset.newsId);
      moveNewsTriage(it, btn.dataset.newsTriage, true);
    });
    newsListEl.addEventListener("submit", function (e) {
      var form = e.target.closest(".comment-form");
      if (!form) return;
      e.preventDefault();
      var inp = form.querySelector(".comment-input");
      var text = (inp && inp.value || "").trim();
      if (!text) return;
      var it = findNewsById(form.dataset.commentId);
      inp.value = "";
      addNewsComment(it, text);
    });

    document.getElementById("copy-saved-news").addEventListener("click", function () {
      var saved = newsItems().filter(function (it) { return getNewsState(it) === "saved"; });
      var lines = saved.map(function (it) { return "- " + it.title + " (" + (it.source || "News") + ") — " + (it.url || ""); });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(lines.join("\n")).then(function () { toast("Copied " + saved.length + " articles to clipboard"); });
      }
    });

    // Team tab clicks
    document.getElementById("panel-team").addEventListener("click", function (e) {
      var aBtn = e.target.closest("[data-team-filter-assignee]");
      if (aBtn) {
        state.assignee = aBtn.dataset.teamFilterAssignee;
        state.triageTab = "all";
        syncFilterControlsToState();
        setTab("bills");
        renderBills();
        return;
      }
      var jBtn = e.target.closest("[data-jump-bill]");
      if (jBtn) {
        jumpToBill(jBtn.dataset.jumpBill);
      }
    });

    // Mobile swipe gestures
    bindSwipeContainer("bill-list", "data-bill-id",
      function (id) { moveBillTriage(findBillById(id), "priority", true); },
      function (id) { moveBillTriage(findBillById(id), "watch", true); }
    );
    bindSwipeContainer("news-buzz-list", "data-news-id",
      function (id) { moveNewsTriage(findNewsById(id), "saved", true); },
      function (id) { moveNewsTriage(findNewsById(id), "skipped", true); }
    );

    // Desktop keyboard shortcuts
    document.addEventListener("keydown", function (e) {
      var modal = document.getElementById("identity-modal");
      if (modal && !modal.hidden) {
        if (e.key === "Escape" && activePerson) closeIdentityModal();
        return;
      }
      if (e.target && e.target.closest("input, textarea, select, [contenteditable]")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (currentTab !== "bills" && currentTab !== "news") return;

      var container = document.getElementById(currentTab === "bills" ? "bill-list" : "news-buzz-list");
      if (!container) return;
      var cards = Array.prototype.slice.call(container.querySelectorAll(".card[data-card-id]"));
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

      if (idx === -1) {
        idx = 0;
        kbActiveId = cards[0].dataset.cardId;
      }
      var activeId = cards[idx].dataset.cardId;

      if (currentTab === "bills") {
        var b = findBillById(activeId);
        if (!b) return;
        if (e.key === "ArrowRight" || e.key === "p" || e.key === "P") { e.preventDefault(); moveBillTriage(b, "priority", true); }
        else if (e.key === "ArrowLeft" || e.key === "w" || e.key === "W") { e.preventDefault(); moveBillTriage(b, "watch", true); }
        else if (e.key === "m" || e.key === "M") { e.preventDefault(); updateBillMeta(b, { discussMonday: !isDiscussMonday(b) }); toast(isDiscussMonday(b) ? "Added to Discuss Monday" : "Removed from Discuss Monday"); }
        else if (e.key === "f" || e.key === "F") { e.preventDefault(); updateBillMeta(b, { important: !isFlagged(b) }); toast(isFlagged(b) ? "Marked Important" : "Removed Important flag"); }
      } else if (currentTab === "news") {
        var it = findNewsById(activeId);
        if (!it) return;
        if (e.key === "ArrowRight" || e.key === "s" || e.key === "S") { e.preventDefault(); moveNewsTriage(it, "saved", true); }
        else if (e.key === "ArrowLeft" || e.key === "x" || e.key === "X") { e.preventDefault(); moveNewsTriage(it, "skipped", true); }
      }
    });

    // Auto-sync when tab becomes visible & periodic polling
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) pullFromGoogle(true);
    });
    setInterval(function () {
      if (!document.hidden) pullFromGoogle(true);
    }, 45000);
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

  // ----- Tracker Startup -----
  function startTracker(payload) {
    data = payload.bills || { bills: [] };
    news = payload.news || { items: [], posts: [] };
    var cfg = payload.config || {};
    syncWebhookUrl = String(cfg.syncWebhookUrl || payload.syncWebhookUrl || "").trim();
    syncToken = String(cfg.syncToken || "").trim();
    sheetUrl = String(cfg.sheetUrl || DEFAULT_SHEET_URL).trim();

    loadLocalState();

    var tpl = document.getElementById("app-template");
    var lockScreen = document.getElementById("lock-screen");
    if (lockScreen) lockScreen.hidden = true;
    document.body.classList.remove("locked");
    document.title = "National Companion Animal Bill Action Tracker";

    var frag = tpl.content.cloneNode(true);
    document.body.insertBefore(frag, document.getElementById("toast"));

    var sl = document.getElementById("sheet-link-btn");
    if (sl) sl.href = sheetUrl;
    var ssl = document.getElementById("sync-sheet-link");
    if (ssl) ssl.href = sheetUrl;

    var idLbl = document.getElementById("identity-label");
    if (idLbl) idLbl.textContent = activePerson || "Choose who you are";

    var upd = document.getElementById("updated");
    if (upd && data.updated) upd.textContent = "Bill data last refreshed: " + data.updated;
    var nUpd = document.getElementById("news-updated");
    if (nUpd && news.updated) nUpd.textContent = "Updated: " + news.updated;

    buildJurisdictions();
    buildIssueChart();
    renderChangelog();
    bindEvents();

    var initialHash = (location.hash || "").replace("#", "");
    setTab(initialHash || "bills");
    renderAll();

    if (!activePerson) {
      openIdentityModal(true);
    }
    pullFromGoogle(true);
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

  function bindLockForm(env) {
    var form = document.getElementById("lock-form");
    var pwInput = document.getElementById("lock-password");
    var remInput = document.getElementById("lock-remember");
    var btn = document.getElementById("unlock-btn");
    if (!form) return;
    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      var pw = pwInput.value;
      if (!pw) { setLockError("Enter the password."); return; }
      setLockError("");
      btn.disabled = true;
      btn.textContent = "Unlocking...";
      try {
        var dk = await deriveKey(pw, env);
        var payload = await decryptWith(dk.key, env);
        saveStored({ key: dk.rawB64, salt: env.salt }, !!(remInput && remInput.checked));
        startTracker(payload);
      } catch (err) {
        setLockError("Incorrect password. Please try again.");
        btn.disabled = false;
        btn.textContent = "Unlock";
        pwInput.select();
      }
    });
  }

  async function init() {
    try {
      var env = await loadEnvelope();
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
      bindLockForm(env);
    } catch (err) {
      setLockError("Could not load tracker data. Refresh the page to try again.");
    }
  }

  init();
})();
