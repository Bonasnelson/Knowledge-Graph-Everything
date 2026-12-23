// The program and the style inside the HTML export. Both are fixed text: nothing from the scanned project is ever
// put into them, only into the JSON data block, which the page reads with JSON.parse and shows as text.
//
// The program must stay free of anything that loads or sends data, and free of markup built from labels. A test
// reads this text and fails on the words that would allow either.

export const VIEWER_STYLE = String.raw`
:root { color-scheme: dark; --bg: #0f1115; --panel: #171a21; --line: #2a2f3a; --text: #e6e8ee; --dim: #9aa3b2; --accent: #f5d76e; }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { display: flex; flex-direction: column; background: var(--bg); color: var(--text); font: 14px/1.4 system-ui, sans-serif; }
header { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--panel); }
h1 { font-size: 15px; margin: 0; font-weight: 600; }
#status { color: var(--dim); }
label { display: inline-flex; gap: 4px; align-items: center; color: var(--dim); }
input[type=search] { background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 4px; padding: 4px 8px; min-width: 220px; }
input:focus-visible, button:focus-visible, canvas:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.legend { display: inline-flex; gap: 12px; color: var(--dim); }
.sw { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 4px; }
.sw.file { background: #c3cbd8; } .sw.ext { background: none; border: 2px solid #8b93a1; width: 6px; height: 6px; } .sw.cyc { background: none; border: 2px solid #ff6b6b; width: 6px; height: 6px; }
#groups button[aria-pressed=true] { background: var(--line); outline: 1px solid var(--accent); }
#groups button { display: flex; gap: 4px; align-items: baseline; }
.glyph { flex: none; width: 1.3em; text-align: center; }
main { flex: 1; display: flex; min-height: 0; }
canvas { flex: 1; min-width: 0; display: block; cursor: grab; touch-action: none; }
aside { width: 300px; max-width: 40%; overflow: auto; padding: 10px 12px; border-left: 1px solid var(--line); background: var(--panel); }
aside h2 { font-size: 13px; margin: 12px 0 4px; color: var(--dim); font-weight: 600; }
aside h2:first-child { margin-top: 0; }
ul { list-style: none; margin: 0; padding: 0; }
li button { display: block; width: 100%; text-align: left; background: none; border: 0; color: var(--text); padding: 2px 4px; border-radius: 3px; cursor: pointer; font: inherit; overflow-wrap: anywhere; }
li button:hover { background: var(--line); }
.note { color: var(--dim); }
.title { font-weight: 600; overflow-wrap: anywhere; }
@media (max-width: 700px) { main { flex-direction: column; } aside { width: auto; max-width: none; max-height: 40%; border-left: 0; border-top: 1px solid var(--line); } }
`;

