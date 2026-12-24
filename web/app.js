/* Slate: an endless whiteboard. Everything on the board is a plain object in `doc.elements`,
   drawn onto one canvas. The Mac app (macos/main.swift) handles windows and files and talks
   to this page through window.slate and webkit.messageHandlers.slate. */
"use strict";

const $ = (id) => document.getElementById(id);
const NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.slate);
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const canvas = $("board");
const ctx = canvas.getContext("2d");

// ---------------------------------------------------------------- state
let doc = { elements: [], background: "dots" };
let view = { x: 0, y: 0, z: 1 };          // screen = world * z + (x, y)
let tool = "pen";
let selected = new Set();
let history = [], future = [];
let dirty = false, hasFile = false;
let spaceDown = false;
let drag = null;                            // the gesture in progress
let editing = null;                         // { id } while a text box is open
let needsDraw = true;
let hidden = new Set();                     // elements the eraser is about to remove
let lastClick = { t: 0, id: null };         // for double-clicks on text
let hoverEraser = null;                     // where to draw the eraser circle

const COLORS = ["#1f2328", "#2f6fed", "#e5484d", "#30a46c", "#f76b15", "#8e4ec6"];
const MARKER_COLORS = ["#ffd60a", "#7ee081", "#7cc4ff", "#ff9ecb", "#ffb86b", "#c4a7ff"];
const NOTE_COLORS = ["#fff3a3", "#ffd6e7", "#cdeccf", "#d4e6ff", "#ffe1c4", "#e7dcff"];
const SIZES = {
  pen: [2, 4, 8], marker: [12, 20, 32], eraser: [10, 24, 48], shape: [2, 4, 8], text: [20, 32, 52], note: [18, 24, 32],
  table: [1.5, 2.5, 4],
};
const settings = {
  pen: { color: COLORS[0], size: 4 },
  marker: { color: MARKER_COLORS[0], size: 20 },
  eraser: { size: 24, mode: "object" },   // object: whole things; stroke: only the ink it passes over
  shape: { color: COLORS[1], size: 4, fill: false },
  text: { color: COLORS[0], size: 32 },
  note: { color: NOTE_COLORS[0], size: 24 },
  table: { color: COLORS[0], size: 2.5, rows: 3, cols: 3, header: true },
};
const groupOf = (t) => (["line", "arrow", "rect", "ellipse"].includes(t) ? "shape" : t);

const uid = () => Math.random().toString(36).slice(2, 10);
const clone = (o) => JSON.parse(JSON.stringify(o));
const byId = (id) => doc.elements.find((e) => e.id === id);
const redraw = () => { needsDraw = true; };

// ---------------------------------------------------------------- history
function commit(next) {
  history.push(doc.elements);
  if (history.length > 300) history.shift();
  future = [];
  doc.elements = next;
  changed();
}
function undo() {
  if (!history.length) return;
  future.push(doc.elements);
  doc.elements = history.pop();
  selected = new Set([...selected].filter(byId));
  changed();
}
function redo() {
  if (!future.length) return;
  history.push(doc.elements);
  doc.elements = future.pop();
  changed();
}
function changed() {
  dirty = true;
  redraw();
  updateButtons();
  tell({ type: "dirty", dirty: true });
  scheduleAutosave();
}
let autosaveTimer = 0;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    // The Mac app keeps every board: the first change of a new board gives it a file (or a Drive file).
    if (NATIVE && (doc.elements.length || hasFile)) tell({ type: "autosave", data: serialize(), thumb: thumbnail() });
    if (!NATIVE) try { localStorage.setItem("slate-board", serialize()); } catch (e) { /* full or blocked */ }
  }, 1200);
}

// ---------------------------------------------------------------- geometry
const toWorld = (sx, sy) => ({ x: (sx - view.x) / view.z, y: (sy - view.y) / view.z });

function textLines(el) { return (el.text || "").split("\n"); }
function measureText(el) {
  ctx.save();
  ctx.font = `${el.size}px ${fontFamily}`;
  const w = Math.max(...textLines(el).map((l) => ctx.measureText(l).width), el.size * 0.5);
  ctx.restore();
  return { w, h: textLines(el).length * el.size * 1.25 };
}
const fontFamily = getComputedStyle(document.body).fontFamily;

function bounds(el) {
  if (el._b) return el._b;
  let b;
  if (el.type === "stroke") {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of el.points) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    const r = el.size;
    b = { x: x0 - r, y: y0 - r, w: x1 - x0 + 2 * r, h: y1 - y0 + 2 * r };
  } else if (el.type === "line" || el.type === "arrow") {
    const r = el.size + (el.type === "arrow" ? el.size * 4 + 6 : 0);
    b = { x: Math.min(el.x1, el.x2) - r, y: Math.min(el.y1, el.y2) - r, w: Math.abs(el.x2 - el.x1) + 2 * r, h: Math.abs(el.y2 - el.y1) + 2 * r };
  } else if (el.type === "text") {
    const m = measureText(el);
    b = { x: el.x, y: el.y, w: m.w, h: m.h };
  } else {
    const r = el.type === "rect" || el.type === "ellipse" ? el.size / 2 : 0;
    b = { x: el.x - r, y: el.y - r, w: el.w + 2 * r, h: el.h + 2 * r };
  }
  Object.defineProperty(el, "_b", { value: b, enumerable: false, configurable: true });
  return b;
}
function unionBounds(els) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const el of els) {
    const b = bounds(el);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Is world point (x, y) within `tol` of the element's ink?
function hits(el, x, y, tol) {
  const b = bounds(el);
  if (x < b.x - tol || y < b.y - tol || x > b.x + b.w + tol || y > b.y + b.h + tol) return false;
  switch (el.type) {
    case "stroke": {
      const r = el.size / 2 + tol, p = el.points;
      if (p.length === 1) return Math.hypot(x - p[0][0], y - p[0][1]) <= r;
      for (let i = 1; i < p.length; i++) if (segDist(x, y, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) <= r) return true;
      return false;
    }
    case "line": case "arrow":
      return segDist(x, y, el.x1, el.y1, el.x2, el.y2) <= el.size / 2 + tol;
    case "rect": {
      if (el.fill) return true;
      const inner = x > el.x + tol + el.size && x < el.x + el.w - tol - el.size && y > el.y + tol + el.size && y < el.y + el.h - tol - el.size;
      return !inner;
    }
    case "ellipse": {
      const rx = el.w / 2, ry = el.h / 2, cx = el.x + rx, cy = el.y + ry;
      if (rx < 1 || ry < 1) return true;
      const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (el.fill) return d <= 1 + tol / Math.min(rx, ry);
      return Math.abs(d - 1) * Math.min(rx, ry) <= el.size / 2 + tol;
    }
    default: return true; // text, note, image: the whole box
  }
}
function topHit(x, y) {
  const tol = 6 / view.z;
  for (let i = doc.elements.length - 1; i >= 0; i--) if (hits(doc.elements[i], x, y, tol)) return doc.elements[i];
  return null;
}

// Transform a copy of an element: move by (dx, dy), then scale by s around (ox, oy).
function transformed(el, dx, dy, s = 1, ox = 0, oy = 0) {
  const e = clone(el);
  const X = (v) => ox + (v + dx - ox) * s, Y = (v) => oy + (v + dy - oy) * s;
  if (e.type === "stroke") { e.points = e.points.map(([x, y, p]) => [X(x), Y(y), p]); e.size *= s; }
  else if (e.type === "line" || e.type === "arrow") { e.x1 = X(e.x1); e.y1 = Y(e.y1); e.x2 = X(e.x2); e.y2 = Y(e.y2); e.size *= s; }
  else { e.x = X(e.x); e.y = Y(e.y); if (e.w != null) { e.w *= s; e.h *= s; } if (e.type !== "image") e.size *= s; }
  if (e.type === "rect" || e.type === "ellipse") e.size = el.size * s;
  if (e.type === "table") { e.size = el.size * Math.sqrt(s); e.fontSize = (el.fontSize || 18) * s; }
  return e;
}

// ---------------------------------------------------------------- drawing
const images = new Map(); // src -> HTMLImageElement
function imageFor(src) {
  let img = images.get(src);
  if (!img) { img = new Image(); img.onload = redraw; img.src = src; images.set(src, img); }
  return img;
}

function strokeWidth(el, p) { return el.pressure ? el.size * (0.35 + 1.3 * p) : el.size; }

function drawStroke(c, el) {
  const p = el.points;
  c.lineCap = "round"; c.lineJoin = "round";
  c.strokeStyle = el.color; c.fillStyle = el.color;
  if (el.tool === "marker") { c.globalAlpha = 0.4; c.globalCompositeOperation = "multiply"; }
  if (p.length === 1) {
    c.beginPath(); c.arc(p[0][0], p[0][1], strokeWidth(el, p[0][2]) / 2, 0, Math.PI * 2); c.fill();
  } else if (!el.pressure) {
    c.lineWidth = el.size;
    c.beginPath(); c.moveTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length - 1; i++) {
      c.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
    }
    c.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
    c.stroke();
  } else {
    // Pressure: each piece gets its own width; round caps hide the joins.
    let mx = p[0][0], my = p[0][1];
    for (let i = 1; i < p.length; i++) {
      const nx = i < p.length - 1 ? (p[i][0] + p[i + 1][0]) / 2 : p[i][0];
      const ny = i < p.length - 1 ? (p[i][1] + p[i + 1][1]) / 2 : p[i][1];
      c.lineWidth = strokeWidth(el, p[i][2]);
      c.beginPath(); c.moveTo(mx, my); c.quadraticCurveTo(p[i][0], p[i][1], nx, ny); c.stroke();
      mx = nx; my = ny;
    }
  }
  c.globalAlpha = 1; c.globalCompositeOperation = "source-over";
}

