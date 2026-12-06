import { createCollectionStore } from "/js/wix/collection-store.js";
import { formatDate } from "/js/wix/items-core.js";

// Published episodes, written by the pipeline into the PublicEpisodes collection.
var COLLECTION = "PublicEpisodes";
var store = createCollectionStore({
  collectionId: COLLECTION,
  sort: [{ field: "publishDate", direction: "desc" }],
  limit: 8,
});

var listEl = document.getElementById("list");
var moreEl = document.getElementById("more");

function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function card(it) {
  var html = '<article class="card">';
  if (it.publishDate) html += '<p class="date">' + esc(formatDate(it.publishDate)) + "</p>";
  html += "<h3>" + esc(it.title) + "</h3>";
  if (it.summary) html += '<p class="summary">' + esc(it.summary) + "</p>";
  if (Array.isArray(it.headlines) && it.headlines.length) {
    html += '<ol class="heads">';
    it.headlines.forEach(function (h) { html += "<li>" + esc(h) + "</li>"; });
    html += "</ol>";
  }
  if (it.youtubeUrl) html += '<a class="watch" href="' + esc(it.youtubeUrl) + '" target="_blank" rel="noopener">Watch the briefing</a>';
  html += "</article>";
  return html;
}

function render(s) {
  if (s.error) {
    listEl.innerHTML = '<div class="state">The briefings could not be loaded. <button type="button" data-retry>Try again</button></div>';
  } else if (s.items === null) {
    listEl.innerHTML = '<div class="state">Loading briefings…</div>';
  } else if (s.items.length === 0) {
    listEl.innerHTML = '<div class="state empty"><strong>The first briefing is on its way.</strong> Episodes appear here as soon as they are published.</div>';
  } else {
    listEl.innerHTML = s.items.map(card).join("");
  }
  listEl.classList.toggle("dim", !!s.fetching);
  moreEl.hidden = !s.hasNext;
  moreEl.disabled = !!s.loadingMore;
}

listEl.addEventListener("click", function (e) {
  if (e.target.closest("[data-retry]")) store.retry();
});
moreEl.addEventListener("click", function () { store.loadMore(); });

store.subscribe(render);
render(store.getState());
store.start();
