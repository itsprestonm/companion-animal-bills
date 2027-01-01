(function () {
  "use strict";

  var landscape = null, mapping = null, privateData = {}, alliesPublic = [];
  var billIndex = {}, cache = {}, initialized = false, selectedIssue = "", selectedState = "";
  var renderMap = null, showStateBills = null, cacheByBillState = {};
  var LS = "https://docs.google.com/spreadsheets/d/1XrUDGGVqeQlijdmhuA-2Hld85PpllalCJ7lnIsqAunA/edit";
  var PS = "https://docs.google.com/spreadsheets/d/1DDGneTMF_zSS4O5Jk6PupEix-peW-YXOyWWpzD4EQrM/edit";
  var COLORS = {
    "Yes": ["#166534", "#ffffff"],
    "Partial": ["#fde68a", "#422006"],
    "No": ["#e2e8f0", "#334155"],
    "Preempts": ["#6d28d9", "#ffffff"],
    "Unclear": ["#bfdbfe", "#1e3a8a"]
  };
  var NO_LAW = {
    housing: "State has no statewide pet-inclusive housing law identified",
    bsl: "State does not preempt local BSL",
    declaw: "State has no declaw law",
    retail: "State has no statewide retail pet sale ban",
    telemedicine: "State is listed as No for veterinary telemedicine / VCPR",
    community_cats: "State has no statewide community cat / TNR law identified",
    spay_neuter: "State has no dedicated statewide spay/neuter funding program identified",
    insurance: "State has no pet-insurance-specific law identified"
  };
  var rules = [];

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function safeUrl(u) {
    u = String(u || "").trim();
    return /^https?:\/\//i.test(u) ? u : "";
  }
  function link(u, text) {
    u = safeUrl(u);
    return u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(text) + "</a>" : esc(text);
  }
  function uniq(a) { return a.filter(function (v, i) { return v && a.indexOf(v) === i; }); }
  function ready() { return !!(initialized && landscape && mapping); }
  function abbr(state) {
    if (!landscape || !state) return "";
    if (landscape.states[state]) return state;
    return Object.keys(landscape.states).find(function (k) { return landscape.states[k].name === state; }) || "";
  }
  function issueLabel(id) {
    var x = landscape && landscape.issues.find(function (i) { return i.id === id; });
    return x ? x.label : id;
  }
  function polls() { return (privateData.polling && privateData.polling.polls) || []; }
  function dateLabel(d) {
    if (!d) return "";
    var p = String(d).split("-");
    if (p.length !== 3) return d;
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return (months[Number(p[1]) - 1] || p[1]) + " " + Number(p[2]) + ", " + p[0];
  }
  function asOf() {
    return (landscape && landscape.as_of) || privateData.as_of || "";
  }
  function noteHtml() {
    if (!initialized || (!landscape && !privateData.as_of)) return "";
    var ld = landscape && landscape.as_of, pd = privateData.polling && privateData.polling.as_of;
    var text = "Reference data as of " + dateLabel(ld || pd);
    if (ld && pd && ld !== pd) text = "Reference data: laws as of " + dateLabel(ld) + "; polling as of " + dateLabel(pd);
    return esc(text) + " · " + link((landscape && landscape.source) || LS, "50-state law landscape") +
      " · " + link((privateData.polling && privateData.polling.source) || PS, "Polling bank");
  }

  function topicMapping(topic) {
    if (!mapping) return null;
    if (Object.prototype.hasOwnProperty.call(mapping.topics, topic)) return mapping.topics[topic];
    var key = Object.keys(mapping.topics).find(function (k) { return k.toLowerCase() === String(topic || "").toLowerCase(); });
    return key ? mapping.topics[key] : null;
  }

  function classify(b) {
    var id = String(b.id || "");
    if (id && cache[id] && cache[id].bill === b) return cache[id];
    var topic = topicMapping(b.issue) || { issues: [], polls: [] };
    var title = String(b.title || "");
    var summary = String(b.summary || "");
    var titleRules = rules.filter(function (r) { return r.re.test(title); });
    var allRules = titleRules.concat(rules.filter(function (r) {
      return titleRules.indexOf(r) === -1 && r.re.test(summary);
    }));

    var issues = [], pollTopics = [];
    // The tracker topic is primary. A more specific keyword in the title selects
    // the polling topic for broader categories such as Vet Access to Care.
    if (!topic.issues_require_keyword) issues = issues.concat(topic.issues || []);
    if (topic.issues_require_keyword) {
      // Only the more specific landscape issue should override this topic's polling.
      if (allRules.some(function (r) { return r.issues.some(function (i) { return (topic.issues || []).indexOf(i) !== -1; }); })) {
        (topic.issues || []).forEach(function (i) { pollTopics.push(mapping.issue_polls[i]); });
      }
    } else if (!(topic.polls || []).length) {
      allRules.forEach(function (r) { pollTopics = pollTopics.concat(r.polls || []); });
    }
    pollTopics = pollTopics.concat(topic.polls || []);
    allRules.forEach(function (r) {
      issues = issues.concat(r.issues || []);
      pollTopics = pollTopics.concat(r.polls || []);
    });

    // Incidental mentions of sterilization in a different subject do not make the
    // bill about state spay/neuter funding.
    if (b.issue !== "Spay/Neuter" && issues.indexOf("spay_neuter") !== -1) {
      var spay = rules.find(function (r) { return r.id === "spay_neuter"; });
      var substantive = spay && (spay.re.test(title) || summary.split(/[.!?]\s+/).some(function (sentence) {
        return spay.re.test(sentence) && /\b(fund(?:s|ed|ing)?|grants?|appropriat\w*|vouchers?|program|subsid\w*|free|low[- ]cost)\b/i.test(sentence);
      }));
      if (!substantive) {
        issues = issues.filter(function (i) { return i !== "spay_neuter"; });
        pollTopics = pollTopics.filter(function (p) { return p !== "Spay / Neuter"; });
      }
    }

    // Community-cat bills usually mention sterilization; that alone does not mean
    // the bill concerns state spay/neuter funding.
    if (b.issue === "Community Cats" && !/\b(fund|funds|funding|grants?|appropriat\w*|vouchers?)\b/i.test(title + " " + summary)) {
      issues = issues.filter(function (i) { return i !== "spay_neuter"; });
      pollTopics = pollTopics.filter(function (p) { return p !== "Spay / Neuter"; });
    }
    issues = uniq(issues);
    pollTopics = uniq(pollTopics);
    var ab = abbr(b.jurisdiction);
    var st = ab ? landscape.states[ab] : null;
    var laws = st ? issues.filter(function (i) { return st.laws[i]; }).map(function (i) {
      return { id: i, label: issueLabel(i), law: st.laws[i] };
    }) : [];

    var poll = bestPoll(ab, pollTopics);
    var general = false;
    if (!poll && !pollTopics.length) {
      poll = bestPoll(ab, [mapping.general_poll]);
      general = !!poll;
    }
    var out = { bill: b, state: ab, issues: issues, laws: laws, pollTopics: pollTopics, poll: poll, general: general };
    if (id) cache[id] = out;
    return out;
  }

  function pollRank(p) {
    var year = Number(String(p.date || "").slice(0, 4)) || 0;
    var month = Number(String(p.date || "").slice(5, 7)) || 0;
    var score = (year - 2000) + month / 12;
    var method = String(p.methodology || "");
    if (p.tag === "Independent") score += 1.5;
    if (/probability|peer-reviewed/i.test(method)) score += 2;
    if (/gold-standard/i.test(method)) score += 3;
    if (p.tag === "Industry-sponsored" && p.topic === (mapping && mapping.general_poll)) score -= 2;
    return score;
  }
  function sortedPolls(list) {
    return list.slice().sort(function (a, b) {
      return pollRank(b) - pollRank(a) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
    });
  }
  function bestPoll(ab, topics) {
    for (var i = 0; i < topics.length; i++) {
      var st = polls().filter(function (p) { return ab && p.state === ab && p.topic === topics[i]; });
      if (st.length) return sortedPolls(st)[0];
      // A matching state poll for the preferred topic wins. Before using a national
      // poll, check whether the bill's primary topic itself has a national poll.
      var nat = polls().filter(function (p) { return p.national && p.topic === topics[i]; });
      if (nat.length) return sortedPolls(nat)[0];
    }
    return null;
  }

  function chip(status) {
    var c = COLORS[status] || ["#e2e8f0", "#334155"];
    return '<span class="ref-chip" style="background:' + c[0] + ";color:" + c[1] + '">' + esc(status || "Unknown") + "</span>";
  }
  function citationText(law) {
    var c = String(law.citation || "").trim();
    if (!c || /^none\b/i.test(c)) return law.url ? "Source" : "";
    return c;
  }
  function short(text, n) {
    text = String(text || "");
    if (text.length <= n) return text;
    var cut = text.slice(0, n - 1);
    var sp = cut.lastIndexOf(" ");
    return (sp > n * 0.65 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, "") + "…";
  }
  function citationHtml(law, compact) {
    var c = citationText(law);
    if (!c) return "";
    var shown = compact ? short(c, 90) : c;
    return safeUrl(law.url)
      ? '<a href="' + esc(safeUrl(law.url)) + '" target="_blank" rel="noopener noreferrer" title="' + esc(law.citation || "Source") + '">' + esc(shown) + "</a>"
      : esc(shown);
  }
  function gap(id, law) {
    if (!law) return "";
    var label = issueLabel(id);
    if (law.status === "Preempts") {
      if (id === "bsl") return "State preempts local BSL";
      if (id === "retail") return "State preempts local retail pet sale bans";
      return "State preempts local action: " + label;
    }
    if (law.status === "No") return NO_LAW[id] || ("State has no statewide law identified: " + label);
    if (law.status === "Partial") return "State has a partial law: " + label;
    if (law.status === "Unclear") return "Current state law is unclear: " + label;
    return "";
  }

  function normTopic(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
  var ALLY_STRENGTHS = ["authored bill", "voted yes committee", "testified", "public statement", "policy only"];
  function allyRank(p) {
    var i = ALLY_STRENGTHS.indexOf(normTopic(p.strength));
    return i < 0 ? ALLY_STRENGTHS.length : i;
  }
  function sortAllies(list) {
    return list.map(function (p, i) { return { p: p, i: i }; }).sort(function (a, b) {
      return (a.p.needs_confirmation ? 1 : 0) - (b.p.needs_confirmation ? 1 : 0) ||
        allyRank(a.p) - allyRank(b.p) || a.i - b.i;
    }).map(function (x) { return x.p; });
  }
  function flattenAllies(entries) {
    var out = [], seen = {};
    entries.forEach(function (e) {
      (e.people || []).forEach(function (p) {
        var person = typeof p === "string" ? { name: p } : p;
        if (!person) return;
        var key = normTopic((person.name || "") + " " + (person.organization || ""));
        var item = {
          _key: key, name: person.name || "", organization: person.organization || "",
          url: person.url || "", relation: person.relation || e.relation || "",
          role: person.role || "", category: person.category || "", strength: person.strength || "",
          summary: person.summary || "", needs_confirmation: !!person.needs_confirmation
        };
        if (Object.prototype.hasOwnProperty.call(seen, key)) {
          var idx = seen[key];
          if (out[idx].needs_confirmation && !item.needs_confirmation) out[idx] = item;
          return;
        }
        seen[key] = out.length;
        out.push(item);
      });
    });
    return sortAllies(out);
  }
  function allyEntries(b) {
    if (!ready() || !b) return [];
    var c = classify(b);
    var topics = [b.issue].concat(c.laws.map(function (l) { return l.label; }), c.issues, c.pollTopics).map(normTopic);
    return alliesPublic.concat(privateData.knownAllies || []).filter(function (e) {
      if (!e) return false;
      var stateOk = e.state === "*" || e.state === b.jurisdiction || (c.state && e.state === c.state);
      var t = normTopic(e.topic);
      var topicOk = e.topic === "*" || topics.indexOf(t) !== -1;
      if (!topicOk && c.state) {
        topicOk = c.issues.some(function (id) {
          var tm = topicMapping(e.topic);
          return tm && (tm.issues || []).indexOf(id) !== -1;
        });
      }
      return !!(stateOk && topicOk);
    });
  }
  function knownAllies(b) { return flattenAllies(allyEntries(b)); }
  function allyName(p) {
    return [p.name, p.organization].filter(Boolean).join(", ") + (p.relation ? " (" + p.relation + ")" : "");
  }
  function allyMeta(p) {
    return [p.role, p.category].filter(Boolean).join(" · ");
  }
  function allyList(list) {
    return '<ul class="ref-allies">' + list.map(function (p) {
      var hasDetails = p.role || p.category || p.strength || p.summary;
      if (!hasDetails) return "<li>" + link(p.url, allyName(p)) + "</li>";
      return '<li class="ref-ally" data-ally-strength="' + esc(p.strength) + '">' +
        '<div><strong>' + esc(allyName(p)) + "</strong>" +
        (p.strength ? ' <span class="ref-geo">' + esc(p.strength) + "</span>" : "") +
        (safeUrl(p.url) ? " " + link(p.url, "Source") : "") + "</div>" +
        (allyMeta(p) ? '<div class="ref-sub">' + esc(allyMeta(p)) + "</div>" : "") +
        (p.summary ? "<div>" + esc(p.summary) + "</div>" : "") + "</li>";
    }).join("") + "</ul>";
  }
  function alliesHtml(list, compact) {
    var confirmed = list.filter(function (p) { return !p.needs_confirmation; });
    var possible = list.filter(function (p) { return p.needs_confirmation; });
    var h = '<div class="ref-allies-wrap">';
    if (compact && confirmed.length > 5) {
      h += allyList(confirmed.slice(0, 5)) + '<details class="ref-ally-more"><summary>Show ' +
        (confirmed.length - 5) + " more known allies (" + confirmed.length + " total)</summary>" +
        allyList(confirmed.slice(5)) + "</details>";
    } else if (confirmed.length) {
      h += allyList(confirmed);
    }
    if (possible.length) {
      h += '<details class="ref-ally-possible"><summary>Needs confirmation (' + possible.length + ")</summary>" +
        allyList(possible) + "</details>";
    }
    return h + "</div>";
  }
  function allyDocText(p) {
    return allyName(p) +
      (p.strength ? " [" + p.strength + "]" : "") +
      (allyMeta(p) ? " — " + allyMeta(p) : "") +
      (p.summary ? " — " + p.summary : "") +
      (safeUrl(p.url) ? " Source: " + safeUrl(p.url) : "");
  }
  function stateAlliesHtml(ab) {
    var st = landscape.states[ab];
    var entries = alliesPublic.concat(privateData.knownAllies || []).filter(function (e) {
      return e && (e.state === "*" || e.state === ab || e.state === st.name);
    });
    return entries.map(function (e) {
      var list = flattenAllies([e]);
      if (!list.length) return "";
      var confirmed = list.filter(function (p) { return !p.needs_confirmation; }).length;
      var matched = Object.keys(billIndex).map(function (id) { return billIndex[id]; }).filter(function (b) {
        return abbr(b.jurisdiction) === ab && allyEntries(b).indexOf(e) !== -1;
      });
      return '<div class="ref-state-allies"><h4>Known allies — ' + esc(e.topic) + " (" + confirmed + ")</h4>" +
        '<p class="ref-sub">' + (matched.length ? "Matches " + matched.length + " tracked bill" + (matched.length === 1 ? "" : "s") + " in " + esc(st.name) + "." :
          "No current tracked bills in " + esc(st.name) + " match this topic.") +
        (e.source ? " " + link(e.source, "Allies Sheet") : "") +
        (e.as_of ? " · as of " + esc(dateLabel(e.as_of)) : "") + "</p>" +
        alliesHtml(list, false) + "</div>";
    }).join("");
  }

  function lawHtml(b, c, detail) {
    if (!c.laws.length) {
      var reason = !c.state ? "The landscape covers state laws; no state record applies to this bill." :
        "No landscape issue matches this bill's topic or description.";
      return '<span class="detail-muted">' + esc(reason) + "</span>";
    }
    return c.laws.map(function (l) {
      var law = l.law;
      var cite = citationHtml(law, !detail);
      var verified = detail && law.verified ? ' <span class="ref-verified">[' + esc(law.verified) + "]</span>" : "";
      var n = ((privateData.landscapeNotes || {})[c.state] || {})[l.id];
      var notes = detail && n && n.notes && n.notes !== law.summary ? '<div class="ref-sub">' + esc(n.notes) + "</div>" : "";
      return '<div class="ref-entry">' + chip(law.status) + " <strong>" + esc((detail ? b.jurisdiction + " — " : "") + l.label) + ":</strong> " +
        esc(law.summary) + (cite ? " " + cite : "") + verified + notes + "</div>";
    }).join("");
  }
  function gapsHtml(c) {
    return c.laws.map(function (l) { return gap(l.id, l.law); }).filter(Boolean);
  }

  function pollTags(p) {
    return '<span class="ref-geo">' + esc(p.national ? "National" : p.scope) + '</span> ' +
      '<span class="ref-source-tag">' + esc(p.tag || "Source type not specified") + "</span>";
  }
  function pollHtml(p, detail, general) {
    if (!p) return '<span class="detail-muted">No matching poll in the polling bank.</span>';
    var result = detail ? p.result : short(p.result, 260);
    return '<div class="ref-entry">' + pollTags(p) + " " +
      (general ? '<span class="detail-muted">General context:</span> ' : "") +
      esc(result) + ' <span class="ref-poll-meta">— ' + link(p.url, p.sponsor || p.pollster || "Source") +
      (p.field_dates ? " · " + esc(p.field_dates) : "") + "</span>" +
      (detail ? '<div class="ref-sub">' + esc(p.topic) + (p.pollster ? " · Pollster: " + esc(p.pollster) : "") +
        (p.sample ? " · " + esc(p.sample) : "") + "</div>" : "") +
      "</div>";
  }

  function content(b, view) {
    if (!ready()) return "";
    var c = classify(b);
    var g = gapsHtml(c);
    var allies = knownAllies(b);
    var alliesH = allies.length ? alliesHtml(allies, view === "card" || view === "compare-law") : "";
    var allyAttrs = ' data-known-allies="' + esc(b.id || "") + '"';

    if (view === "card") {
      return '<div class="ref-line"><strong class="ref-label">Current state law:</strong> ' + lawHtml(b, c, false) + "</div>" +
        '<div class="ref-line"><strong class="ref-label">Polling:</strong> ' + pollHtml(c.poll, false, c.general) + "</div>" +
        (g.length ? '<div class="ref-line ref-gap"><strong class="ref-label">Gaps:</strong> ' + esc(g.join("; ")) + "</div>" : "") +
        '<div class="ref-line"' + allyAttrs + (allies.length ? "" : " hidden") + ">" +
          (allies.length ? '<strong class="ref-label">Known allies:</strong> ' + alliesH : "") + "</div>";
    }
    if (view === "compare-law") {
      return lawHtml(b, c, true) + (g.length ? '<div class="ref-gap"><strong>Gaps:</strong> ' + esc(g.join("; ")) + "</div>" : "") +
        (allies.length ? "<div><strong>Known allies:</strong> " + alliesH + "</div>" : "");
    }
    if (view === "compare-poll") return pollHtml(c.poll, true, c.general) + '<div class="ref-sub">' + noteHtml() + "</div>";
    return '<div class="brief-sec"><h4>Current state law</h4>' + lawHtml(b, c, true) +
        (g.length ? '<p class="ref-gap"><strong>Gaps:</strong> ' + esc(g.join("; ")) + "</p>" : "") + "</div>" +
      '<div class="brief-sec"><h4>Polling</h4>' + pollHtml(c.poll, true, c.general) + "</div>" +
      (allies.length ? '<div class="brief-sec"><h4>Known allies</h4>' + alliesH + "</div>" : "") +
      '<p class="ref-asof">' + noteHtml() + "</p>";
  }

  function block(b, view) {
    if (!b || !initialized) return "";
    return '<div class="ref-block ' + (view === "card" ? "ref-card" : "") + '" data-ref-bill="' + esc(b.id || "") +
      '" data-ref-view="' + esc(view || "card") + '">' + content(b, view || "card") + "</div>";
  }

  function docSections(b) {
    if (!ready()) return [];
    var c = classify(b);
    var lawItems = c.laws.map(function (l) {
      var x = l.law;
      var cite = citationText(x);
      return b.jurisdiction + " — " + l.label + " [" + x.status + "]: " + x.summary +
        (cite ? " " + cite + (safeUrl(x.url) ? " (" + safeUrl(x.url) + ")" : "") : "") +
        (x.verified ? " [" + x.verified + "]" : "");
    });
    if (!lawItems.length) lawItems.push(!c.state ? "The landscape covers state laws; no state record applies to this bill." : "No landscape issue matches this bill's topic or description.");
    var g = gapsHtml(c);
    if (g.length) lawItems.push("Gaps: " + g.join("; "));
    var p = c.poll;
    var pollText = "No matching poll in the polling bank.";
    if (p) {
      pollText = "[" + (p.national ? "National" : p.scope) + "] [" + (p.tag || "Source type not specified") + "] " +
        (c.general ? "General context: " : "") + p.result + " — " + (p.sponsor || p.pollster || "") +
        (p.field_dates ? " · " + p.field_dates : "") + " · " + p.topic +
        (p.pollster ? " · Pollster: " + p.pollster : "") + (p.sample ? " · " + p.sample : "") +
        (safeUrl(p.url) ? " " + safeUrl(p.url) : "");
    }
    var dateText = "Reference data as of " + dateLabel(asOf());
    var pd = privateData.polling && privateData.polling.as_of;
    if (pd && landscape.as_of !== pd) dateText = "Reference data: laws as of " + dateLabel(landscape.as_of) + "; polling as of " + dateLabel(pd);
    var out = [
      { heading: "Current state law", items: lawItems },
      { heading: "Polling", text: pollText }
    ];
    var allies = knownAllies(b);
    var confirmedAllies = allies.filter(function (a) { return !a.needs_confirmation; });
    var possibleAllies = allies.filter(function (a) { return a.needs_confirmation; });
    if (confirmedAllies.length) out.push({ heading: "Known allies", items: confirmedAllies.map(allyDocText) });
    if (possibleAllies.length) out.push({ heading: "Known allies — Needs confirmation", items: possibleAllies.map(allyDocText) });
    out.push({ heading: "Reference data", text: dateText + " — 50-state law landscape: " + (landscape.source || LS) + "; Polling bank: " + ((privateData.polling && privateData.polling.source) || PS) });
    return out;
  }

  function profileHtml(name) {
    if (!ready()) return "";
    var ab = abbr(name);
    if (!ab) return "";
    var st = landscape.states[ab];
    var rows = landscape.issues.map(function (i) {
      var law = st.laws[i.id];
      if (!law) return "";
      var n = ((privateData.landscapeNotes || {})[ab] || {})[i.id];
      return "<tr" + (i.id === selectedIssue ? ' class="ref-selected"' : "") + "><th scope=\"row\">" + esc(i.label) + "</th><td>" +
        chip(law.status) + "</td><td>" + esc(law.summary) + '<div class="ref-sub">' + citationHtml(law, false) +
        (law.verified ? " · " + esc(law.verified) : "") + "</div>" +
        (n && (n.notes || n.verification_note) ? '<details><summary>Research notes</summary>' +
          (n.notes ? "<p>" + esc(n.notes) + "</p>" : "") +
          (n.verification_note ? "<p>" + esc(n.verification_note) + "</p>" : "") + "</details>" : "") +
        "</td></tr>";
    }).join("");
    var sp = polls().filter(function (p) { return p.state === ab; });
    var pollList = sp.length ? sp.map(function (p) {
      return '<div class="ref-state-poll"><strong>' + esc(p.topic) + "</strong>" + pollHtml(p, true, false) + "</div>";
    }).join("") : '<p class="detail-muted">No state-level polls for ' + esc(st.name) + " in the polling bank.</p>";
    var hasBills = Object.keys(billIndex).some(function (id) { return abbr(billIndex[id].jurisdiction) === ab; });
    return '<div class="ref-profile-head"><h4>' + esc(st.name) + ' — current state law</h4><div>' +
      (hasBills ? '<button type="button" class="btn secondary" data-ref-show-bills="' + esc(st.name) + '">Show ' + esc(st.name) + " bills</button> " : '<span class="detail-muted">No tracked bills from this state.</span> ') +
      '<button type="button" class="btn secondary" data-ref-close aria-label="Close state profile">Close</button></div></div>' +
      '<div class="ref-table-wrap"><table class="ref-table"><thead><tr><th>Issue</th><th>Status</th><th>Current law and citation</th></tr></thead><tbody>' +
      rows + "</tbody></table></div>" + stateAlliesHtml(ab) + "<h4>State polls</h4>" + pollList + '<p class="ref-asof">' + noteHtml() + "</p>";
  }

  function openState(name) {
    if (!ready()) return false;
    var ab = abbr(name);
    if (!ab || !window.TrackerFeatures || !window.TrackerFeatures.openModal) return false;
    selectedState = landscape.states[ab].name;
    var existing = document.querySelector("#tf-modal-backdrop #ref-state-profile");
    if (existing) {
      document.getElementById("tf-modal-title").textContent = selectedState + " — state profile";
      existing.innerHTML = profileHtml(selectedState);
    } else {
      window.TrackerFeatures.openModal("state-reference", selectedState + " — state profile",
        '<div class="ref-state-profile" id="ref-state-profile">' + profileHtml(selectedState) + "</div>",
        "tf-modal-wide");
    }
    var sel = document.getElementById("ref-state-select");
    if (sel) sel.value = selectedState;
    return true;
  }

  function applyMap() {
    if (!initialized) return;
    var map = document.getElementById("cc-map");
    updateNotes();
    if (!map) return;
    var controls = document.getElementById("ref-map-controls");
    var select = document.getElementById("ref-map-issue");
    var states = document.getElementById("ref-state-select");
    if (!ready()) return;
    if (controls) controls.hidden = false;
    if (select && select.options.length === 1) {
      landscape.issues.forEach(function (i) {
        var o = document.createElement("option");
        o.value = i.id; o.textContent = i.label;
        select.appendChild(o);
      });
    }
    if (select) select.value = selectedIssue;
    if (states && states.options.length === 1) {
      Object.keys(landscape.states).map(function (k) { return landscape.states[k].name; }).sort().forEach(function (n) {
        var o = document.createElement("option"); o.value = n; o.textContent = n; states.appendChild(o);
      });
    }
    var title = document.getElementById("cc-map-title");
    if (title) title.textContent = selectedIssue ? "Current state law: " + issueLabel(selectedIssue) : "Tracked bills by state";
    var meta = document.querySelector(".cc-map-card .cc-card-head .cc-card-meta");
    if (meta) meta.textContent = "Click a state for its laws and polls";
    if (!selectedIssue) return;

    var counts = {};
    Object.keys(landscape.states).forEach(function (ab) {
      var law = landscape.states[ab].laws[selectedIssue];
      if (law) counts[law.status] = (counts[law.status] || 0) + 1;
    });
    map.querySelectorAll("[data-cc-state]").forEach(function (g) {
      var ab = abbr(g.dataset.ccState);
      var law = ab && landscape.states[ab].laws[selectedIssue];
      var status = law ? law.status : "—";
      var colors = law ? (COLORS[status] || ["#e2e8f0", "#334155"]) : ["#f8fafc", "#64748b"];
      var tip = g.dataset.ccState + " — " + issueLabel(selectedIssue) + ": " + (law ? status + ". " + law.summary : "No state record");
      g.setAttribute("aria-label", tip);
      g.dataset.refStatus = status;
      var rect = g.querySelector("rect");
      if (rect) { rect.setAttribute("fill", colors[0]); rect.setAttribute("stroke", "#94a3b8"); }
      var texts = g.querySelectorAll("text");
      texts.forEach(function (t) { t.setAttribute("fill", colors[1]); });
      if (texts[1]) {
        texts[1].textContent = status;
        texts[1].setAttribute("font-size", status.length > 5 ? "9" : "11");
      }
      if (texts[0]) texts[0].setAttribute("font-size", "14");
      var tt = g.querySelector("title");
      if (tt) tt.textContent = tip;
    });
    var svg = map.querySelector("svg");
    if (svg) svg.setAttribute("aria-label", "Interactive US map showing current state law: " + issueLabel(selectedIssue));
    var lg = document.getElementById("cc-map-legend");
    if (lg) {
      lg.innerHTML = Object.keys(counts).sort(function (a, b) {
        var order = Object.keys(COLORS);
        return order.indexOf(a) - order.indexOf(b);
      }).map(function (s) { return '<span class="ref-legend-item">' + chip(s) + " " + counts[s] + "</span>"; }).join("");
    }
  }

  function updateNotes() {
    document.querySelectorAll("[data-ref-asof]").forEach(function (el) {
      var h = noteHtml();
      if (el.innerHTML !== h) el.innerHTML = h;
      el.hidden = !h;
    });
  }

  function refresh() {
    if (!ready()) return;
    document.querySelectorAll(".ref-block[data-ref-bill]").forEach(function (el) {
      var b = billIndex[el.dataset.refBill];
      if (b) el.innerHTML = content(b, el.dataset.refView);
    });
    updateNotes();
    if (renderMap && document.querySelector("#cc-map svg, #cc-map .cc-tile")) renderMap();
    else applyMap();
    if (selectedState && document.querySelector("#tf-modal-backdrop #ref-state-profile")) openState(selectedState);
  }

  function getJson(url) {
    return fetch(url, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("Could not load " + url + " (HTTP " + r.status + ")");
      return r.json();
    });
  }
  var loading = Promise.all([
    getJson("data/law_landscape.json"),
    getJson("data/reference_mapping.json"),
    getJson("data/known_allies.json")
  ]).then(function (v) {
    landscape = v[0]; mapping = v[1]; alliesPublic = (v[2] && v[2].entries) || [];
    rules = (mapping.rules || []).map(function (r) {
      return { id: r.id, issues: r.issues || [], polls: r.polls || [], re: new RegExp(r.pattern, "i") };
    });
    cache = {};
    refresh();
  }).catch(function (e) {
    console.error(e);
    document.querySelectorAll("[data-ref-asof]").forEach(function (el) {
      el.hidden = false;
      el.textContent = "Reference data could not be loaded. Refresh the page to try again.";
    });
  });

  function init(payload, callbacks) {
    initialized = true;
    cache = {};
    billIndex = {};
    ((payload.bills && payload.bills.bills) || []).forEach(function (b) { billIndex[String(b.id)] = b; });
    privateData = (payload.config && payload.config.referenceData) || {};
    renderMap = callbacks && callbacks.renderMap;
    showStateBills = callbacks && callbacks.showStateBills;
  }

  document.addEventListener("change", function (e) {
    var t = e.target;
    if (!t) return;
    if (t.id === "ref-map-issue") {
      selectedIssue = t.value;
      if (renderMap) renderMap();
      if (selectedState) openState(selectedState);
    } else if (t.id === "ref-state-select") {
      if (t.value) openState(t.value);
      else closeProfile();
    }
  });
  function closeProfile() {
    selectedState = "";
    var p = document.getElementById("ref-state-profile");
    var modal = p && p.closest("#tf-modal-backdrop");
    if (modal) modal.remove();
    else if (p) { p.hidden = true; p.innerHTML = ""; }
    var s = document.getElementById("ref-state-select");
    if (s) s.value = "";
  }
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (t.closest("[data-ref-close]")) { closeProfile(); return; }
    var show = t.closest("[data-ref-show-bills]");
    if (show && showStateBills) { var stateName = show.dataset.refShowBills; closeProfile(); showStateBills(stateName); return; }
    if (t.closest("#tf-modal-backdrop") && (t.id === "tf-modal-backdrop" || t.closest(".tf-modal-close")) && t.closest("#tf-modal-backdrop").querySelector("#ref-state-profile")) {
      selectedState = "";
      var s = document.getElementById("ref-state-select");
      if (s) s.value = "";
    }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    var t = e.target;
    var g = t && t.closest && t.closest("#cc-map .svg-state");
    if (!g) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    g.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, true);

  function mapClick(name) {
    if (!ready()) return false;
    if (!openState(name)) return false;
    var p = document.getElementById("ref-state-profile");
    if (p && !p.closest("#tf-modal-backdrop") && p.scrollIntoView) p.scrollIntoView({ block: "nearest" });
    return true;
  }

  window.TrackerReference = {
    init: init,
    block: block,
    docSections: docSections,
    applyMap: applyMap,
    mapClick: mapClick,
    classify: function (b) { return ready() ? classify(b) : null; },
    knownAllies: knownAllies,
    ready: loading
  };
})();