function drawArrowHead(c, el) {
  const a = Math.atan2(el.y2 - el.y1, el.x2 - el.x1);
  const len = Math.max(10, el.size * 4);
  c.beginPath();
  c.moveTo(el.x2 - len * Math.cos(a - 0.45), el.y2 - len * Math.sin(a - 0.45));
  c.lineTo(el.x2, el.y2);
  c.lineTo(el.x2 - len * Math.cos(a + 0.45), el.y2 - len * Math.sin(a + 0.45));
  c.stroke();
}

function wrapNote(c, el) {
  const pad = el.size * 0.6, maxW = el.w - 2 * pad, out = [];
  for (const para of textLines(el)) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const test = line + word;
      if (c.measureText(test).width > maxW && line.trim()) { out.push(line.trimEnd()); line = word.trimStart(); }
      else line = test;
    }
    out.push(line);
  }
  return out;
}

// A table: rounded outer edge, inner grid lines, text in each cell (cells["r,c"]).
function cellRect(el, r, col) {
  const cw = el.w / el.cols, ch = el.h / el.rows;
  return { x: el.x + col * cw, y: el.y + r * ch, w: cw, h: ch };
}
function cellAt(el, x, y) {
  const col = Math.min(el.cols - 1, Math.max(0, Math.floor((x - el.x) / (el.w / el.cols))));
  const r = Math.min(el.rows - 1, Math.max(0, Math.floor((y - el.y) / (el.h / el.rows))));
  return [r, col];
}
function wrapLines(c, text, maxW) {
  const out = [];
  for (const para of (text || "").split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      const test = line + word;
      if (c.measureText(test).width > maxW && line.trim()) { out.push(line.trimEnd()); line = word.trimStart(); }
      else line = test;
    }
    out.push(line);
  }
  return out;
}
function drawTable(c, el) {
  const rad = Math.min(10, el.w / el.cols / 3, el.h / el.rows / 3);
  c.save();
  c.lineJoin = "round"; c.lineCap = "round";
  c.beginPath();
  c.roundRect ? c.roundRect(el.x, el.y, el.w, el.h, rad) : c.rect(el.x, el.y, el.w, el.h);
  c.fillStyle = "rgba(255,255,255,0.85)"; c.fill();
  c.save(); c.clip();
  if (el.header) { c.fillStyle = el.color; c.globalAlpha = 0.08; c.fillRect(el.x, el.y, el.w, el.h / el.rows); c.globalAlpha = 1; }
  c.strokeStyle = el.color; c.globalAlpha = 0.55; c.lineWidth = el.size * 0.6;
  c.beginPath();
  for (let i = 1; i < el.cols; i++) { const x = el.x + el.w * i / el.cols; c.moveTo(x, el.y); c.lineTo(x, el.y + el.h); }
  for (let j = 1; j < el.rows; j++) { const y = el.y + el.h * j / el.rows; c.moveTo(el.x, y); c.lineTo(el.x + el.w, y); }
  c.stroke();
  c.restore();
  c.globalAlpha = 1; c.strokeStyle = el.color; c.lineWidth = el.size;
  c.beginPath();
  c.roundRect ? c.roundRect(el.x, el.y, el.w, el.h, rad) : c.rect(el.x, el.y, el.w, el.h);
  c.stroke();
  const fs = el.fontSize || 18, pad = fs * 0.45;
  c.font = `${fs}px ${fontFamily}`; c.textBaseline = "top"; c.fillStyle = "#1f2328";
  for (const [key, text] of Object.entries(el.cells || {})) {
    const [r, col] = key.split(",").map(Number);
    if (r >= el.rows || col >= el.cols || !text) continue;
    if (editing && editing.id === el.id && editing.cell && editing.cell[0] === r && editing.cell[1] === col) continue;
    const cr = cellRect(el, r, col);
    c.save(); c.beginPath(); c.rect(cr.x, cr.y, cr.w, cr.h); c.clip();
    if (el.header && r === 0) c.font = `600 ${fs}px ${fontFamily}`; else c.font = `${fs}px ${fontFamily}`;
    wrapLines(c, text, cr.w - 2 * pad).forEach((l, i) => c.fillText(l, cr.x + pad, cr.y + pad + i * fs * 1.25));
    c.restore();
  }
  c.restore();
}

function drawElement(c, el) {
  switch (el.type) {
    case "stroke": drawStroke(c, el); break;
    case "line": case "arrow":
      c.strokeStyle = el.color; c.lineWidth = el.size; c.lineCap = "round"; c.lineJoin = "round";
      c.beginPath(); c.moveTo(el.x1, el.y1); c.lineTo(el.x2, el.y2); c.stroke();
      if (el.type === "arrow") drawArrowHead(c, el);
      break;
    case "rect": case "ellipse":
      c.strokeStyle = el.color; c.lineWidth = el.size; c.lineJoin = "round";
      c.beginPath();
      if (el.type === "rect") c.rect(el.x, el.y, el.w, el.h);
      else c.ellipse(el.x + el.w / 2, el.y + el.h / 2, Math.abs(el.w / 2), Math.abs(el.h / 2), 0, 0, Math.PI * 2);
      if (el.fill) { c.globalAlpha = 0.18; c.fillStyle = el.color; c.fill(); c.globalAlpha = 1; }
      c.stroke();
      break;
    case "text":
      if (editing && editing.id === el.id) break;
      c.fillStyle = el.color; c.font = `${el.size}px ${fontFamily}`; c.textBaseline = "top";
      textLines(el).forEach((l, i) => c.fillText(l, el.x, el.y + i * el.size * 1.25 + el.size * 0.1));
      break;
    case "table": drawTable(c, el); break;
    case "note": {
      c.save();
      c.shadowColor = "rgba(20,24,31,0.18)"; c.shadowBlur = 12; c.shadowOffsetY = 3;
      c.fillStyle = el.color; c.fillRect(el.x, el.y, el.w, el.h);
      c.restore();
      if (editing && editing.id === el.id) break;
      c.fillStyle = "#1f2328"; c.font = `${el.size}px ${fontFamily}`; c.textBaseline = "top";
      const pad = el.size * 0.6;
      c.save(); c.beginPath(); c.rect(el.x, el.y, el.w, el.h); c.clip();
      wrapNote(c, el).forEach((l, i) => c.fillText(l, el.x + pad, el.y + pad + i * el.size * 1.25));
      c.restore();
      break;
    }
    case "image": {
      const img = imageFor(el.src);
      if (img.complete && img.naturalWidth) c.drawImage(img, el.x, el.y, el.w, el.h);
      else { c.fillStyle = "#f1f2f4"; c.fillRect(el.x, el.y, el.w, el.h); }
      break;
    }
  }
}

