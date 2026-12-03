/* Slate home screen: every board you have, newest first, plus the Google account.
   The Mac app fills it in with home.render(state) and hears back through webkit.messageHandlers.home. */
"use strict";

const $ = (id) => document.getElementById(id);
const NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.home);
const tell = (msg) => { if (NATIVE) window.webkit.messageHandlers.home.postMessage(msg); };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

let state = { boards: [], account: { configured: false }, loadingDrive: false, error: null };

const ICONS = {
  mac: '<svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8 20h8M12 16.5V20"/></svg>',
  icloud: '<svg viewBox="0 0 24 24"><path d="M7 18.5h10.5a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7.4 9.2 4.7 4.7 0 0 0 7 18.5z"/></svg>',
  drive: '<svg viewBox="0 0 24 24"><path d="M8.5 4h7l6 10.5-3.5 6h-12L2.5 14.5z M8.5 4l6 10.5M15.5 4l-6 10.5M2.5 14.5h12"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5.5M14 11v5.5"/></svg>',
  google: '<svg viewBox="0 0 24 24" style="stroke:none"><path fill="#4285F4" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22z"/><path fill="#FBBC05" d="M6.4 14c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V7.4H3.1a10 10 0 0 0 0 9.2z"/><path fill="#EA4335" d="M12 5.9c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.4L6.4 10c.8-2.4 3-4.1 5.6-4.1z"/></svg>',
};

function ago(ms) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "Edited just now";
  if (s < 3600) return `Edited ${Math.round(s / 60)} min ago`;
  if (s < 86400) return `Edited ${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `Edited ${Math.round(s / 86400)} d ago`;
  return "Edited " + new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function render() {
  const q = $("search").value.trim().toLowerCase();
  const boards = state.boards.filter((b) => !q || b.title.toLowerCase().includes(q));
  const grid = $("grid");
  grid.innerHTML = "";

  const nb = document.createElement("button");
  nb.className = "card new";
  const where = { drive: "Saved to Google Drive", icloud: "Saved to iCloud Drive", mac: "Saved on this Mac" }[state.newBoardsIn] || "Saved on this Mac";
  nb.innerHTML = `<div class="thumb"><div class="plus">+</div></div><div class="meta"><div class="title">New board</div><div class="sub">${where}</div></div>`;
  nb.onclick = () => tell({ type: "new" });
  grid.appendChild(nb);

  for (const b of boards) {
    const c = document.createElement("div");
    c.className = "card";
    c.tabIndex = 0;
    c.dataset.key = b.key;
    const thumb = b.thumb ? `style="background-image:url('${b.thumb}')"` : "";
    c.innerHTML = `<div class="thumb ${b.thumb ? "has" : ""}" ${thumb}></div>
      <div class="meta"><div class="title">${esc(b.title)}</div>
      <div class="sub">${{ drive: ICONS.drive + "Google Drive", icloud: ICONS.icloud + "iCloud Drive" }[b.where] || ICONS.mac + "This Mac"} · ${ago(b.modified)}</div></div>
      <button class="del" title="Move to the Trash">${ICONS.trash}</button>`;
    c.onclick = (e) => {
      if (e.target.closest(".del")) { tell({ type: "delete", key: b.key }); return; }
      c.classList.add("busy");
      tell({ type: "open", key: b.key });
    };
    c.onkeydown = (e) => { if (e.key === "Enter") c.click(); };
    grid.appendChild(c);
  }
  const n = state.boards.length;
  $("count").textContent = (n ? `${n} board${n > 1 ? "s" : ""}` : "") + (state.loadingDrive ? " · loading Google Drive…" : "");
  if (!n && !state.loadingDrive) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "Boards you make show up here.";
    grid.appendChild(p);
  }
  renderAccount();
  renderPlace();
  $("notice").hidden = !state.error;
  $("notice").textContent = state.error || "";
}

// Where new boards are saved: this Mac, iCloud Drive (no sign-in needed) or Google Drive.
function renderPlace() {
  const sel = $("place");
  const opts = [["mac", "This Mac"]];
  if (state.iCloud) opts.push(["icloud", "iCloud Drive"]);
  if (state.account.email) opts.push(["drive", "Google Drive"]);
  sel.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
  sel.value = state.newBoardsIn || "mac";
  $("placeWrap").hidden = opts.length < 2;
}
$("place").addEventListener("change", (e) => tell({ type: "newBoardsIn", value: e.target.value }));

function renderAccount() {
  const a = state.account, btn = $("account");
  btn.disabled = !a.configured || a.busy;
  if (a.email) {
    btn.innerHTML = `<span class="avatar">${esc(a.email[0].toUpperCase())}</span>${esc(a.email)}`;
    btn.title = "Google account";
  } else {
    btn.innerHTML = `${ICONS.google}${a.busy ? "Waiting for the browser…" : "Sign in with Google"}`;
    btn.title = a.configured ? "Keep your boards in Google Drive" : "This copy of Slate was built without a Google client ID (see the README).";
  }
}
$("account").onclick = () => {
  const a = state.account;
  if (!a.email) { tell({ type: "signin" }); return; }
  const m = $("menu");
  m.innerHTML = `<div class="who">Signed in as<b>${esc(a.email)}</b></div>
    <button id="signout">Sign out</button>`;
  m.hidden = !m.hidden;
  $("signout").onclick = () => { m.hidden = true; tell({ type: "signout" }); };
};
document.addEventListener("mousedown", (e) => {
  if (!$("menu").hidden && !e.target.closest("#menu") && !e.target.closest("#account")) $("menu").hidden = true;
});
$("search").addEventListener("input", render);
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "f") { e.preventDefault(); $("search").focus(); }
});

window.home = {
  render(s) { state = Object.assign(state, s); render(); },
  done(key) { const c = document.querySelector(`.card[data-key="${CSS.escape(key)}"]`); if (c) c.classList.remove("busy"); },
};
render();
tell({ type: "ready" });
setInterval(render, 60000); // keep "Edited 3 min ago" fresh
