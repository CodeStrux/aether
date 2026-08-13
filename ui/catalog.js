(function () {
  "use strict";

  var state = { query: "", type: "", network: "", request: 0 };
  var list = document.getElementById("catalog-list");
  var body = document.getElementById("catalog-body");
  var statePlace = document.getElementById("catalog-state");
  var resultLabel = document.getElementById("result-label");
  var resultCount = document.getElementById("result-count");
  var form = document.getElementById("search-form");
  var input = document.getElementById("search-query");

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

  function shortValue(value, leading, trailing) {
    if (typeof value !== "string" || value.length <= leading + trailing + 1) return value || "—";
    return value.slice(0, leading) + "…" + value.slice(-trailing);
  }

  function metadata(item) {
    return item && typeof item.metadata === "object" && item.metadata !== null
      ? item.metadata
      : item || {};
  }

  function firstOffer(item) {
    return Array.isArray(item.accepts) && item.accepts.length > 0 &&
      item.accepts[0] && typeof item.accepts[0] === "object"
      ? item.accepts[0]
      : {};
  }

  function cell(className, child) {
    var td = node("td", className);
    td.append(child);
    return td;
  }

  function dateValue(item) {
    var raw = item.lastSeen !== undefined ? item.lastSeen : item.lastUpdated;
    var date = typeof raw === "number" ? new Date(raw * 1000) : new Date(raw);
    if (Number.isNaN(date.getTime())) return { label: "—", iso: "" };
    return {
      label: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date),
      iso: date.toISOString(),
    };
  }

  function settlementValue(transaction, network) {
    if (typeof transaction !== "string" || transaction.length === 0) return node("span", "", "—");
    var label = shortValue(transaction, 8, 6);
    if (network !== "stellar:testnet" || !/^[0-9a-f]{64}$/i.test(transaction)) {
      return node("span", "tnum", label);
    }
    var anchor = node("a", "tx-link", label);
    anchor.href = "https://stellar.expert/explorer/testnet/tx/" + encodeURIComponent(transaction);
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.title = "Open the settlement transaction on Stellar Expert testnet";
    return anchor;
  }

  /**
   * One listing is one row. Column labels live in <thead> once, never repeated
   * per row — the density this pack exists for. The service cell carries the
   * name on the first line and resource · description · tags on a quiet
   * second line, which is the only information a single line cannot hold.
   */
  function listingRow(item) {
    var details = metadata(item);
    var offer = firstOffer(item);
    var inputInfo = item.extensions && item.extensions.bazaar && item.extensions.bazaar.info
      ? item.extensions.bazaar.info.input
      : {};
    var name = details.serviceName || inputInfo.toolName || "Unnamed service";
    var network = typeof offer.network === "string" ? offer.network : "—";
    var asset = typeof offer.asset === "string" ? shortValue(offer.asset, 6, 4) : "—";
    var amount = typeof offer.amount === "string" ? offer.amount : "—";
    var seen = dateValue(item);
    var row = node("tr");

    var service = node("th", "listing-service");
    service.scope = "row";
    service.append(node("span", "listing-name", name));
    var sub = node("span", "listing-sub");
    sub.append(node("span", "listing-resource", String(item.resource || "—")));
    var tags = Array.isArray(details.tags) ? details.tags : [];
    if (details.description) sub.append(node("span", "listing-note", details.description));
    tags.forEach(function (tag) { sub.append(node("span", "badge", String(tag))); });
    service.append(sub);
    row.append(service);

    row.append(cell("", node("span", "badge", String(item.type || "unknown").toUpperCase())));
    row.append(cell("", document.createTextNode(network)));
    row.append(cell("num", document.createTextNode(amount)));
    row.append(cell("", document.createTextNode(asset)));

    if (seen.iso) {
      var time = node("time", "", seen.label);
      time.dateTime = seen.iso;
      row.append(cell("num", time));
    } else {
      row.append(cell("num", document.createTextNode(seen.label)));
    }

    row.append(cell("num", settlementValue(item.lastSettleTx, network)));
    return row;
  }

  function statePanel(title, message, error) {
    var panel = node("div", "state-panel" + (error ? " error-panel" : ""));
    panel.append(node("strong", "", title), document.createTextNode(message));
    return panel;
  }

  function updateFilters(group, value) {
    document.querySelectorAll('[data-filter-group="' + group + '"] .filter-chip').forEach(function (button) {
      button.setAttribute("aria-pressed", button.dataset.value === value ? "true" : "false");
    });
  }

  function requestUrl() {
    var searching = state.query.length > 0;
    var params = new URLSearchParams();
    if (searching) params.set("query", state.query);
    if (state.type) params.set("type", state.type);
    if (state.network) params.set("network", state.network);
    params.set("limit", "50");
    return (searching ? "/discovery/search" : "/discovery/resources") + "?" + params.toString();
  }

  function showState(title, message, error) {
    body.replaceChildren();
    statePlace.replaceChildren(statePanel(title, message, error));
  }

  function clearState() {
    statePlace.replaceChildren();
  }

  async function loadCatalog() {
    var request = ++state.request;
    list.setAttribute("aria-busy", "true");
    showState("Loading", "Reading the live catalog.", false);
    resultLabel.textContent = state.query ? "Search results" : "Recent listings";
    resultCount.textContent = "—";

    if (location.protocol === "file:") {
      list.removeAttribute("aria-busy");
      showState(
        "Offline preview",
        "Serve this directory through the facilitator to query live listings.",
        false,
      );
      resultLabel.textContent = "Catalog unavailable on file://";
      return;
    }

    try {
      var response = await fetch(requestUrl(), { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error("catalog request failed");
      var payload = await response.json();
      if (request !== state.request) return;
      var items = Array.isArray(payload.items)
        ? payload.items
        : Array.isArray(payload.resources) ? payload.resources : [];
      if (items.length === 0) {
        showState(
          "No matches",
          state.query ? "Try fewer terms or clear a filter." : "Listings appear after a successful paid call.",
          false,
        );
      } else {
        clearState();
        body.replaceChildren.apply(body, items.map(listingRow));
      }
      var total = payload.pagination && Number.isFinite(payload.pagination.total)
        ? payload.pagination.total
        : items.length;
      resultCount.textContent = String(total);
      resultLabel.textContent = payload.partialResults ? "Partial search results" :
        state.query ? "Search results" : "Recent listings";
    } catch (_) {
      if (request !== state.request) return;
      showState(
        "Catalog unavailable",
        "The facilitator could not return listings. Check status and retry.",
        true,
      );
      resultLabel.textContent = "Request failed";
    } finally {
      if (request === state.request) list.removeAttribute("aria-busy");
    }
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    state.query = input.value.trim();
    loadCatalog();
  });
  document.querySelectorAll("[data-filter-group] .filter-chip").forEach(function (button) {
    button.addEventListener("click", function () {
      var group = button.closest("[data-filter-group]").dataset.filterGroup;
      state[group] = button.dataset.value || "";
      updateFilters(group, state[group]);
      loadCatalog();
    });
  });
  document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
  loadCatalog();
}());