function drawBackground(w, h) {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  if (doc.background === "plain") return;
  let step = 24 * view.z;
  while (step < 12) step *= 2;
  while (step > 64) step /= 2;
  const ox = ((view.x % step) + step) % step, oy = ((view.y % step) + step) % step;
  if (doc.background === "dots") {
    ctx.fillStyle = "#cfd3d8";
    const r = 1.1;
    for (let x = ox; x < w; x += step) for (let y = oy; y < h; y += step) ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  } else {
    ctx.strokeStyle = "#eceef1"; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = ox; x < w; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, h); }
    for (let y = oy; y < h; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5); }
    ctx.stroke();
  }
}

const HANDLE = 9;
function selectionBox() {
  const els = doc.elements.filter((e) => selected.has(e.id));
  return unionBounds(els);
}

function draw() {
  needsDraw = false;
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawBackground(w, h);

  ctx.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.x, dpr * view.y);
  const vis = { x: -view.x / view.z, y: -view.y / view.z, w: w / view.z, h: h / view.z };
  for (const el of doc.elements) {
    if (hidden.has(el.id) || !overlaps(bounds(el), vis)) continue;
    if (drag && drag.preview && drag.moving && selected.has(el.id)) continue;
    drawElement(ctx, el);
  }
  if (drag && drag.preview) for (const el of [].concat(drag.preview)) drawElement(ctx, el);

  // selection, in screen space so lines stay thin at any zoom
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const box = drag && drag.moving ? drag.box : selectionBox();
  if (box && selected.size) {
    const sx = box.x * view.z + view.x - 4, sy = box.y * view.z + view.y - 4, sw = box.w * view.z + 8, sh = box.h * view.z + 8;
    ctx.strokeStyle = "#2f6fed"; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]);
    ctx.strokeRect(sx, sy, sw, sh); ctx.setLineDash([]);
    ctx.fillStyle = "#fff"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.rect(sx + sw - HANDLE / 2, sy + sh - HANDLE / 2, HANDLE, HANDLE); ctx.fill(); ctx.stroke();
  }
  if (drag && drag.kind === "marquee") {
    const r = drag.rect;
    ctx.fillStyle = "rgba(47,111,237,0.08)"; ctx.strokeStyle = "rgba(47,111,237,0.6)"; ctx.lineWidth = 1;
    ctx.fillRect(r.x, r.y, r.w, r.h); ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w, r.h);
  }
  const ec = tool === "eraser" ? (drag && drag.cursor) || hoverEraser : null;
  if (ec) {
    ctx.strokeStyle = "rgba(31,35,40,0.55)"; ctx.lineWidth = 1; ctx.fillStyle = "rgba(255,255,255,0.5)";
    ctx.beginPath(); ctx.arc(ec.x, ec.y, settings.eraser.size / 2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}
function frame() { if (needsDraw) draw(); requestAnimationFrame(frame); }

// ---------------------------------------------------------------- pointer input
function screenPt(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function hasRealPressure(e) { return e.pointerType === "pen" && e.pressure > 0 && e.pressure !== 0.5; }

let swallowClick = false;
function onDown(e) {
  if (editing || swallowClick) { finishEditing(); swallowClick = false; return; } // this click only ends typing
  if (e.button === 2) return;
  canvas.setPointerCapture(e.pointerId);
  const s = screenPt(e), w = toWorld(s.x, s.y);

  if (e.button === 1 || spaceDown || tool === "hand") {
    drag = { kind: "pan", sx: s.x, sy: s.y, vx: view.x, vy: view.y };
    setCursor("grabbing");
    return;
  }
  if (tool === "pen" || tool === "marker") {
    const st = settings[tool];
    const el = { id: uid(), type: "stroke", tool, color: st.color, size: st.size, pressure: hasRealPressure(e) && tool === "pen",
      points: [[round(w.x), round(w.y), e.pressure || 0.5]] };
    drag = { kind: "draw", preview: el };
  } else if (tool === "eraser") {
    drag = { kind: "erase", last: w, cursor: s, removed: new Set(), partial: settings.eraser.mode === "stroke", base: doc.elements };
    eraseAt(w, w);
  } else if (["line", "arrow", "rect", "ellipse", "table"].includes(tool)) {
    drag = { kind: "shape", start: w, preview: null };
  } else if (tool === "text" || tool === "note") {
    const hit = topHit(w.x, w.y);
    if (hit && hit.type === tool) { startEditing(hit); drag = null; return; }
    const st = settings[tool];
    const el = tool === "text"
      ? { id: uid(), type: "text", x: round(w.x), y: round(w.y - st.size * 0.6), text: "", color: st.color, size: st.size }
      : { id: uid(), type: "note", x: round(w.x - 100), y: round(w.y - 20), w: 200, h: 200, text: "", color: st.color, size: st.size };
    commit([...doc.elements, el]);
    startEditing(el, true);
    return;
  } else if (tool === "select") {
    const box = selectionBox();
    if (box && selected.size) {
      const hx = box.x * view.z + view.x + box.w * view.z + 4, hy = box.y * view.z + view.y + box.h * view.z + 4;
      if (Math.abs(s.x - hx) <= HANDLE && Math.abs(s.y - hy) <= HANDLE) {
        drag = { kind: "scale", box0: box, box, start: w, moving: true };
        return;
      }
    }
    const hit = topHit(w.x, w.y);
    if (hit) {
      if (e.shiftKey) { selected.has(hit.id) ? selected.delete(hit.id) : selected.add(hit.id); }
      else if (!selected.has(hit.id)) selected = new Set([hit.id]);
      const box0 = selectionBox();
      drag = { kind: "move", start: w, moved: false, box0, box: box0, moving: true };
      if (e.altKey) drag.duplicate = true;
      updateButtons();
    } else {
      if (!e.shiftKey) selected = new Set();
      drag = { kind: "marquee", ss: s, rect: { x: s.x, y: s.y, w: 0, h: 0 }, base: new Set(selected) };
      updateButtons();
    }
  }
  redraw();
}

function onMove(e) {
  const s = screenPt(e);
  if (tool === "eraser" && !drag) { hoverEraser = s; redraw(); }
  if (!drag) { updateHoverCursor(s); return; }
  const w = toWorld(s.x, s.y);
  switch (drag.kind) {
    case "pan":
      view.x = drag.vx + s.x - drag.sx; view.y = drag.vy + s.y - drag.sy; viewChanged(); break;
    case "draw": {
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      const pts = drag.preview.points;
      for (const ev of events.length ? events : [e]) {
        const p = toWorld(screenPt(ev).x, screenPt(ev).y);
        const last = pts[pts.length - 1];
        if (Math.hypot(p.x - last[0], p.y - last[1]) * view.z < 1.5) continue;
        if (hasRealPressure(ev) && drag.preview.tool === "pen") drag.preview.pressure = true;
        pts.push([round(p.x), round(p.y), ev.pressure || 0.5]);
      }
      delete drag.preview._b;
      break;
    }
    case "erase":
      eraseAt(drag.last, w); drag.last = w; drag.cursor = s; break;
    case "shape":
      drag.preview = shapeFrom(drag.start, w, e.shiftKey);
      if (tool === "table") showSizeTag(s, `${settings.table.rows} × ${settings.table.cols}`);
      break;
    case "move": {
      let dx = w.x - drag.start.x, dy = w.y - drag.start.y;
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      if (Math.hypot(dx, dy) * view.z > 2) drag.moved = true;
      if (!drag.moved) break;
      drag.preview = doc.elements.filter((el) => selected.has(el.id)).map((el) => transformed(el, dx, dy));
      if (drag.duplicate) drag.moving = false; // the originals stay where they are
      drag.box = { ...drag.box0, x: drag.box0.x + dx, y: drag.box0.y + dy };
      break;
    }
    case "scale": {
      // scale around the top-left corner, keeping the proportions
      const b = drag.box0;
      const k = Math.max(0.05, Math.hypot(w.x - b.x, w.y - b.y) / (Math.hypot(b.w, b.h) || 1));
      drag.preview = doc.elements.filter((el) => selected.has(el.id)).map((el) => transformed(el, 0, 0, k, b.x, b.y));
      drag.box = { x: b.x, y: b.y, w: b.w * k, h: b.h * k };
      break;
    }
    case "marquee": {
      const r = { x: Math.min(drag.ss.x, s.x), y: Math.min(drag.ss.y, s.y), w: Math.abs(s.x - drag.ss.x), h: Math.abs(s.y - drag.ss.y) };
      drag.rect = r;
      const wr = { x: (r.x - view.x) / view.z, y: (r.y - view.y) / view.z, w: r.w / view.z, h: r.h / view.z };
      selected = new Set(drag.base);
      for (const el of doc.elements) if (overlaps(bounds(el), wr)) selected.add(el.id);
      updateButtons();
      break;
    }
  }
  redraw();
}

const sizeTag = document.createElement("div");
sizeTag.className = "size-tag"; sizeTag.hidden = true; document.body.appendChild(sizeTag);
function showSizeTag(s, text) { sizeTag.hidden = false; sizeTag.textContent = text; sizeTag.style.left = s.x + 14 + "px"; sizeTag.style.top = s.y + 14 + "px"; }

function onUp() {
  sizeTag.hidden = true;
  if (!drag) return;
  const d = drag;
  drag = null;
  switch (d.kind) {
    case "pan": setCursorForTool(); break;
    case "draw": commit([...doc.elements, d.preview]); break;
    case "erase":
      if (d.partial) {
        if (d.changed) { history.push(d.base); future = []; changed(); }
      } else if (d.removed.size) commit(doc.elements.filter((el) => !d.removed.has(el.id)));
      hidden = new Set();
      break;
    case "shape":
      if (d.preview && (bounds(d.preview).w > 4 || bounds(d.preview).h > 4)) {
        commit([...doc.elements, d.preview]);
        if (d.preview.type === "table") {
          // ready to type: the first cell opens straight away
          setTool("select");
          startEditing(d.preview, false, [0, 0]);
        }
      }
      break;
    case "move":
      if (d.moved) {
        if (d.duplicate) {
          const copies = d.preview.map((el) => ({ ...el, id: uid() }));
          commit([...doc.elements, ...copies]);
          selected = new Set(copies.map((c) => c.id));
        } else {
          const moved = new Map(d.preview.map((el) => [el.id, el]));
          commit(doc.elements.map((el) => moved.get(el.id) || el));
        }
      } else {
        const hit = topHit(d.start.x, d.start.y);
        const dbl = hit && Date.now() - lastClick.t < 400 && lastClick.id === hit.id;
        if (dbl && (hit.type === "text" || hit.type === "note")) startEditing(hit);
        if (dbl && hit.type === "table") startEditing(hit, false, cellAt(hit, d.start.x, d.start.y));
        lastClick = { t: Date.now(), id: hit ? hit.id : null };
      }
      break;
    case "scale":
      if (d.preview) {
        const scaled = new Map(d.preview.map((el) => [el.id, el]));
        commit(doc.elements.map((el) => scaled.get(el.id) || el));
      }
      break;
  }
  updateButtons();
  redraw();
}

const round = (v) => Math.round(v * 10) / 10;

function shapeFrom(a, b, constrain) {
  if (tool === "table") {
    const t = settings.table;
    let w = b.x - a.x, h = b.y - a.y;
    if (constrain) { // square cells
      const cell = Math.max(Math.abs(w) / t.cols, Math.abs(h) / t.rows);
      w = Math.sign(w || 1) * cell * t.cols; h = Math.sign(h || 1) * cell * t.rows;
    }
    const W = Math.max(Math.abs(w), t.cols * 12), H = Math.max(Math.abs(h), t.rows * 12);
    return { id: uid(), type: "table", x: round(w < 0 ? a.x - W : a.x), y: round(h < 0 ? a.y - H : a.y), w: round(W), h: round(H),
      rows: t.rows, cols: t.cols, header: t.header, color: t.color, size: t.size, fontSize: Math.round(Math.min(22, Math.max(12, H / t.rows * 0.42))), cells: {} };
  }
  const st = settings.shape;
  if (tool === "line" || tool === "arrow") {
    let x2 = b.x, y2 = b.y;
    if (constrain) {
      const ang = Math.round(Math.atan2(y2 - a.y, x2 - a.x) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(x2 - a.x, y2 - a.y);
      x2 = a.x + len * Math.cos(ang); y2 = a.y + len * Math.sin(ang);
    }
    return { id: uid(), type: tool, x1: round(a.x), y1: round(a.y), x2: round(x2), y2: round(y2), color: st.color, size: st.size };
  }
  let w = b.x - a.x, h = b.y - a.y;
  if (constrain) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
  return { id: uid(), type: tool, x: round(Math.min(a.x, a.x + w)), y: round(Math.min(a.y, a.y + h)), w: round(Math.abs(w)), h: round(Math.abs(h)),
    color: st.color, size: st.size, fill: st.fill };
}

// The object eraser removes every element its path touches; the stroke eraser cuts away
// only the part of pen and highlighter ink under it (like the two erasers in Microsoft Whiteboard).
function eraseAt(a, b) {
  const r = settings.eraser.size / 2 / view.z;
  if (drag.partial) {
    const box = { x: Math.min(a.x, b.x) - r, y: Math.min(a.y, b.y) - r, w: Math.abs(b.x - a.x) + 2 * r, h: Math.abs(b.y - a.y) + 2 * r };
    let any = false;
    const next = [];
    for (const el of doc.elements) {
      if (el.type !== "stroke" || !overlaps(bounds(el), box)) { next.push(el); continue; }
      const pieces = cutStroke(el, a, b, r);
      if (pieces === null) next.push(el); else { any = true; next.push(...pieces); }
    }
    if (any) { doc.elements = next; drag.changed = true; }
    return;
  }
  const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / Math.max(r, 1)));
  for (let i = 0; i <= steps; i++) {
    const x = a.x + (b.x - a.x) * i / steps, y = a.y + (b.y - a.y) * i / steps;
    for (const el of doc.elements) {
      if (drag.removed.has(el.id)) continue;
      let hit;
      if (el.type === "text" || el.type === "note" || el.type === "image") {
        // boxes go only when the eraser crosses their middle, so brushing past an edge is safe
        const bb = bounds(el);
        hit = x > bb.x + bb.w * 0.2 && x < bb.x + bb.w * 0.8 && y > bb.y + bb.h * 0.2 && y < bb.y + bb.h * 0.8;
      } else hit = hits(el, x, y, r);
      if (hit) { drag.removed.add(el.id); hidden.add(el.id); }
    }
  }
}

// Returns null when the eraser misses the stroke, else the pieces that are left.
function cutStroke(el, a, b, r) {
  const reach = r + strokeWidth(el, 1) / 2;
  const step = Math.max(reach / 3, 0.5);
  const pts = [];
  const src = el.points;
  for (let i = 0; i < src.length; i++) {
    if (i > 0) {
      const [x0, y0, p0] = src[i - 1], [x1, y1, p1] = src[i];
      const n = Math.floor(Math.hypot(x1 - x0, y1 - y0) / step);
      for (let k = 1; k < n; k++) pts.push([x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n, p0 + (p1 - p0) * k / n]);
    }
    pts.push(src[i]);
  }
  let hitAny = false;
  const keep = pts.map(([x, y]) => {
    const inside = segDist(x, y, a.x, a.y, b.x, b.y) <= reach;
    if (inside) hitAny = true;
    return !inside;
  });
  if (!hitAny) return null;
  const pieces = [];
  let run = [];
  const flush = () => {
    if (run.length >= 2) pieces.push({ ...el, id: uid(), points: run.map(([x, y, p]) => [round(x), round(y), p]) });
    run = [];
  };
  pts.forEach((p, i) => { if (keep[i]) run.push(p); else flush(); });
  flush();
  return pieces;
}

function updateHoverCursor(s) {
  if (tool !== "select" || spaceDown) return;
  const box = selectionBox();
  if (box && selected.size) {
    const hx = box.x * view.z + view.x + box.w * view.z + 4, hy = box.y * view.z + view.y + box.h * view.z + 4;
    if (Math.abs(s.x - hx) <= HANDLE && Math.abs(s.y - hy) <= HANDLE) { setCursor("nwse-resize"); return; }
  }
  const w = toWorld(s.x, s.y);
  setCursor(topHit(w.x, w.y) ? "move" : "default");
}
function setCursor(c) { canvas.style.cursor = c; }
const PEN_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="3" fill="black" stroke="white" stroke-width="1.5"/></svg>')}") 12 12, crosshair`;
function setCursorForTool() {
  const c = { select: "default", hand: "grab", pen: PEN_CURSOR, marker: PEN_CURSOR, eraser: "none", text: "text", note: "copy" }[tool] || "crosshair";
  setCursor(spaceDown ? "grab" : c);
}

// ---------------------------------------------------------------- zoom and pan
function zoomAt(factor, sx, sy) {
  const z = Math.min(8, Math.max(0.1, view.z * factor));
  const w = toWorld(sx, sy);
  view.z = z;
  view.x = sx - w.x * z; view.y = sy - w.y * z;
  viewChanged();
}
function zoomCenter(factor) { zoomAt(factor, canvas.clientWidth / 2, canvas.clientHeight / 2); }
function zoomTo(z) { zoomCenter(z / view.z); }
function fitAll() {
  const b = unionBounds(doc.elements);
  if (!b) { view = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2, z: 1 }; viewChanged(); return; }
  const W = canvas.clientWidth, H = canvas.clientHeight, pad = 80;
  const z = Math.min(2, Math.max(0.1, Math.min((W - 2 * pad) / Math.max(b.w, 1), (H - 2 * pad - 50) / Math.max(b.h, 1))));
  view.z = z;
  view.x = W / 2 - (b.x + b.w / 2) * z; view.y = (H + 50) / 2 - (b.y + b.h / 2) * z;
  viewChanged();
}
function viewChanged() {
  $("zoomLabel").textContent = Math.round(view.z * 100) + "%";
  if (editing) placeEditor();
  redraw();
}

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const s = screenPt(e);
  if (e.ctrlKey || e.metaKey) {
    // pinch on a trackpad arrives as a wheel event with ctrlKey
    zoomAt(Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey ? 0.01 : 0.002)), s.x, s.y);
  } else {
    const k = e.deltaMode === 1 ? 16 : 1;
    view.x -= e.deltaX * k; view.y -= e.deltaY * k;
    if (e.shiftKey && !e.deltaX) { view.y += e.deltaY * k; view.x -= e.deltaY * k; }
    viewChanged();
  }
}, { passive: false });