export const VIEWER_SCRIPT = String.raw`
(function () {
  'use strict';

  // ---- Parts that need no browser. A test runs them on their own. ----

  /** Fruchterman-Reingold on nodes 0..n-1 from a fixed start, so the same graph always lands the same way. Returns [x, y] arrays. */
  function force(n, edges, iterations) {
    var x = [], y = [], dx = [], dy = [], i, j, e, k = 40;
    var spread = k * Math.sqrt(n) * 0.6 + 1;
    for (i = 0; i < n; i++) {
      var angle = i * 2.399963229728653;
      var r = spread * Math.sqrt((i + 0.5) / n);
      x.push(r * Math.cos(angle));
      y.push(r * Math.sin(angle));
      dx.push(0);
      dy.push(0);
    }
    var temp = spread / 5 + k;
    for (var it = 0; it < iterations; it++) {
      for (i = 0; i < n; i++) { dx[i] = 0; dy[i] = 0; }
      for (i = 0; i < n; i++) {
        for (j = i + 1; j < n; j++) {
          var ex = x[i] - x[j], ey = y[i] - y[j];
          var rep = (k * k) / (ex * ex + ey * ey + 1e-9);
          dx[i] += ex * rep; dy[i] += ey * rep;
          dx[j] -= ex * rep; dy[j] -= ey * rep;
        }
      }
      for (e = 0; e < edges.length; e++) {
        var a = edges[e][0], b = edges[e][1];
        var fx = x[a] - x[b], fy = y[a] - y[b];
        var att = Math.sqrt(fx * fx + fy * fy) / k;
        dx[a] -= fx * att; dy[a] -= fy * att;
        dx[b] += fx * att; dy[b] += fy * att;
      }
      for (i = 0; i < n; i++) {
        dx[i] -= x[i] * 0.05; dy[i] -= y[i] * 0.05;
        var len = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]);
        if (len > 0) {
          var step = Math.min(len, temp) / len;
          x[i] += dx[i] * step; y[i] += dy[i] * step;
        }
      }
      temp = Math.max(temp * 0.97, 0.5);
    }
    return { x: x, y: y };
  }

  /**
   * Positions for n nodes as [x0, y0, x1, y1, ...]. Each group of connected nodes gets its own force layout, because
   * groups with nothing between them would push each other far apart. The groups are packed side by side in rows,
   * biggest first. Nodes with no dependency at all go in a grid under them, 30 units apart.
   */
  function layout(n, edges, iterations) {
    var group = [], i, e, g;
    for (i = 0; i < n; i++) group.push(i);
    function find(a) { while (group[a] !== a) { group[a] = group[group[a]]; a = group[a]; } return a; }
    var linkedNode = [];
    for (i = 0; i < n; i++) linkedNode.push(false);
    for (e = 0; e < edges.length; e++) {
      linkedNode[edges[e][0]] = true; linkedNode[edges[e][1]] = true;
      group[find(edges[e][0])] = find(edges[e][1]);
    }
    var members = {}, roots = [], loose = [];
    for (i = 0; i < n; i++) {
      if (!linkedNode[i]) { loose.push(i); continue; }
      var root = find(i);
      if (!members[root]) { members[root] = []; roots.push(root); }
      members[root].push(i);
    }
    roots.sort(function (a, b) { return members[b].length - members[a].length || a - b; });
    var edgesOf = {};
    for (e = 0; e < edges.length; e++) {
      var r = find(edges[e][0]);
      if (!edgesOf[r]) edgesOf[r] = [];
      edgesOf[r].push(edges[e]);
    }

    var spot = [], rowWidth = 0, cursorX = 0, cursorY = 0, rowHeight = 0;
    var minX = Infinity, maxX = -Infinity, maxY = 0;
    for (g = 0; g < roots.length; g++) {
      var list = members[roots[g]], local = {};
      for (i = 0; i < list.length; i++) local[list[i]] = i;
      var laid = force(list.length, (edgesOf[roots[g]] || []).map(function (d) { return [local[d[0]], local[d[1]]]; }), iterations);
      var gx0 = Math.min.apply(null, laid.x), gx1 = Math.max.apply(null, laid.x);
      var gy0 = Math.min.apply(null, laid.y), gy1 = Math.max.apply(null, laid.y);
      var w = gx1 - gx0, h = gy1 - gy0;
      if (g === 0) rowWidth = Math.max(w * 1.5, 300);
      if (cursorX > 0 && cursorX + w > rowWidth) { cursorX = 0; cursorY += rowHeight + 60; rowHeight = 0; }
      for (i = 0; i < list.length; i++) spot[list[i]] = [laid.x[i] - gx0 + cursorX, laid.y[i] - gy0 + cursorY];
      minX = Math.min(minX, cursorX); maxX = Math.max(maxX, cursorX + w); maxY = Math.max(maxY, cursorY + h);
      cursorX += w + 60; rowHeight = Math.max(rowHeight, h);
    }
    if (roots.length === 0) { minX = 0; maxX = 0; }

    var cols = Math.max(1, Math.ceil(Math.sqrt(loose.length))), middle = (minX + maxX) / 2;
    var gridWidth = (cols - 1) * 30;
    for (i = 0; i < loose.length; i++) {
      spot[loose[i]] = [middle - gridWidth / 2 + (i % cols) * 30, maxY + 60 + Math.floor(i / cols) * 30];
    }
    var out = [];
    for (i = 0; i < n; i++) out.push(spot[i][0], spot[i][1]);
    return out;
  }

  /** Indexes of the labels that contain the typed text, ignoring case. Every character counts as itself. */
  function matches(labels, query) {
    var q = String(query).trim().toLowerCase();
    var out = [];
    if (q === '') return out;
    for (var i = 0; i < labels.length; i++) if (String(labels[i]).toLowerCase().indexOf(q) >= 0) out.push(i);
    return out;
  }

  /** What node i depends on (out) and what depends on it (inn), in edge order. A pair of nodes has at most one edge. */
  function neighbours(edges, i) {
    var out = [], inn = [];
    for (var e = 0; e < edges.length; e++) {
      if (edges[e][0] === i) out.push(edges[e][1]);
      if (edges[e][1] === i) inn.push(edges[e][0]);
    }
    return { out: out, inn: inn };
  }

  var COLORS = ['#e69f00', '#56b4e9', '#009e73', '#cc79a7', '#b9a0ff', '#b5d33d'];
  var SHAPES = ['circle', 'square', 'diamond', 'up', 'down', 'plus'];
  var GLYPHS = { circle: '\u25CF', square: '\u25A0', diamond: '\u25C6', up: '\u25B2', down: '\u25BC', plus: '\u271A' };

  /**
   * How group g is drawn. Colour alone would not do for people who cannot tell the colours apart, so the shape changes too:
   * the first six groups are circles in six colours, the next six squares, and so on. No two of the first 36 look alike.
   * A file in no group (-1) is a pale circle.
   */
  function groupStyle(g) {
    if (g < 0) return { color: '#c3cbd8', shape: 'circle' };
    return { color: COLORS[g % COLORS.length], shape: SHAPES[Math.floor(g / COLORS.length) % SHAPES.length] };
  }

  /** Radius of a node on screen: bigger for a file that changed more where more depends on it. 4.5 for the rest. */
  function radius(score, max) {
    if (!(score > 0) || !(max > 0)) return 4.5;
    return 4.5 + 8 * Math.sqrt(Math.min(score, max) / max);
  }

  if (typeof document === 'undefined') {
    globalThis.kgViewer = { layout: layout, matches: matches, neighbours: neighbours, groupStyle: groupStyle, radius: radius };
    return;
  }

  // ---- The page ----

  var data = JSON.parse(document.getElementById('kg-data').textContent);
  var nodes = data.nodes, edges = data.edges, n = nodes.length;
  var labels = nodes.map(function (v) { return v.label; });
  function el(id) { return document.getElementById(id); }
  var canvas = el('c'), ctx = canvas.getContext('2d');
  var searchBox = el('q'), results = el('results'), detail = el('detail');
  var hideExt = el('hide-ext'), hideTypes = el('hide-types');
  var pos = [], cam = { x: 0, y: 0, k: 1 }, selected = -1, hits = [], neighbourSet = {}, dpr = 1, activeGroup = -1;
  var groups = data.groups || [];
  var maxRisk = 0;
  nodes.forEach(function (v) { if (v.risk && v.risk.score > maxRisk) maxRisk = v.risk.score; });

  var text = n + ' files and modules, ' + edges.length + ' dependencies';
  if (data.omitted > 0) text += ' (' + data.omitted + ' less connected left out)';
  if (data.history) text += '; ' + data.history.commits + ' commits read';
  el('status').textContent = text;

  function iterationsFor(count) { return count <= 300 ? 300 : count <= 1000 ? 150 : 80; }

  function visible(i) { return !(hideExt.checked && nodes[i].external); }

  function inActive(i) { return activeGroup < 0 || nodes[i].group === activeGroup; }

  /** The outline of one node: a circle, or a polygon of the same size. */
  function shapePath(shape, x, y, r) {
    ctx.beginPath();
    if (shape === 'circle') { ctx.arc(x, y, r, 0, Math.PI * 2); return; }
    var k = r * 1.1;
    if (shape === 'square') { ctx.rect(x - r * 0.9, y - r * 0.9, r * 1.8, r * 1.8); return; }
    if (shape === 'diamond') { ctx.moveTo(x, y - k * 1.2); ctx.lineTo(x + k * 1.2, y); ctx.lineTo(x, y + k * 1.2); ctx.lineTo(x - k * 1.2, y); ctx.closePath(); return; }
    if (shape === 'up') { ctx.moveTo(x, y - k * 1.2); ctx.lineTo(x + k * 1.1, y + k * 0.9); ctx.lineTo(x - k * 1.1, y + k * 0.9); ctx.closePath(); return; }
    if (shape === 'down') { ctx.moveTo(x, y + k * 1.2); ctx.lineTo(x + k * 1.1, y - k * 0.9); ctx.lineTo(x - k * 1.1, y - k * 0.9); ctx.closePath(); return; }
    var t = r * 0.45;
    ctx.moveTo(x - t, y - r * 1.1); ctx.lineTo(x + t, y - r * 1.1); ctx.lineTo(x + t, y - t); ctx.lineTo(x + r * 1.1, y - t); ctx.lineTo(x + r * 1.1, y + t); ctx.lineTo(x + t, y + t);
    ctx.lineTo(x + t, y + r * 1.1); ctx.lineTo(x - t, y + r * 1.1); ctx.lineTo(x - t, y + t); ctx.lineTo(x - r * 1.1, y + t); ctx.lineTo(x - r * 1.1, y - t); ctx.lineTo(x - t, y - t); ctx.closePath();
  }

  function resize() {
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    draw();
  }

  function fit() {
    if (n === 0) return;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < n; i++) {
      minX = Math.min(minX, pos[2 * i]); maxX = Math.max(maxX, pos[2 * i]);
      minY = Math.min(minY, pos[2 * i + 1]); maxY = Math.max(maxY, pos[2 * i + 1]);
    }
    var w = canvas.clientWidth || 800, h = canvas.clientHeight || 600;
    cam.k = Math.min((w - 80) / Math.max(maxX - minX, 1), (h - 80) / Math.max(maxY - minY, 1), 4);
    cam.x = w / 2 - ((minX + maxX) / 2) * cam.k;
    cam.y = h / 2 - ((minY + maxY) / 2) * cam.k;
  }

  function sx(i) { return pos[2 * i] * cam.k + cam.x; }
  function sy(i) { return pos[2 * i + 1] * cam.k + cam.y; }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    if (pos.length === 0) return;
    var focus = selected >= 0, e, i;
    ctx.lineWidth = 1;
    for (e = 0; e < edges.length; e++) {
      var a = edges[e][0], b = edges[e][1];
      if (!visible(a) || !visible(b) || (hideTypes.checked && edges[e][2] === 1)) continue;
      var touches = focus && (a === selected || b === selected);
      if (focus && !touches) ctx.globalAlpha = 0.08;
      else if (!focus && !(inActive(a) && inActive(b))) ctx.globalAlpha = 0.06;
      else ctx.globalAlpha = touches ? 0.95 : 0.45;
      ctx.strokeStyle = touches ? (a === selected ? '#7bd88f' : '#f5d76e') : '#6b7488';
      ctx.setLineDash(edges[e][2] === 1 ? [4, 3] : []);
      var x1 = sx(a), y1 = sy(a), x2 = sx(b), y2 = sy(b);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      var dist = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
      if (dist > 14) {
        var ux = (x2 - x1) / dist, uy = (y2 - y1) / dist, tx = x2 - ux * 7, ty = y2 - uy * 7;
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(tx - ux * 6 - uy * 3, ty - uy * 6 + ux * 3); ctx.lineTo(tx - ux * 6 + uy * 3, ty - uy * 6 - ux * 3); ctx.closePath();
        ctx.fillStyle = ctx.strokeStyle; ctx.fill();
      }
    }
    ctx.setLineDash([]);
    var showAll = n <= 60 || cam.k > 1.6, marked = {};
    for (i = 0; i < hits.length; i++) marked[hits[i]] = true;
    for (i = 0; i < n; i++) {
      if (!visible(i)) continue;
      var isSel = i === selected, isNear = neighbourSet[i] === true, isHit = marked[i] === true;
      ctx.globalAlpha = (focus && !isSel && !isNear) || !inActive(i) ? 0.3 : 1;
      var r = radius(nodes[i].risk ? nodes[i].risk.score : 0, maxRisk) + (isSel ? 2.5 : 0);
      if (nodes[i].external) {
        // A module outside the project is a ring, not a disc, so it differs from a file by more than a shade of grey.
        ctx.strokeStyle = '#8b93a1'; ctx.lineWidth = 2;
        shapePath('circle', sx(i), sy(i), r - 1); ctx.stroke(); ctx.lineWidth = 1;
      } else {
        var st = groupStyle(nodes[i].group);
        ctx.fillStyle = st.color;
        shapePath(st.shape, sx(i), sy(i), r); ctx.fill();
      }
      if (nodes[i].inCycle) { ctx.strokeStyle = '#ff6b6b'; ctx.lineWidth = 2; shapePath('circle', sx(i), sy(i), r + 4); ctx.stroke(); ctx.lineWidth = 1; }
      if (isSel || isHit) { ctx.strokeStyle = '#f5d76e'; ctx.lineWidth = 2; shapePath('circle', sx(i), sy(i), r + 7); ctx.stroke(); ctx.lineWidth = 1; }
      if (showAll || isSel || isNear || isHit) {
        ctx.globalAlpha = 1;
        ctx.font = '12px system-ui, sans-serif';
        var label = labels[i], w = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(15,17,21,0.85)';
        ctx.fillRect(sx(i) + 7, sy(i) - 8, w + 6, 16);
        ctx.fillStyle = '#e6e8ee';
        ctx.fillText(label, sx(i) + 10, sy(i) + 4);
      }
    }
    ctx.globalAlpha = 1;
  }

  function addList(parent, title, ids) {
    var h = document.createElement('h2');
    h.textContent = title + ' (' + ids.length + ')';
    parent.appendChild(h);
    var ul = document.createElement('ul');
    var shown = ids.slice(0, 100);
    for (var i = 0; i < shown.length; i++) ul.appendChild(item(shown[i]));
    if (ids.length > shown.length) {
      var more = document.createElement('li');
      more.className = 'note';
      more.textContent = '...and ' + (ids.length - shown.length) + ' more';
      ul.appendChild(more);
    }
    parent.appendChild(ul);
  }

  function item(index) {
    var li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button';
    b.textContent = labels[index] + (nodes[index].external ? ' (external)' : '');
    b.addEventListener('click', function () { select(index, true); });
    li.appendChild(b);
    return li;
  }

  function select(i, center) {
    selected = i;
    neighbourSet = {};
    detail.textContent = '';
    if (i >= 0) {
      var nb = neighbours(edges, i), t = document.createElement('div');
      for (var j = 0; j < nb.out.length; j++) neighbourSet[nb.out[j]] = true;
      for (j = 0; j < nb.inn.length; j++) neighbourSet[nb.inn[j]] = true;
      t.className = 'title';
      t.textContent = labels[i];
      detail.appendChild(t);
      if (nodes[i].inCycle) { var c = document.createElement('div'); c.className = 'note'; c.textContent = 'Part of a dependency cycle.'; detail.appendChild(c); }
      if (nodes[i].group >= 0) { var gd = document.createElement('div'); gd.className = 'note'; gd.textContent = 'Group: ' + groups[nodes[i].group].name; detail.appendChild(gd); }
      if (nodes[i].risk) {
        var rd = document.createElement('div');
        rd.className = 'note';
        rd.textContent = 'Changed in ' + nodes[i].risk.commits + ' commits; ' + nodes[i].risk.dependants + ' files depend on it.';
        detail.appendChild(rd);
      }
      addList(detail, 'Depends on', nb.out);
      addList(detail, 'Used by', nb.inn);
      if (center) { cam.x = canvas.clientWidth / 2 - pos[2 * i] * cam.k; cam.y = canvas.clientHeight / 2 - pos[2 * i + 1] * cam.k; }
    } else {
      detail.textContent = 'Click a node, or search for one. Drag to pan, scroll to zoom. Dashed lines are type-only dependencies; a red ring marks a file in a dependency cycle.' + (groups.length > 0 ? ' Colour and shape show the group; click a group to pick it out.' : '');
    }
    draw();
  }

  function showGroups() {
    var ul = el('groups'), i;
    if (groups.length === 0) return;
    el('groups-title').hidden = false;
    for (i = 0; i < groups.length; i++) {
      (function (g) {
        var li = document.createElement('li'), b = document.createElement('button'), mark = document.createElement('span'), st = groupStyle(g);
        b.type = 'button';
        b.setAttribute('aria-pressed', 'false');
        mark.className = 'glyph';
        mark.textContent = GLYPHS[st.shape];
        mark.style.color = st.color;
        b.appendChild(mark);
        b.appendChild(document.createTextNode(groups[g].name + ' (' + groups[g].size + ')'));
        b.addEventListener('click', function () {
          activeGroup = activeGroup === g ? -1 : g;
          var all = ul.getElementsByTagName('button');
          for (var k = 0; k < all.length; k++) all[k].setAttribute('aria-pressed', k === activeGroup ? 'true' : 'false');
          draw();
        });
        li.appendChild(b);
        ul.appendChild(li);
      })(i);
    }
  }

  function showRisky() {
    var ranked = [], i;
    for (i = 0; i < n; i++) if (nodes[i].risk) ranked.push(i);
    if (ranked.length === 0) return;
    ranked.sort(function (a, b) { return nodes[b].risk.score - nodes[a].risk.score || a - b; });
    el('risky-title').hidden = false;
    var ul = el('risky'), shown = ranked.slice(0, 10);
    for (i = 0; i < shown.length; i++) {
      var li = item(shown[i]), r = nodes[shown[i]].risk;
      li.firstChild.textContent = labels[shown[i]] + ' - ' + r.commits + ' commits, ' + r.dependants + ' dependants';
      ul.appendChild(li);
    }
  }

  function runSearch() {
    hits = matches(labels, searchBox.value);
    results.textContent = '';
    var shown = hits.slice(0, 30);
    for (var i = 0; i < shown.length; i++) results.appendChild(item(shown[i]));
    if (hits.length > shown.length) {
      var more = document.createElement('li');
      more.className = 'note';
      more.textContent = '...and ' + (hits.length - shown.length) + ' more';
      results.appendChild(more);
    }
    draw();
  }

  function nodeAt(px, py) {
    var best = -1, bestD = 100;
    for (var i = 0; i < n; i++) {
      if (!visible(i)) continue;
      var d = (sx(i) - px) * (sx(i) - px) + (sy(i) - py) * (sy(i) - py);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  var drag = null;
  canvas.addEventListener('pointerdown', function (ev) {
    drag = { x: ev.clientX, y: ev.clientY, cx: cam.x, cy: cam.y, moved: false };
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener('pointermove', function (ev) {
    if (!drag) return;
    var mx = ev.clientX - drag.x, my = ev.clientY - drag.y;
    if (Math.abs(mx) + Math.abs(my) > 3) drag.moved = true;
    if (drag.moved) { cam.x = drag.cx + mx; cam.y = drag.cy + my; draw(); }
  });
  canvas.addEventListener('pointerup', function (ev) {
    var wasClick = drag && !drag.moved;
    drag = null;
    if (wasClick) {
      var box = canvas.getBoundingClientRect();
      select(nodeAt(ev.clientX - box.left, ev.clientY - box.top), false);
    }
  });
  canvas.addEventListener('wheel', function (ev) {
    ev.preventDefault();
    var box = canvas.getBoundingClientRect(), px = ev.clientX - box.left, py = ev.clientY - box.top;
    var factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15, next = Math.min(Math.max(cam.k * factor, 0.02), 40);
    cam.x = px - (px - cam.x) * (next / cam.k);
    cam.y = py - (py - cam.y) * (next / cam.k);
    cam.k = next;
    draw();
  }, { passive: false });
  searchBox.addEventListener('input', runSearch);
  searchBox.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && hits.length > 0) select(hits[0], true); });
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') select(-1, false); });
  hideExt.addEventListener('change', draw);
  hideTypes.addEventListener('change', draw);
  window.addEventListener('resize', resize);

  select(-1, false);
  showGroups();
  showRisky();
  // Let the page show first; the layout of a large graph takes a moment.
  setTimeout(function () {
    pos = layout(n, edges, iterationsFor(n));
    resize();
    fit();
    draw();
  }, 20);
})();
`;
