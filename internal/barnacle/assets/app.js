/* barnacle page shell: theme toggle + client-side search.
 *
 * Theme: System / Light / Dark, default System, persisted in
 * localStorage under "barnacle-theme". The head of each page carries a
 * tiny inline script that applies the stored preference before first
 * paint (no flash of the wrong theme); this file only wires up the
 * toggle button. The visible icon is selected in pure CSS off the
 * <html data-theme="…"> attribute, so the button works with styles
 * alone once data-theme is set.
 *
 * Search: barnacle is a static site, so searching happens in the
 * browser against window.BARNACLE_SEARCH_INDEX, generated at build
 * time by barnacle (see search.go). The index is loaded with a plain
 * <script src>, which works on file:// URLs where fetch() of a JSON
 * file does not. Matching is case-insensitive substring AND across
 * whitespace-separated terms, ranked title > heading > body; results
 * link to page.html#section-anchor.
 */
(function () {
  "use strict";

  /* ---------- Zoom between diagrams (experimental) ----------
   * A click on a diagram link that leads to a *different local page* plays
   * a short zoom: the clicked node grows toward the viewport, the new
   * page's top diagram grows out of that node's old screen position, and
   * browser Back shrinks the diagram back into the node. Everything else
   * (external links, fragments, _blank, modified clicks, prose links,
   * reduced motion, unsupported browsers) navigates normally. The hand-off
   * state lives in sessionStorage, so it survives a full page load and
   * works on file:// as well as http(s).
   */
  (function setupDiagramZoom() {
    var ZOOM_KEY = "barnacle-zoom";
    var DURATION = 500; // fast — half a second, end to end
    var EASING = "cubic-bezier(0.22, 0.61, 0.36, 1)"; // ease-out
    var MAX_AGE = 60000; // ignore stale breadcrumbs
    var reduced =
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var canAnimate =
      typeof Element !== "undefined" &&
      typeof Element.prototype.animate === "function";

    function readState() {
      try {
        var raw = sessionStorage.getItem(ZOOM_KEY);
        var s = raw ? JSON.parse(raw) : null;
        if (
          !s ||
          s.v !== 1 ||
          typeof s.ts !== "number" ||
          Date.now() - s.ts > MAX_AGE
        ) {
          if (s) clearState();
          return null;
        }
        return s;
      } catch (e) {
        return null;
      }
    }

    function writeState(s) {
      s.v = 1;
      s.ts = Date.now();
      try {
        sessionStorage.setItem(ZOOM_KEY, JSON.stringify(s));
      } catch (e) {
        /* storage unavailable — no hand-off, so no zoom */
      }
    }

    function clearState() {
      try {
        sessionStorage.removeItem(ZOOM_KEY);
      } catch (e) {
        /* nothing to clear */
      }
    }

    function parse(url) {
      try {
        return new URL(url, document.baseURI);
      } catch (e) {
        return null;
      }
    }

    // Same document: compare scheme, host, path and query, ignore the
    // fragment. Hash-only jumps are deliberately not zoom transitions.
    function samePage(a, b) {
      if (!a || !b) return false;
      return (
        a.protocol === b.protocol &&
        a.host === b.host &&
        a.pathname === b.pathname &&
        a.search === b.search
      );
    }

    function localPage(url) {
      if (!url) return false;
      if (url.protocol === "file:") return location.protocol === "file:";
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      return url.host === location.host;
    }

    function diagramOf(el) {
      // Mermaid renders <pre class="mermaid"><svg …>…</svg></pre>.
      return el && el.closest
        ? el.closest(".mermaid, svg[id^='mermaid']")
        : null;
    }

    function firstDiagram() {
      return (
        document.querySelector(".content .mermaid svg") ||
        document.querySelector(".mermaid svg") ||
        document.querySelector(".mermaid")
      );
    }

    // Mermaid writes node-click targets as xlink:href (inline label links
    // use plain href); accept either form.
    function linkHref(el) {
      return el.getAttribute("href") || el.getAttribute("xlink:href") || "";
    }

    function nodeFor(url, label) {
      var links = document.querySelectorAll(".mermaid a");
      var fallback = null;
      for (var i = 0; i < links.length; i++) {
        var u = parse(linkHref(links[i]));
        if (u && samePage(u, url)) {
          if (label && (links[i].textContent || "").indexOf(label) !== -1) {
            return links[i];
          }
          if (!fallback) fallback = links[i];
        }
      }
      return fallback;
    }

    // Mermaid renders on window.load — after this deferred script runs —
    // and inserts an empty <svg><g/></svg> before it draws. A bare SVG is
    // therefore not enough: wait for the stylesheet it injects with the
    // finished artwork before measuring or snapshotting it.
    function renderedDiagram() {
      var d = firstDiagram();
      if (!d) return null;
      var svg = d.tagName.toLowerCase() === "svg" ? d : d.querySelector("svg");
      if (!svg || !svg.querySelector("style")) return null;
      // The placeholder holds a single unclassed <g>; drawn diagrams have
      // several named groups (root, nodes, edgePaths, …).
      if (svg.querySelectorAll("g").length < 2) return null;
      return svg;
    }

    function waitFor(test, cb) {
      var value = test();
      if (value) return cb(value);
      if (typeof MutationObserver === "undefined") return cb(null);
      var obs = new MutationObserver(function () {
        var ready = test();
        if (ready) {
          obs.disconnect();
          clearTimeout(timer);
          cb(ready);
        }
      });
      var timer = setTimeout(function () {
        obs.disconnect();
        cb(null);
      }, 3000);
      obs.observe(document.body, { childList: true, subtree: true });
    }

    function whenDiagramReady(cb) {
      waitFor(renderedDiagram, cb);
    }

    // Map the diagram's box onto the source node's box: a uniform scale
    // plus a centre-to-centre translation, with transform-origin: center.
    function fitTransform(rect, box) {
      var s = Math.min(rect.w / box.width, rect.h / box.height);
      if (!isFinite(s) || s <= 0) s = 0.25;
      var dx = rect.x + rect.w / 2 - (box.left + box.width / 2);
      var dy = rect.y + rect.h / 2 - (box.top + box.height / 2);
      return "translate(" + dx + "px," + dy + "px) scale(" + s + ")";
    }

    function snapshot(svg) {
      try {
        return (
          "data:image/svg+xml;charset=utf-8," +
          encodeURIComponent(new XMLSerializer().serializeToString(svg))
        );
      } catch (e) {
        return "";
      }
    }

    function clearLeaving() {
      var c = document.querySelector(".content");
      if (c) c.classList.remove("barnacle-zoom-leaving");
    }

    // Forward: a clipped snapshot of the clicked node grows in place, then
    // the browser navigates to the destination page.
    function onClick(e) {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        !canAnimate ||
        reduced
      ) {
        return;
      }
      var target = e.target;
      if (!target || !target.closest) return;
      var a = target.closest("a");
      if (!a || !diagramOf(a) || a.hasAttribute("download")) return;
      if (a.hasAttribute("data-no-zoom")) return;

      var to = parse(linkHref(a));
      if (!to || !localPage(to)) return;
      if (samePage(to, parse(location.href))) return;
      var targetName = (a.getAttribute("target") || "").toLowerCase();
      if (targetName && targetName !== "_self") return;

      var rect = a.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var sourceSvg = a.ownerSVGElement;
      if (!sourceSvg) return;
      // A snapshot of the real rendered diagram is the most faithful
      // "diagram inside the node" we can grow: it carries Mermaid's own
      // styles and HTML labels, which a hand-cloned <a> would lose.
      var snap = snapshot(sourceSvg);
      if (!snap) return;
      e.preventDefault();

      var state = {
        phase: "in",
        from: location.href,
        to: to.href,
        rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
        label: (a.textContent || "").trim().slice(0, 80),
      };
      writeState(state);

      // Show only the node's slice of the diagram, then scale that slice
      // about the node's own centre — the zoom happens in place.
      var svgRect = sourceSvg.getBoundingClientRect();
      var ghost = document.createElement("img");
      ghost.className = "barnacle-zoom-ghost";
      ghost.src = snap;
      ghost.style.left = svgRect.left + "px";
      ghost.style.top = svgRect.top + "px";
      ghost.style.width = svgRect.width + "px";
      ghost.style.height = svgRect.height + "px";
      ghost.style.clipPath =
        "inset(" +
        (rect.top - svgRect.top) +
        "px " +
        (svgRect.right - rect.right) +
        "px " +
        (svgRect.bottom - rect.bottom) +
        "px " +
        (rect.left - svgRect.left) +
        "px)";
      ghost.style.transformOrigin =
        rect.left -
        svgRect.left +
        rect.width / 2 +
        "px " +
        (rect.top - svgRect.top + rect.height / 2) +
        "px";
      document.body.appendChild(ghost);

      var content = document.querySelector(".content");
      if (content) content.classList.add("barnacle-zoom-leaving");

      var scale =
        Math.max(
          window.innerWidth / rect.width,
          window.innerHeight / rect.height,
        ) * 1.1;
      scale = Math.max(2, Math.min(scale, 24));
      var go = function () {
        location.assign(to.href);
      };
      var anim = ghost.animate(
        [
          { transform: "scale(1)", opacity: 1 },
          { transform: "scale(" + scale + ")", opacity: 0.9 },
        ],
        { duration: DURATION, easing: EASING, fill: "forwards" },
      );
      anim.onfinish = go;
      anim.oncancel = function () {
        ghost.remove();
        clearLeaving();
        go();
      };
      // Safety net: if the animation is interrupted, still navigate.
      setTimeout(go, DURATION + 200);
    }

    // Arrival at the destination: the top diagram grows out of the node's
    // old position. A snapshot is kept for the reverse (Back) animation.
    function playZoomIn(state) {
      whenDiagramReady(function (diagram) {
        if (!diagram) {
          clearState();
          return;
        }
        var svg =
          diagram.tagName.toLowerCase() === "svg"
            ? diagram
            : diagram.querySelector("svg");
        if (!svg) {
          clearState();
          return;
        }
        var snap = snapshot(svg);
        writeState({
          // Commit before animating: Back must work even if interrupted.
          phase: "out",
          from: state.from,
          to: state.to,
          rect: state.rect,
          label: state.label,
          snap: snap,
        });
        var box = svg.getBoundingClientRect();
        if (!snap || !box.width || !box.height) return;

        // Animate a snapshot rather than the live SVG: CSS transforms on an
        // SVG can stop its foreignObject labels from painting in Chrome.
        var ghost = document.createElement("img");
        ghost.className = "barnacle-zoom-ghost";
        ghost.src = snap;
        ghost.style.left = box.left + "px";
        ghost.style.top = box.top + "px";
        ghost.style.width = box.width + "px";
        ghost.style.height = box.height + "px";
        document.body.appendChild(ghost);
        svg.style.visibility = "hidden";
        var anim = ghost.animate(
          [
            { transform: fitTransform(state.rect, box), opacity: 0.3 },
            { transform: "none", opacity: 1 },
          ],
          { duration: DURATION, easing: EASING, fill: "forwards" },
        );
        var done = function () {
          ghost.remove();
          svg.style.visibility = "";
        };
        anim.onfinish = done;
        anim.oncancel = done;
      });
    }

    // Back to the source: the diagram the reader just left shrinks into
    // the node they clicked, then fades away.
    function playZoomOut(state) {
      clearLeaving();
      if (!state.snap) {
        clearState();
        return;
      }
      var ghost = document.createElement("img");
      ghost.className = "barnacle-zoom-ghost";
      ghost.src = state.snap;
      ghost.style.left = "0";
      ghost.style.top = "0";
      ghost.style.width = "100vw";
      ghost.style.height = "100vh";
      document.body.appendChild(ghost);

      // The source diagram may still be rendering (Mermaid draws on
      // window.load); hold the ghost full-size until its node exists so
      // the shrink lands on the right spot.
      waitFor(
        function () {
          return nodeFor(parse(state.to), state.label);
        },
        function (node) {
          var dest = node
            ? node.getBoundingClientRect()
            : {
                left: window.innerWidth / 2 - 40,
                top: window.innerHeight / 2 - 20,
                width: 80,
                height: 40,
              };
          var sx = dest.width / window.innerWidth;
          var sy = dest.height / window.innerHeight;
          var dx = dest.left + dest.width / 2 - window.innerWidth / 2;
          var dy = dest.top + dest.height / 2 - window.innerHeight / 2;
          var anim = ghost.animate(
            [
              { transform: "translate(0,0) scale(1)", opacity: 1 },
              {
                transform:
                  "translate(" +
                  dx +
                  "px," +
                  dy +
                  "px) scale(" +
                  sx +
                  "," +
                  sy +
                  ")",
                opacity: 0,
              },
            ],
            { duration: DURATION, easing: EASING, fill: "forwards" },
          );
          var done = function () {
            ghost.remove();
            clearState();
            if (node) {
              node.classList.add("barnacle-zoom-landed");
              setTimeout(function () {
                node.classList.remove("barnacle-zoom-landed");
              }, 600);
            }
          };
          anim.onfinish = done;
          anim.oncancel = done;
        },
      );
    }

    function run() {
      var state = readState();
      if (!state) return;
      var here = parse(location.href);
      if (state.phase === "in" && samePage(parse(state.to), here)) {
        if (canAnimate && !reduced) playZoomIn(state);
        else clearState();
      } else if (state.phase === "out") {
        if (samePage(parse(state.from), here)) {
          if (canAnimate && !reduced) playZoomOut(state);
          else clearState();
        } else {
          clearState(); // any other page: the breadcrumb is stale
        }
      } else {
        clearState();
      }
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", run, { once: true });
    } else {
      run();
    }
    window.addEventListener("pageshow", function (e) {
      if (e.persisted) run(); // restore from the back/forward cache
    });
    document.addEventListener("click", onClick, true);
    window.addEventListener("pagehide", function () {
      var ghosts = document.querySelectorAll(".barnacle-zoom-ghost");
      for (var i = 0; i < ghosts.length; i++) ghosts[i].remove();
    });
  })();

  /* ---------- Sidebar toggle ---------- */
  var SIDEBAR_KEY = "barnacle-sidebar";
  var sidebarToggle = document.getElementById("sidebar-toggle");

  function applySidebar(collapsed, persist) {
    document.documentElement.setAttribute(
      "data-sidebar",
      collapsed ? "collapsed" : "open",
    );
    if (sidebarToggle) {
      sidebarToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      sidebarToggle.setAttribute(
        "title",
        collapsed ? "Show sidebar" : "Hide sidebar",
      );
    }
    if (persist) {
      try {
        localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open");
      } catch (e) {
        /* storage unavailable — the toggle still applies for this page view */
      }
    }
  }

  if (sidebarToggle) {
    sidebarToggle.addEventListener("click", function () {
      var collapsed =
        document.documentElement.getAttribute("data-sidebar") !== "collapsed";
      applySidebar(collapsed, true);
    });
    applySidebar(
      document.documentElement.getAttribute("data-sidebar") === "collapsed",
      false,
    );
  }

  /* ---------- Theme toggle ---------- */
  var THEME_KEY = "barnacle-theme";
  var THEME_ORDER = ["system", "light", "dark"];
  var toggle = document.getElementById("theme-toggle");

  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    return THEME_ORDER.indexOf(t) === -1 ? "system" : t;
  }

  function describeTheme(theme) {
    return (
      "Theme: " +
      theme.charAt(0).toUpperCase() +
      theme.slice(1) +
      " — activate to change"
    );
  }

  function applyTheme(theme, persist) {
    document.documentElement.setAttribute("data-theme", theme);
    if (toggle) {
      toggle.setAttribute("aria-label", describeTheme(theme));
      toggle.setAttribute("title", describeTheme(theme));
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch (e) {
        /* private mode etc. — the toggle still applies for this page view */
      }
    }
  }

  if (toggle) {
    applyTheme(currentTheme(), false);
    toggle.addEventListener("click", function () {
      var next =
        THEME_ORDER[
          (THEME_ORDER.indexOf(currentTheme()) + 1) % THEME_ORDER.length
        ];
      applyTheme(next, true);
    });
  }

  /* ---------- Search ---------- */
  var container = document.getElementById("search");
  var input = document.getElementById("barnacle-search");
  var results = document.getElementById("search-results");
  if (!container || !input || !results) {
    return;
  }

  var prefix = container.getAttribute("data-prefix") || "";
  var index = Array.isArray(window.BARNACLE_SEARCH_INDEX)
    ? window.BARNACLE_SEARCH_INDEX
    : [];

  // Lowercased searchable blob per page, computed once.
  for (var i = 0; i < index.length; i++) {
    var page = index[i];
    var blob = (page.t || "").toLowerCase();
    for (var j = 0; j < page.s.length; j++) {
      blob +=
        "\n" +
        (page.s[j].t || "").toLowerCase() +
        "\n" +
        (page.s[j].x || "").toLowerCase();
    }
    page._blob = blob;
  }

  var MAX_PAGES = 8;
  var MAX_SECTIONS = 3;

  function occurrences(haystack, needle) {
    if (!needle) {
      return 0;
    }
    var count = 0;
    var pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
      count++;
      pos += needle.length;
    }
    return count;
  }

  function rank(query) {
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) {
      return [];
    }
    var out = [];
    for (var i = 0; i < index.length; i++) {
      var page = index[i];
      var matchesAll = true;
      for (var t = 0; t < terms.length; t++) {
        if (page._blob.indexOf(terms[t]) === -1) {
          matchesAll = false;
          break;
        }
      }
      if (!matchesAll) {
        continue;
      }
      var pageScore = 0;
      for (var u = 0; u < terms.length; u++) {
        if ((page.t || "").toLowerCase().indexOf(terms[u]) !== -1) {
          pageScore += 20;
        }
      }
      var hits = [];
      for (var s = 0; s < page.s.length; s++) {
        var section = page.s[s];
        var lt = (section.t || "").toLowerCase();
        var lx = (section.x || "").toLowerCase();
        var score = 0;
        for (var k = 0; k < terms.length; k++) {
          if (lt.indexOf(terms[k]) !== -1) {
            score += 10;
          }
          score += occurrences(lx, terms[k]);
        }
        if (score > 0) {
          hits.push({ section: section, score: score });
        }
      }
      hits.sort(function (a, b) {
        return b.score - a.score;
      });
      out.push({
        page: page,
        hits: hits,
        total: pageScore + (hits.length > 0 ? hits[0].score : 0),
      });
    }
    out.sort(function (a, b) {
      return b.total - a.total;
    });
    return out.slice(0, MAX_PAGES);
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function appendMarked(parent, text, terms) {
    var re = new RegExp("(" + terms.map(escapeRegExp).join("|") + ")", "ig");
    var last = 0;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) {
        parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      var mark = document.createElement("mark");
      mark.className = "search-mark";
      mark.textContent = m[0];
      parent.appendChild(mark);
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      parent.appendChild(document.createTextNode(text.slice(last)));
    }
  }

  // appendRichText appends text to parent, rendering single-backtick
  // spans as <code> elements and wrapping occurrences of terms in
  // <mark>. Everything passes through textContent/createTextNode, so
  // markup-bearing input cannot inject HTML. In text contexts with no
  // query (titles), terms is empty and backticks alone are honored.
  function appendRichText(parent, text, terms) {
    var chunks = String(text).split(/`([^`]+)`/g);
    for (var i = 0; i < chunks.length; i++) {
      if (i % 2 === 1) {
        var code = document.createElement("code");
        code.textContent = chunks[i];
        parent.appendChild(code);
      } else if (chunks[i]) {
        if (terms && terms.length) {
          appendMarked(parent, chunks[i], terms);
        } else {
          parent.appendChild(document.createTextNode(chunks[i]));
        }
      }
    }
  }

  function snippet(text, terms) {
    var lower = text.toLowerCase();
    var at = -1;
    for (var i = 0; i < terms.length; i++) {
      var idx = lower.indexOf(terms[i]);
      if (idx !== -1 && (at === -1 || idx < at)) {
        at = idx;
      }
    }
    if (at === -1) {
      at = 0;
    }
    var start = Math.max(0, at - 80);
    var end = Math.min(text.length, at + 160);
    return (
      (start > 0 ? "…" : "") +
      text.slice(start, end) +
      (end < text.length ? "…" : "")
    );
  }

  function setExpanded(expanded) {
    input.setAttribute("aria-expanded", expanded ? "true" : "false");
  }

  function clearResults() {
    while (results.firstChild) {
      results.removeChild(results.firstChild);
    }
    results.hidden = true;
    setExpanded(false);
  }

  function render(query) {
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    var matches = rank(query);
    clearResults();
    if (terms.length === 0) {
      return;
    }
    if (matches.length === 0) {
      var empty = document.createElement("div");
      empty.className = "search-empty";
      empty.textContent = "No results for “" + query + "”.";
      results.appendChild(empty);
      results.hidden = false;
      setExpanded(true);
      return;
    }
    for (var i = 0; i < matches.length; i++) {
      var match = matches[i];
      var group = document.createElement("div");
      group.className = "search-group";

      var pageLink = document.createElement("a");
      pageLink.className = "search-page";
      pageLink.setAttribute("role", "option");
      pageLink.href = prefix + match.page.u;
      appendRichText(pageLink, match.page.t, []);
      group.appendChild(pageLink);

      var limit = Math.min(match.hits.length, MAX_SECTIONS);
      for (var j = 0; j < limit; j++) {
        var hit = match.hits[j];
        var a = document.createElement("a");
        a.className = "search-hit";
        a.setAttribute("role", "option");
        a.href =
          prefix + match.page.u + (hit.section.a ? "#" + hit.section.a : "");

        var title = document.createElement("span");
        title.className = "search-hit-title";
        appendRichText(title, hit.section.a ? hit.section.t : match.page.t, []);
        a.appendChild(title);

        var snip = document.createElement("span");
        snip.className = "search-snippet";
        appendRichText(
          snip,
          snippet(hit.section.x || hit.section.t, terms),
          terms,
        );
        a.appendChild(snip);

        group.appendChild(a);
      }
      results.appendChild(group);
    }
    results.hidden = false;
    setExpanded(true);
  }

  var activeIndex = -1;

  function resultLinks() {
    return Array.prototype.slice.call(results.querySelectorAll("a"));
  }

  function setActive(index_) {
    var list = resultLinks();
    if (list.length === 0) {
      return;
    }
    var next = ((index_ % list.length) + list.length) % list.length;
    activeIndex = next;
    for (var i = 0; i < list.length; i++) {
      list[i].setAttribute("data-active", i === next ? "true" : "false");
    }
    list[next].scrollIntoView({ block: "nearest" });
  }

  input.addEventListener("input", function () {
    activeIndex = -1;
    render(input.value);
  });

  input.addEventListener("focus", function () {
    if (input.value.trim()) {
      render(input.value);
    }
  });

  input.addEventListener("keydown", function (event) {
    if (results.hidden) {
      if (event.key === "Escape") {
        input.blur();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(activeIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex - 1);
    } else if (event.key === "Enter" && activeIndex >= 0) {
      var list = resultLinks();
      if (list[activeIndex]) {
        event.preventDefault();
        list[activeIndex].click();
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      input.value = "";
      clearResults();
      input.blur();
    }
  });

  // Keep focus inside the dropdown row (mousedown) without stealing
  // the click that follows.
  results.addEventListener("mousedown", function (event) {
    event.preventDefault();
  });

  container.addEventListener("focusout", function (event) {
    if (!event.relatedTarget || !container.contains(event.relatedTarget)) {
      clearResults();
    }
  });

  document.addEventListener("keydown", function (event) {
    var meta = event.metaKey || event.ctrlKey;
    var target = event.target;
    var editable =
      target &&
      (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) ||
        target.isContentEditable);
    if (meta && (event.key === "k" || event.key === "K")) {
      event.preventDefault();
      input.focus();
      input.select();
      return;
    }
    if (event.key === "/" && !editable) {
      event.preventDefault();
      input.focus();
      input.select();
    }
  });
})();