// Safari / WKWebView pinch gestures
let gestureBase = 1;
document.addEventListener("gesturestart", (e) => { e.preventDefault(); gestureBase = view.z; });
document.addEventListener("gesturechange", (e) => {
  e.preventDefault();
  const s = screenPt(e);
  zoomAt((gestureBase * e.scale) / view.z, s.x, s.y);
});

canvas.addEventListener("pointerdown", onDown);
canvas.addEventListener("pointermove", onMove);
canvas.addEventListener("pointerup", onUp);
canvas.addEventListener("pointercancel", onUp);
canvas.addEventListener("pointerleave", () => { if (tool === "eraser") { hoverEraser = null; redraw(); } });
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
// keep the focus where it is (an open text box) when the board is clicked
canvas.addEventListener("mousedown", (e) => e.preventDefault());
window.addEventListener("resize", redraw);

// ---------------------------------------------------------------- text editing
const editor = $("editor");
function startEditing(el, isNew = false, cell = null) {
  const before = cell ? (el.cells || {})[cell.join(",")] || "" : el.text;
  editing = { id: el.id, isNew, before, cell };
  selected = new Set();
  editor.hidden = false;
  editor.value = before || "";
  editor.className = el.type === "note" || cell ? "note" : "";
  placeEditor();
  editor.focus();
  if (!isNew) editor.select();
  editing.since = Date.now();
  redraw();
}
function placeEditor() {
  const el = byId(editing.id);
  if (!el) return;
  const z = view.z;
  editor.style.fontSize = el.size + "px";
  editor.style.color = el.type === "note" ? "#1f2328" : el.color;
  editor.style.fontWeight = "";
  if (editing.cell) {
    const fs = el.fontSize || 18, pad = fs * 0.45;
    const cr = cellRect(el, editing.cell[0], editing.cell[1]);
    editor.style.fontSize = fs + "px";
    editor.style.color = "#1f2328";
    editor.style.fontWeight = el.header && editing.cell[0] === 0 ? "600" : "";
    editor.style.left = (cr.x + pad) * z + view.x + "px";
    editor.style.top = (cr.y + pad) * z + view.y + "px";
    editor.style.width = cr.w - 2 * pad + "px";
    editor.style.height = cr.h - 2 * pad + "px";
  } else if (el.type === "note") {
    const pad = el.size * 0.6;
    editor.style.left = (el.x + pad) * z + view.x + "px";
    editor.style.top = (el.y + pad) * z + view.y + "px";
    editor.style.width = el.w - 2 * pad + "px";
    editor.style.height = el.h - 2 * pad + "px";
  } else {
    const m = measureText({ ...el, text: editor.value || " " });
    editor.style.left = el.x * z + view.x + "px";
    editor.style.top = el.y * z + view.y + "px";
    editor.style.width = m.w + el.size + "px";
    editor.style.height = m.h + el.size * 0.3 + "px";
  }
  editor.style.transform = `scale(${z})`;
}
editor.addEventListener("input", () => { if (editing) placeEditor(); });
// a click anywhere else (the board, a toolbar button) ends typing
document.addEventListener("pointerdown", (e) => {
  if (editing && e.target !== editor) { finishEditing(); swallowClick = e.target === canvas; }
}, true);
editor.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) { e.preventDefault(); finishEditing(); return; }
  // Tab moves between table cells, like a spreadsheet (Shift+Tab goes back)
  if (e.key === "Tab" && editing && editing.cell) {
    e.preventDefault();
    const el = byId(editing.id), [r, c] = editing.cell;
    let i = r * el.cols + c + (e.shiftKey ? -1 : 1);
    i = (i + el.rows * el.cols) % (el.rows * el.cols);
    finishEditing();
    const now = byId(el.id);
    if (now) startEditing(now, false, [Math.floor(i / now.cols), i % now.cols]);
  }
});
editor.addEventListener("blur", () => {
  if (!editing) return;
  if (Date.now() - editing.since < 150) { editor.focus(); return; } // the click that opened it
  finishEditing();
});

