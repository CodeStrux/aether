(function () {
  "use strict";

  var summary = document.getElementById("summary");
  var networkGrid = document.getElementById("network-grid");
  var healthMessage = document.getElementById("health-message");
  var metricsMessage = document.getElementById("metrics-message");

  function node(tag, className, text) {
    var value = document.createElement(tag);
    if (className) value.className = className;
    if (text !== undefined) value.textContent = text;
    return value;
  }

  function toggleTheme() {
    var root = document.documentElement;
    var theme = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", theme);
    try { localStorage.setItem("ui-theme", theme); } catch (_) { /* session-only theme */ }
  }

  function statusClass(ok) {
    return ok ? "status status--ok" : "status status--bad";
  }

  function summaryCard(label, value, status) {
    var card = node("article", "summary-card");
    card.append(node("div", "summary-card__label", label));
    card.append(node("div", "summary-card__value" + (status ? " " + status : ""), value));
    return card;
  }

  function shortAddress(value) {
    if (typeof value !== "string" || value.length < 16) return value || "—";
    return value.slice(0, 8) + "…" + value.slice(-6);
  }

  function channelRow(channel, role) {
    var row = document.createElement("tr");
    var address = node("td", "tnum", shortAddress(channel.pub));
    address.title = channel.pub || "";
    row.append(address);
    row.append(node("td", "", role));
    var state = node("td", "");
    state.append(node("span", statusClass(channel.ok === true), channel.ok === true ? "Ready" : "Error"));
    row.append(state);
    row.append(node("td", "num", typeof channel.balanceXlm === "string" ? channel.balanceXlm : "—"));
    return row;
  }

  function networkCard(name, health) {
    var card = node("article", "network-card");
    var heading = node("div", "panel-heading");
    heading.append(node("h2", "", name));
    var healthy = health.rpc === "ok" && health.horizon === "ok" &&
      Array.isArray(health.channels) && health.channels.every(function (channel) { return channel.ok; }) &&
      (!health.uptoSpender || health.uptoSpender.ok);
    heading.append(node("span", statusClass(healthy), healthy ? "Ready" : "Degraded"));
    card.append(heading);

    var services = node("dl", "health-grid");
    [["RPC", health.rpc], ["Horizon", health.horizon], ["Drift · ledgers", health.ledgerDrift]].forEach(function (entry) {
      var wrapper = document.createDocumentFragment();
      wrapper.append(node("dt", "", entry[0]), node("dd", "tnum", entry[1] === null ? "—" : String(entry[1])));
      services.append(wrapper);
    });
    card.append(services);
    card.append(node("h3", "section-label", "Channels"));

    var scroll = node("div", "table-scroll");
    var table = node("table", "table");
    var head = document.createElement("thead");
    var headRow = document.createElement("tr");
    ["Address", "Role", "State", "Balance · XLM"].forEach(function (label, index) {
      var cell = node("th", index === 3 ? "num" : "", label);
      cell.scope = "col";
      headRow.append(cell);
    });
    head.append(headRow);
    var body = document.createElement("tbody");
    (Array.isArray(health.channels) ? health.channels : []).forEach(function (channel) {
      body.append(channelRow(channel, "Settle"));
    });
    if (health.uptoSpender) body.append(channelRow(health.uptoSpender, "Upto"));
    if (body.childElementCount === 0) {
      var emptyRow = document.createElement("tr");
      var empty = node("td", "", "No channels configured");
      empty.colSpan = 4;
      emptyRow.append(empty);
      body.append(emptyRow);
    }
    table.append(head, body);
    scroll.append(table);
    card.append(scroll);
    return card;
  }

  async function loadHealth() {
    if (location.protocol === "file:") {
      summary.removeAttribute("aria-busy");
      summary.replaceChildren(summaryCard("Service", "Offline preview", "status status--warn"));
      healthMessage.textContent = "Live health requires the facilitator";
      return;
    }
    try {
      var response = await fetch("/health", { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error("health request failed");
      var health = await response.json();
      var ok = health.status === "ok";
      summary.replaceChildren(
        summaryCard("Service", health.status || "unknown", statusClass(ok)),
        summaryCard("Database", health.db || "unknown", statusClass(health.db === "ok")),
        summaryCard("Catalog · listings", String(health.catalog && health.catalog.listings || 0), ""),
      );
      networkGrid.replaceChildren();
      var networks = health.networks && !Array.isArray(health.networks) ? health.networks : {};
      Object.keys(networks).sort().forEach(function (name) {
        networkGrid.append(networkCard(name, networks[name]));
      });
      if (Object.keys(networks).length === 0) {
        networkGrid.append(summaryCard("Networks", "None configured", "status status--warn"));
      }
      healthMessage.textContent = ok ? "All configured checks passed" : "One or more checks degraded";
      healthMessage.className = ok ? "status-message status status--ok" : "status-message status status--warn";
    } catch (_) {
      summary.replaceChildren(summaryCard("Service", "Unavailable", "status status--bad"));
      healthMessage.textContent = "Could not read /health";
      healthMessage.setAttribute("role", "alert");
    } finally {
      summary.removeAttribute("aria-busy");
    }
  }

  function percent(value) {
    return typeof value === "number" && Number.isFinite(value) ? (value * 100).toFixed(2) : "—";
  }

  function metricRow(labels, metrics) {
    var row = document.createElement("tr");
    labels.forEach(function (label) { row.append(node("td", "", label)); });
    [metrics.ndcgAt10, metrics.mrrAt10, metrics.recallAt50, metrics.zeroResultRate].forEach(function (value) {
      row.append(node("td", "num", percent(value)));
    });
    return row;
  }

  async function loadMetrics() {
    if (location.protocol === "file:") {
      metricsMessage.textContent = "History is available when served by the facilitator";
      return;
    }
    try {
      var response = await fetch("./metrics-history.json", { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error("metrics request failed");
      var history = await response.json();
      if (!Array.isArray(history) || history.length === 0) throw new Error("metrics missing");
      var body = document.getElementById("metrics-body");
      body.replaceChildren();
      history.slice().reverse().forEach(function (run) {
        var when = new Date(run.generatedAt);
        var label = Number.isNaN(when.getTime()) ? run.gitSha :
          new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(when) + " · " + run.gitSha;
        // Query set is a column, not a footnote: a held-out run and the primary
        // run share a git sha and a mode, so without it two different numbers
        // render as the same row.
        body.append(metricRow(
          [label, run.querySet || "default", run.mode || "lexical"],
          run.metrics || {},
        ));
      });
      var latest = history[history.length - 1];
      var classBody = document.getElementById("class-metrics-body");
      classBody.replaceChildren();
      Object.keys(latest.byClass || {}).sort().forEach(function (name) {
        classBody.append(metricRow([name], latest.byClass[name]));
      });
      metricsMessage.textContent = history.length + " measured runs";
    } catch (_) {
      metricsMessage.textContent = "Could not read metrics history";
      metricsMessage.setAttribute("role", "alert");
    }
  }

  document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
  document.getElementById("refresh-status").addEventListener("click", function () {
    summary.setAttribute("aria-busy", "true");
    healthMessage.textContent = "Reading /health";
    metricsMessage.textContent = "Reading metrics history";
    loadHealth();
    loadMetrics();
  });
  loadHealth();
  loadMetrics();
}());