function finishEditing() {
  if (!editing) return;
  const ed = editing;
  editing = null;
  editor.hidden = true;
  const el = byId(ed.id);
  if (!el) return;
  const text = editor.value.replace(/\s+$/, "");
  if (ed.cell) {
    const key = ed.cell.join(",");
    if (text !== (ed.before || "")) {
      const cells = { ...(el.cells || {}) };
      if (text) cells[key] = text; else delete cells[key];
      commit(doc.elements.map((e) => (e.id === ed.id ? { ...e, cells } : e)));
    }
    redraw();
    return;
  }
  if (!text && (el.type === "text" || (ed.isNew && el.type === "note"))) {
    // an empty text box (or a new note left empty) disappears, and creating it is undone too
    history.pop();
    doc.elements = doc.elements.filter((e) => e.id !== ed.id);
    changed();
  } else if (text !== (ed.before || "") || ed.isNew) {
    const next = doc.elements.map((e) => (e.id === ed.id ? { ...e, text } : e));
    if (ed.isNew) { doc.elements = next; changed(); } // the new box was already one undo step
    else commit(next);
  }
  redraw();
}

// ---------------------------------------------------------------- images
function addImage(src, at) {
  const img = new Image();
  img.onload = () => {
    images.set(src, img);
    const maxW = 480 / view.z;
    const s = Math.min(1, maxW / img.naturalWidth);
    const w = img.naturalWidth * s, h = img.naturalHeight * s;
    const c = at || toWorld(canvas.clientWidth / 2, canvas.clientHeight / 2);
    const el = { id: uid(), type: "image", src, x: round(c.x - w / 2), y: round(c.y - h / 2), w: round(w), h: round(h) };
    commit([...doc.elements, el]);
    selected = new Set([el.id]);
    setTool("select");
  };
  img.src = src;
}
function readImageFile(file, at) {
  const r = new FileReader();
  r.onload = () => addImage(r.result, at);
  r.readAsDataURL(file);
}
$("imageBtn").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => { const f = e.target.files[0]; if (f) readImageFile(f); e.target.value = ""; };
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const s = screenPt(e);
  for (const f of e.dataTransfer.files) if (f.type.startsWith("image/")) readImageFile(f, toWorld(s.x, s.y));
});

// ---------------------------------------------------------------- clipboard
document.addEventListener("copy", (e) => {
  if (editing) return;
  if (!copySelection(e.clipboardData)) return;
  e.preventDefault();
});
document.addEventListener("cut", (e) => {
  if (editing) return;
  if (!copySelection(e.clipboardData)) return;
  e.preventDefault();
  deleteSelection();
});
function selectionJSON() {
  const els = doc.elements.filter((el) => selected.has(el.id));
  return els.length ? JSON.stringify({ slate: 1, elements: els }) : "";
}
function copySelection(data) {
  const json = selectionJSON();
  if (!json) return false;
  internalClipboard = json;
  data.setData("text/plain", json);
  return true;
}
// Paste text: a copied Slate selection comes back as shapes, anything else as a text box.
function pasteText(text) {
  if (!text) return;
  try {
    const data = JSON.parse(text);
    if (data && data.slate && Array.isArray(data.elements)) { pasteElements(data.elements); return; }
  } catch (err) { /* plain text */ }
  const c = toWorld(canvas.clientWidth / 2, canvas.clientHeight / 2);
  const st = settings.text;
  const el = { id: uid(), type: "text", x: round(c.x - 100), y: round(c.y), text: text.slice(0, 5000), color: st.color, size: st.size };
  commit([...doc.elements, el]);
  selected = new Set([el.id]); setTool("select");
}
let internalClipboard = null;
document.addEventListener("paste", (e) => {
  if (editing) return;
  e.preventDefault();
  const items = [...(e.clipboardData.items || [])];
  const imgItem = items.find((i) => i.type.startsWith("image/"));
  if (imgItem) { readImageFile(imgItem.getAsFile()); return; }
  pasteText(e.clipboardData.getData("text/plain") || internalClipboard);
});
function pasteElements(els) {
  const b = unionBounds(els);
  const c = toWorld(canvas.clientWidth / 2, canvas.clientHeight / 2);
  const already = b && Math.abs(b.x + b.w / 2 - c.x) < 5 && Math.abs(b.y + b.h / 2 - c.y) < 5;
  const dx = b ? c.x - (b.x + b.w / 2) + (already ? 24 : 0) : 0, dy = b ? c.y - (b.y + b.h / 2) + (already ? 24 : 0) : 0;
  const copies = els.map((el) => ({ ...transformed(el, dx, dy), id: uid() }));
  commit([...doc.elements, ...copies]);
  selected = new Set(copies.map((x) => x.id));
  setTool("select");
}
function duplicateSelection() {
  const els = doc.elements.filter((el) => selected.has(el.id));
  if (!els.length) return;
  const copies = els.map((el) => ({ ...transformed(el, 24 / view.z, 24 / view.z), id: uid() }));
  commit([...doc.elements, ...copies]);
  selected = new Set(copies.map((x) => x.id));
}
function deleteSelection() {
  if (!selected.size) return;
  commit(doc.elements.filter((el) => !selected.has(el.id)));
  selected = new Set();
  updateButtons();
}

// ---------------------------------------------------------------- toolbar
const TOOL_KEYS = { v: "select", h: "hand", p: "pen", i: "marker", e: "eraser", l: "line", a: "arrow", r: "rect", o: "ellipse", t: "text", n: "note", g: "table" };
function setTool(t) {
  if (editing) finishEditing();
  tool = t;
  if (t !== "table") togglePicker(false);
  if (t !== "select") { selected = new Set(); }
  for (const b of document.querySelectorAll(".tool[data-tool]")) b.classList.toggle("on", b.dataset.tool === t);
  buildStyleControls();
  setCursorForTool();
  redraw();
}

// Colors and sizes follow the tool. With the select tool they change the selected things.
function styleTarget() {
  if (tool === "select") {
    const els = doc.elements.filter((el) => selected.has(el.id));
    if (!els.length) return null;
    const first = els[0];
    const g = first.type === "stroke" ? first.tool : groupOf(first.type);
    return { group: g, els };
  }
  if (tool === "hand") return null;
  return { group: groupOf(tool) };
}
function buildStyleControls() {
  const t = styleTarget();
  const colors = $("colors"), sizes = $("sizes");
  colors.innerHTML = ""; sizes.innerHTML = "";
  colors.hidden = !t || t.group === "eraser" || (t.els && t.els.every((e) => e.type === "image"));
  sizes.hidden = !t || (t.els && t.els.every((e) => e.type === "image"));
  $("fillGroup").hidden = !t || t.group !== "shape" || (t.els && !t.els.some((e) => e.type === "rect" || e.type === "ellipse"));
  if (!t) return;
  const g = t.group;
  const st = settings[g];
  const current = t.els ? t.els[0] : st;
  const palette = g === "marker" ? MARKER_COLORS : g === "note" ? NOTE_COLORS : COLORS;
  if (g === "eraser") {
    colors.hidden = false;
    for (const [mode, label, tip] of [["object", "Object", "Remove whole things"], ["stroke", "Ink", "Remove only the ink under the eraser"]]) {
      const b = document.createElement("button");
      b.className = "mode" + (settings.eraser.mode === mode ? " on" : "");
      b.textContent = label;
      b.title = tip + " (press E again to switch)";
      b.onclick = () => { settings.eraser.mode = mode; buildStyleControls(); };
      colors.appendChild(b);
    }
  } else {
    const list = palette.includes(current.color) ? palette : [...palette, current.color];
    for (const c of list) {
      const b = document.createElement("button");
      b.className = "swatch" + (c === current.color ? " on" : "");
      b.style.background = c;
      b.title = c;
      b.onclick = () => applyStyle({ color: c });
      colors.appendChild(b);
    }
    const custom = document.createElement("button");
    custom.className = "swatch custom";
    custom.title = "Other color";
    custom.onclick = () => { const inp = $("colorInput"); inp.value = current.color; inp.click(); };
    colors.appendChild(custom);
  }
  const sz = SIZES[g];
  if (!sz) { sizes.hidden = true; return; }
  const curSize = t.els ? null : st.size;
  sz.forEach((s, i) => {
    const b = document.createElement("button");
    b.className = "size" + (s === curSize ? " on" : "");
    b.title = ["Thin", "Medium", "Thick"][i] + (g === "text" || g === "note" ? " text" : "");
    const d = 5 + i * 4;
    b.innerHTML = `<i style="width:${d}px;height:${d}px"></i>`;
    b.onclick = () => applyStyle({ size: s });
    sizes.appendChild(b);
  });
  $("fillBtn").classList.toggle("on", t.els ? t.els.some((e) => e.fill) : st.fill);
}
$("colorInput").addEventListener("input", (e) => applyStyle({ color: e.target.value }, true));
$("colorInput").addEventListener("change", (e) => applyStyle({ color: e.target.value }));
let liveColorBase = null;
function applyStyle(patch, live = false) {
  const t = styleTarget();
  if (!t) return;
  if (!t.els) {
    Object.assign(settings[t.group], patch);
    buildStyleControls();
    return;
  }
  const ids = new Set(t.els.map((e) => e.id));
  const next = doc.elements.map((el) => {
    if (!ids.has(el.id)) return el;
    const e = { ...el };
    if (patch.color && e.type !== "image") e.color = patch.color;
    if (patch.size != null && e.type !== "image") {
      if (e.type === "text" || e.type === "note") {
        const k = patch.size / SIZES[groupOf(e.type)][1];
        e.size = Math.round((e.type === "note" ? SIZES.note[1] : SIZES.text[1]) * k);
      } else if (e.type === "table") e.size = SIZES.table[SIZES[groupOf(t.group)].indexOf(patch.size)] || patch.size;
      else if (e.type === "stroke") e.size = SIZES[e.tool][SIZES[groupOf(t.group)].indexOf(patch.size)] || patch.size;
      else e.size = SIZES.shape[SIZES[groupOf(t.group)].indexOf(patch.size)] || patch.size;
    }
    if (patch.fill != null && (e.type === "rect" || e.type === "ellipse")) e.fill = patch.fill;
    return e;
  });
  if (live) {
    if (!liveColorBase) liveColorBase = doc.elements;
    doc.elements = next; redraw();
    return;
  }
  if (liveColorBase) { doc.elements = liveColorBase; liveColorBase = null; }
  commit(next);
  buildStyleControls();
}
$("fillBtn").onclick = () => {
  const t = styleTarget();
  if (!t) return;
  const now = t.els ? t.els.some((e) => e.fill) : settings.shape.fill;
  applyStyle({ fill: !now });
};
for (const b of document.querySelectorAll(".tool[data-tool]")) {
  b.onclick = () => { setTool(b.dataset.tool); if (b.dataset.tool === "table") togglePicker(); };
}

// ---------------------------------------------------------------- table size picker
const picker = $("tablePicker"), pickerGrid = $("pickerGrid");
for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
  const b = document.createElement("b");
  b.dataset.r = r + 1; b.dataset.c = c + 1;
  pickerGrid.appendChild(b);
}
function paintPicker(rows, cols) {
  for (const b of pickerGrid.children) b.classList.toggle("on", +b.dataset.r <= rows && +b.dataset.c <= cols);
  $("pickerLabel").textContent = `${rows} × ${cols}`;
}
function togglePicker(show = picker.hidden) {
  if (!show) { picker.hidden = true; return; }
  const btn = document.querySelector('.tool[data-tool="table"]').getBoundingClientRect();
  picker.hidden = false;
  const w = picker.offsetWidth;
  picker.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, btn.left + btn.width / 2 - w / 2)) + "px";
  picker.style.top = btn.bottom + 10 + "px";
  $("pickerHeader").checked = settings.table.header;
  paintPicker(settings.table.rows, settings.table.cols);
}
pickerGrid.addEventListener("pointerover", (e) => { if (e.target.dataset.r) paintPicker(+e.target.dataset.r, +e.target.dataset.c); });
pickerGrid.addEventListener("pointerleave", () => paintPicker(settings.table.rows, settings.table.cols));
pickerGrid.addEventListener("click", (e) => {
  if (!e.target.dataset.r) return;
  settings.table.rows = +e.target.dataset.r; settings.table.cols = +e.target.dataset.c;
  togglePicker(false);
  toast(`${settings.table.rows} × ${settings.table.cols} table: drag on the board`);
});
$("pickerHeader").addEventListener("change", (e) => { settings.table.header = e.target.checked; });
document.addEventListener("pointerdown", (e) => {
  if (!picker.hidden && !picker.contains(e.target) && !e.target.closest('.tool[data-tool="table"]')) togglePicker(false);
}, true);
$("undoBtn").onclick = () => command("undo");
$("redoBtn").onclick = () => command("redo");
$("zoomIn").onclick = () => command("zoomIn");
$("zoomOut").onclick = () => command("zoomOut");
$("zoomLabel").onclick = () => command("zoomReset");
$("fitBtn").onclick = () => command("zoomFit");
$("bgBtn").onclick = () => command("background");
$("helpBtn").onclick = () => command("help");
$("closeHelp").onclick = () => ($("help").hidden = true);
$("help").addEventListener("mousedown", (e) => { if (e.target.id === "help") $("help").hidden = true; });

function updateButtons() {
  $("undoBtn").disabled = !history.length;
  $("redoBtn").disabled = !future.length;
  $("bgBtn").textContent = { dots: "Dots", lines: "Grid", plain: "Plain" }[doc.background];
  if (tool === "select") buildStyleControls();
}

function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 1800);
}

// ---------------------------------------------------------------- commands (keyboard, buttons, Mac menu)
function command(id) {
  switch (id) {
    case "undo": if (editing) document.execCommand("undo"); else undo(); break;
    case "redo": if (editing) document.execCommand("redo"); else redo(); break;
    case "delete": if (!editing) deleteSelection(); break;
    case "duplicate": if (!editing) duplicateSelection(); break;
    case "selectAll":
      if (editing) { editor.select(); break; }
      setTool("select"); selected = new Set(doc.elements.map((e) => e.id)); updateButtons(); redraw(); break;
    case "zoomIn": zoomCenter(1.25); break;
    case "zoomOut": zoomCenter(0.8); break;
    case "zoomReset": zoomTo(1); break;
    case "zoomFit": fitAll(); break;
    case "background": {
      const order = ["dots", "lines", "plain"];
      doc.background = order[(order.indexOf(doc.background) + 1) % 3];
      updateButtons(); changed(); break;
    }
    case "help": $("help").hidden = !$("help").hidden; break;
    case "exportPNG": exportPNG(); break;
    case "save": case "saveAs":
      if (editing) finishEditing();
      clearTimeout(autosaveTimer);
      if (NATIVE) tell({ type: id, data: serialize(), thumb: thumbnail() });
      else { try { localStorage.setItem("slate-board", serialize()); } catch (e) { /* ignore */ } dirty = false; toast("Saved in this browser"); }
      break;
    default:
      if (id.startsWith("tool:")) setTool(id.slice(5));
  }
}

const KEY = MAC ? "metaKey" : "ctrlKey";
// Shortcuts the Mac menu bar already sends (see macos/main.swift).
const MENU_KEYS = new Set(["z", "Z", "a", "d", "=", "+", "-", "0", "1", "/", "s", "S", "e", "E", "n", "o", "w", "'", "c", "x", "v"]);
document.addEventListener("keydown", (e) => {
  if (editing) return;
  if (!$("help").hidden && e.key === "Escape") { $("help").hidden = true; return; }
  if (!picker.hidden && e.key === "Escape") { togglePicker(false); return; }
  if (e.key === " " && !e.repeat) { spaceDown = true; setCursorForTool(); e.preventDefault(); return; }
  if (e[KEY]) {
    if (NATIVE && MENU_KEYS.has(e.key)) return;
    const k = e.key.toLowerCase();
    if (k === "x" && selected.size) {
      // browsers only send "cut" while text is selected, so do it here
      e.preventDefault();
      internalClipboard = selectionJSON();
      if (navigator.clipboard) navigator.clipboard.writeText(internalClipboard).catch(() => {});
      deleteSelection();
      return;
    }
    const map = { z: e.shiftKey ? "redo" : "undo", y: "redo", a: "selectAll", d: "duplicate", "=": "zoomIn", "+": "zoomIn", "-": "zoomOut",
      0: "zoomReset", 1: "zoomFit", "/": "help", s: e.shiftKey ? "saveAs" : "save", e: e.shiftKey ? "exportPNG" : null, "'": "background" };
    if (map[k]) { e.preventDefault(); command(map[k]); }
    return;
  }
  if (e.altKey) return;
  if (e.key === "Backspace" || e.key === "Delete") { e.preventDefault(); command("delete"); return; }
  if (e.key === "Escape") { selected = new Set(); setTool("select"); return; }
  if (e.key === "Enter" && selected.size === 1) {
    const el = byId([...selected][0]);
    if (el && (el.type === "text" || el.type === "note")) { e.preventDefault(); startEditing(el); }
    if (el && el.type === "table") { e.preventDefault(); startEditing(el, false, [0, 0]); }
    return;
  }
  if (e.key.startsWith("Arrow") && selected.size) {
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) / view.z;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    commit(doc.elements.map((el) => (selected.has(el.id) ? transformed(el, dx, dy) : el)));
    return;
  }
  if (e.key === "f" || e.key === "F") { $("fillBtn").click(); return; }
  const t = TOOL_KEYS[e.key.toLowerCase()];
  if (t === "eraser" && tool === "eraser") {
    settings.eraser.mode = settings.eraser.mode === "object" ? "stroke" : "object";
    buildStyleControls();
    toast(settings.eraser.mode === "object" ? "Eraser: whole things" : "Eraser: ink only");
    return;
  }
  if (t) setTool(t);
  if (t === "table") togglePicker(true);
});
document.addEventListener("keyup", (e) => { if (e.key === " ") { spaceDown = false; setCursorForTool(); } });
window.addEventListener("blur", () => { spaceDown = false; });

// ---------------------------------------------------------------- files
function serialize() {
  return JSON.stringify({ app: "Slate", version: 1, background: doc.background, view, elements: doc.elements });
}
function load(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.elements)) throw new Error("not a Slate board");
  doc = { elements: data.elements, background: data.background || "dots" };
  history = []; future = []; selected = new Set();
  if (data.view && typeof data.view.z === "number") view = data.view; else fitAll();
  dirty = false;
  updateButtons(); viewChanged();
}

// A small picture of the whole board for the home screen (base64 PNG, no prefix).
function thumbnail() {
  const b = unionBounds(doc.elements);
  if (!b) return null;
  const W = 480, H = 300, pad = 24;
  const k = Math.min((W - 2 * pad) / Math.max(b.w, 1), (H - 2 * pad) / Math.max(b.h, 1), 1.5);
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");
  x.fillStyle = "#fff"; x.fillRect(0, 0, W, H);
  x.setTransform(k, 0, 0, k, W / 2 - (b.x + b.w / 2) * k, H / 2 - (b.y + b.h / 2) * k);
  for (const el of doc.elements) drawElement(x, el);
  return c.toDataURL("image/png").split(",")[1];
}

function exportPNG() {
  const els = doc.elements;
  const b = unionBounds(els);
  if (!b) { toast("The board is empty"); return; }
  const pad = 40, scale = 2;
  const W = Math.ceil((b.w + 2 * pad) * scale), H = Math.ceil((b.h + 2 * pad) * scale);
  if (W * H > 16000 * 16000) { toast("The board is too big to export as one picture"); return; }
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const x = c.getContext("2d");
  x.fillStyle = "#fff"; x.fillRect(0, 0, W, H);
  x.setTransform(scale, 0, 0, scale, (pad - b.x) * scale, (pad - b.y) * scale);
  for (const el of els) drawElement(x, el);
  const url = c.toDataURL("image/png");
  if (NATIVE) tell({ type: "exportPNG", data: url.split(",")[1] });
  else { const a = document.createElement("a"); a.href = url; a.download = "board.png"; a.click(); }
}

function tell(msg) { if (NATIVE) window.webkit.messageHandlers.slate.postMessage(msg); }

// The Mac app calls these.
window.slate = {
  command,
  // Open a file: text is base64 of the UTF-8 file contents.
  open(b64, name) {
    try {
      load(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
      hasFile = true;
      tell({ type: "dirty", dirty: false });
      toast(name);
      return true;
    } catch (e) {
      toast("This file can't be opened: " + e.message);
      return false;
    }
  },
  saved() { dirty = false; hasFile = true; tell({ type: "dirty", dirty: false }); },
  // Clipboard, used by the Mac app's Edit menu (it reads and writes the macOS clipboard itself).
  isEditing: () => !!editing,
  copyData: () => selectionJSON(),
  cutData: () => { const j = selectionJSON(); if (j) deleteSelection(); return j; },
  pasteText: (text) => pasteText(text),
  pasteImage: (b64, type) => addImage(`data:${type || "image/png"};base64,${b64}`),
  serialize: () => { if (editing) finishEditing(); return serialize(); },
  thumbnail: () => thumbnail(),
  toast: (msg) => toast(msg),
  isDirty: () => dirty,
  state: () => ({ tool, view, count: doc.elements.length, selected: [...selected], dirty, history: history.length }),
};

// ---------------------------------------------------------------- help
function buildHelp() {
  const k = (s) => s.split(" ").map((x) => `<kbd>${MAC ? x.replace("Cmd", "⌘").replace("Shift", "⇧").replace("Opt", "⌥") : x.replace("Cmd", "Ctrl")}</kbd>`).join(" ");
  const rows = [
    ["Select, move, resize (drag the corner)", "V"], ["Move the board", "H, or hold Space"], ["Pen", "P"], ["Highlighter", "I"], ["Eraser (press again to switch object / ink)", "E"],
    ["Line / arrow", "L / A"], ["Table (pick rows and columns, then drag)", "G"], ["Rectangle / ellipse", "R / O"], ["Fill shapes", "F"], ["Text", "T"], ["Sticky note", "N"],
    ["Undo / redo", "Cmd+Z / Shift+Cmd+Z"], ["Duplicate", "Cmd+D"], ["Delete", "Delete"], ["Select everything", "Cmd+A"],
    ["Zoom in / out", "Cmd+= / Cmd+-"], ["100% / show everything", "Cmd+0 / Cmd+1"], ["Dots, grid or plain background", "Cmd+'"],
    ["New board / open / save", "Cmd+N / Cmd+O / Cmd+S"], ["Export as a picture", "Shift+Cmd+E"],
  ];
  $("helpBody").innerHTML = `
    <h4>Drawing</h4>
    <p>Pick the pen and draw. With an Apple Pencil (Sidecar) or a drawing tablet the line follows your pressure. The highlighter draws see-through ink. The eraser has two modes, picked in the toolbar or by pressing <kbd>E</kbd> again: <b>Object</b> removes whole things it touches, <b>Ink</b> rubs out only the part of a pen or highlighter stroke under it.</p>
    <p>Hold <kbd>Shift</kbd> while drawing a line, arrow or shape to keep it straight, square or round.</p>
    <h4>Moving around</h4>
    <p>The board has no edges. Scroll with two fingers to move, pinch to zoom, or drag with the hand tool. <b>Fit</b> brings everything back into view.</p>
    <h4>Selecting</h4>
    <p>With the select tool, click something or drag a box around several things. Drag to move them, drag the small square at the corner to make them bigger or smaller, hold <kbd>${MAC ? "⌥" : "Alt"}</kbd> while dragging to make a copy. Picking a color or size changes what is selected. Double-click a text or a note to edit it.</p>
    <h4>Pictures</h4>
    <p>Paste a picture, drop one onto the board, or use the picture button.</p>
    <h4>Shortcuts</h4>
    <table>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${b.split(" / ").map((x) => x.split(", or ").map((y) => (y.includes("hold") ? y : k(y.replace(/\+/g, " ")))).join(", or ")).join(" / ")}</td></tr>`).join("")}</table>`;
}

// ---------------------------------------------------------------- start
function start() {
  buildHelp();
  view = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2, z: 1 };
  if (!NATIVE) {
    try { const saved = localStorage.getItem("slate-board"); if (saved) load(saved); } catch (e) { /* first visit */ }
  }
  setTool("pen");
  updateButtons();
  viewChanged();
  requestAnimationFrame(frame);
  tell({ type: "ready" });
}
start();
