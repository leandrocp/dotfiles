import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings } from "herdr";

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

const isWide = (cp) =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0x303e) ||
  (cp >= 0x3041 && cp <= 0x33ff) ||
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x4e00 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe10 && cp <= 0xfe6f) ||
  (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) ||
  (cp >= 0x1f300 && cp <= 0x1faff) ||
  (cp >= 0x20000 && cp <= 0x3fffd);

function visualCols(text) {
  let cols = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    cols += isWide(cp) ? 2 : 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return cols;
}

const cmpPos = (a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col);

function charClass(cp) {
  if (cp === 0x20 || cp === 0x09) return 0;
  if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f || cp === 0x24) return 1;
  if (cp >= 0x4e00 && cp <= 0x9fff) return 2;
  if (cp > 0x7f && !isWide(cp)) return 1;
  return 3;
}

function wordBounds(text, col) {
  if (!text.length) return { start: 0, end: 0 };
  const pts = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i), step = cp > 0xffff ? 2 : 1;
    pts.push({ i, end: i + step, cls: charClass(cp) });
    i += step;
  }
  let idx = pts.length - 1;
  for (let k = 0; k < pts.length; k++) {
    if (col < pts[k].end) { idx = k; break; }
  }
  const cls = pts[idx].cls;
  let lo = idx, hi = idx;
  while (lo > 0 && pts[lo - 1].cls === cls) lo--;
  while (hi + 1 < pts.length && pts[hi + 1].cls === cls) hi++;
  return { start: pts[lo].i, end: pts[hi].end };
}

function normSel(sel, rowCount) {
  if (!sel || !rowCount) return null;
  const clamp = (p) => ({ row: Math.max(0, Math.min(rowCount - 1, p.row)), col: Math.max(0, p.col) });
  const a = clamp(sel.anchor), b = clamp(sel.focus);
  const c = cmpPos(a, b);
  if (c === 0) return null;
  return c < 0 ? { start: a, end: b } : { start: b, end: a };
}

function rowSelRange(norm, rowIdx, textLen) {
  if (!norm || rowIdx < norm.start.row || rowIdx > norm.end.row) return null;
  const s0 = rowIdx === norm.start.row ? Math.min(norm.start.col, textLen) : 0;
  const s1 = rowIdx === norm.end.row ? Math.min(norm.end.col, textLen) : textLen;
  return s0 < s1 ? [s0, s1] : null;
}

// Numbers every diff line once, old and new, the way a side-by-side gutter
// shows them: a deletion has only the old number, an addition only the new.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line, raw: line }; }
    const kind = line[0];
    if (kind === "-") { const raw = untab(line.slice(1)); return { kind, oldNumber: old++, text: raw || " ", raw }; }
    if (kind === "+") { const raw = untab(line.slice(1)); return { kind, newNumber: next++, text: raw || " ", raw }; }
    if (kind === " ") { const raw = untab(line.slice(1)); return { kind, oldNumber: old++, newNumber: next++, text: raw || " ", raw }; }
    return { kind: "", text: line, raw: line };
  });
}
// A file's horizontal extent: two number columns, the +/− mark and the code.
const diffWidth = (rows) => Math.max(360, ...rows.map((row) => (visualCols(row.text) + 1) * 7 + 130));

// A change's one-letter mark, colored the way the file list shows it.
const statusColor = (f, t) => f.status === "A" ? t.ansi2 : f.status === "D" || f.status === "U" ? t.ansi1 : t.blocked;
const splitPath = (path) => {
  const parts = path.split("/"), name = parts.pop();
  return [parts.length ? parts.join("/") + "/" : "", name];
};

// Every part of a card sets its own size, so the list can place the cards at
// known offsets instead of leaving the scrolling to a native scroll area —
// which is what lets the header at the top stay pinned while a diff scrolls
// under it.
const HEAD_H = 30, ROW_H = 20, STRIP_H = 16, NOTE_H = 34, CARD_GAP = 10, LIST_PAD = 6;
// Code text starts past pl(6) + old(34) + gap(6) + new(34) + gap(6) + mark(8) + gap(6).
const GUTTER_X = 100, HUNK_X = 12;

// Diff tints follow the usual editor palette: saturated blocks on a dark
// theme, the pale counterparts on a light one. The theme's ansi red and green
// are too muted to read as added/removed once composited over the background.
// `herdr.theme()` is a flat color map, so the background's luminance decides.
const onDark = (t) => {
  const n = parseInt(t.background.slice(1, 7), 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) < 128;
};
const diffTone = (t) => onDark(t)
  ? { add: "#173a25", del: "#451b1f", plus: "#7bd88f", minus: "#ff8a8a" }
  : { add: "#e6ffec", del: "#ffebe9", plus: "#1a7f37", minus: "#cf222e" };

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.diffs = new Map(); this.expanded = new Set();
    this.loading = false; this.loadId = 0; this.message = ""; this.handle = cx.focus_handle(); this.diffHandle = cx.focus_handle();
    this.query = "";
    this.scrollY = 0; this.viewH = 0; this.dragging = false; this.dragFrom = 0; this.dragScroll = 0;
    this.pinnedPath = null; this.pinnedTop = 0;
    this.sel = null; this.selecting = false; this.charW = 6.6; this.wideW = 11;
    try {
      cx.bind_keys([
        { keystroke: "cmd-c", action: "changes_copy", context: "VerticalChangesDiff" },
        { keystroke: "ctrl-c", action: "changes_copy", context: "VerticalChangesDiff" },
        { keystroke: "cmd-a", action: "changes_select_all", context: "VerticalChangesDiff" },
        { keystroke: "ctrl-a", action: "changes_select_all", context: "VerticalChangesDiff" },
      ]);
    } catch {}
    this.search = InputState.new({ placeholder: "Filter files" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      this.scrollY = 0;
      cx.notify();
    });
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  refresh(cx) {
    if (this.loading || this.busy) return;
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.context = context; this.root = null; this.files = []; this.diffs = new Map(); this.expanded.clear();
      this.signature = null; this.message = ""; this.input.set_value(""); this.error = null; this.note = null;
      this.watched = null; this.limited = false; this.query = ""; this.search.set_value("");
      this.scrollY = 0; this.dragging = false; this.sel = null; this.selecting = false;
    }
    if (!cwd) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (key() !== context) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.diffs = new Map(); this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        const stats = {};
        const results = head.code === 0 ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        const entries = status.stdout.split("\0").filter(Boolean);
        for (const entry of entries.slice(0, 1000)) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (key() !== context) return;
        this.root = root; this.on = on; this.hasHead = head.code === 0; this.files = files; this.limited = entries.length > 1000; this.error = null;
        // A commit empties the list; the next change should open at its top.
        if (!files.length) this.scrollY = 0;
        this.watch(root, cx);
        // Reload the diffs only when the file list itself changed; the timer
        // and the folder watch must not re-run git diff for every file.
        const signature = files.map((f) => `${f.path}\0${f.status}\0${f.add}\0${f.del}`).join("\n");
        const reload = signature !== this.signature;
        this.signature = signature;
        if (reload) {
          const generation = ++this.loadId;
          cx.spawn(async (cx) => this.loadDiffs(files, context, generation, cx));
        }
      } catch (e) { if (key() === context) this.error = String(e); }
      finally { this.loading = false; cx.notify(); }
    });
  }

  // Every file's diff is loaded up front, so one scroll shows them all. The
  // rows already on screen stay while the new ones arrive: clearing them would
  // collapse the cards and throw the scroll position away on every file save.
  async loadDiffs(files, context, generation, cx) {
    for (const file of files) {
      if (this.loadId !== generation || key() !== context) return;
      try {
        const rows = diffRows(await this.fetchLines(file));
        if (this.loadId !== generation || key() !== context) return;
        this.diffs.set(file.path, { rows, width: diffWidth(rows) });
      } catch {
        this.diffs.set(file.path, { rows: [], width: 360, error: "Cannot preview this diff (too large or unreadable)" });
      }
      cx.notify();
    }
    const paths = new Set(files.map((file) => file.path));
    for (const path of this.diffs.keys()) {
      if (!paths.has(path)) {
        this.diffs.delete(path);
        if (this.sel?.path === path) { this.sel = null; this.selecting = false; }
      }
    }
  }

  async fetchLines(file) {
    const root = this.root, on = this.on;
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    return lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (key() === context) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (key() === context) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  colFromX(text, relX) {
    if (relX <= 0) return 0;
    let acc = 0;
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i), step = cp > 0xffff ? 2 : 1;
      const w = isWide(cp) ? this.wideW : this.charW;
      if (relX < acc + w * 0.5) return i;
      acc += w;
      i += step;
    }
    return text.length;
  }

  posFromLocal(rows, lx, ly) {
    const row = Math.max(0, Math.min(rows.length - 1, Math.floor(ly / ROW_H)));
    const item = rows[row];
    const textX = item.kind === "@" ? HUNK_X : GUTTER_X;
    return { row, col: this.colFromX(item.text, lx - textX) };
  }

  startSelect(path, rows, top, pinnedBottom, e, cx) {
    if (this.dragging || !e.local_position || !rows.length) return;
    const zoom = settings().zoom ?? 1;
    const lx = e.local_position.x / zoom, ly = e.local_position.y / zoom;
    if (pinnedBottom > 0 && top + HEAD_H + ly < pinnedBottom) return;
    const pos = this.posFromLocal(rows, lx, ly);
    this.diffHandle.focus();
    this.selecting = true;
    if (e.click_count >= 3) {
      this.sel = {
        path,
        mode: "line",
        originRow: pos.row,
        anchor: { row: pos.row, col: 0 },
        focus: { row: pos.row, col: rows[pos.row].text.length },
      };
    } else if (e.click_count === 2) {
      const w = wordBounds(rows[pos.row].text, pos.col);
      this.sel = {
        path,
        mode: "word",
        origin: { row: pos.row, start: w.start, end: w.end },
        anchor: { row: pos.row, col: w.start },
        focus: { row: pos.row, col: w.end },
      };
    } else if (e.modifiers?.shift && this.sel?.path === path) {
      this.sel = { path, mode: "char", anchor: this.sel.anchor, focus: pos };
    } else {
      this.sel = { path, mode: "char", anchor: pos, focus: pos };
    }
    cx.stop_propagation();
    cx.notify();
  }

  moveSelect(path, rows, top, pinnedBottom, maxScroll, e, cx) {
    if (!this.selecting || this.sel?.path !== path || !e.local_position || !rows.length) return;
    if (e.pressed_button !== "left") { this.selecting = false; cx.notify(); return; }
    const zoom = settings().zoom ?? 1;
    const lx = e.local_position.x / zoom, ly = e.local_position.y / zoom;
    const listY = top + HEAD_H + ly;
    let scrolled = false;
    if (this.viewH > 0) {
      if (listY < pinnedBottom && this.scrollY > 0) {
        const next = Math.max(0, this.scrollY - Math.min(24, (pinnedBottom - listY) * 0.35 + 4));
        if (next !== this.scrollY) { this.scrollY = next; scrolled = true; }
      } else if (listY > this.viewH && this.scrollY < maxScroll) {
        const next = Math.min(maxScroll, this.scrollY + Math.min(24, (listY - this.viewH) * 0.35 + 4));
        if (next !== this.scrollY) { this.scrollY = next; scrolled = true; }
      }
    }
    const pos = this.posFromLocal(rows, lx, ly);
    const prev = this.sel;
    let anchor = prev.anchor, focus = pos;
    if (prev.mode === "word" && prev.origin) {
      const w = wordBounds(rows[pos.row].text, pos.col);
      if (cmpPos(pos, { row: prev.origin.row, col: prev.origin.start }) < 0) {
        anchor = { row: prev.origin.row, col: prev.origin.end };
        focus = { row: pos.row, col: w.start };
      } else {
        anchor = { row: prev.origin.row, col: prev.origin.start };
        focus = { row: pos.row, col: w.end };
      }
    } else if (prev.mode === "line" && prev.originRow !== undefined) {
      if (pos.row < prev.originRow) {
        anchor = { row: prev.originRow, col: rows[prev.originRow].text.length };
        focus = { row: pos.row, col: 0 };
      } else {
        anchor = { row: prev.originRow, col: 0 };
        focus = { row: pos.row, col: rows[pos.row].text.length };
      }
    }
    if (scrolled || anchor.row !== prev.anchor.row || anchor.col !== prev.anchor.col || focus.row !== prev.focus.row || focus.col !== prev.focus.col) {
      this.sel = { ...prev, anchor, focus };
      cx.notify();
    }
  }

  selectedText() {
    if (!this.sel) return "";
    const state = this.diffs.get(this.sel.path);
    if (!state || !state.rows.length) return "";
    const norm = normSel(this.sel, state.rows.length);
    if (!norm) return "";
    const { start, end } = norm;
    if (start.row === end.row) return state.rows[start.row].raw.slice(start.col, end.col);
    const out = [];
    for (let i = start.row; i <= end.row; i++) {
      const raw = state.rows[i].raw;
      if (i === start.row) out.push(raw.slice(start.col));
      else if (i === end.row) out.push(raw.slice(0, end.col));
      else out.push(raw);
    }
    return out.join("\n");
  }

  copySelection(cx) {
    const text = this.selectedText();
    if (!text) return;
    cx.write_to_clipboard(text);
    cx.stop_propagation();
  }

  selectAll(cx) {
    const path = this.sel?.path;
    const state = path && this.expanded.has(path) ? this.diffs.get(path) : null;
    if (!state || !state.rows.length) return;
    const last = state.rows.length - 1;
    this.sel = {
      path,
      mode: "char",
      anchor: { row: 0, col: 0 },
      focus: { row: last, col: state.rows[last].text.length },
    };
    cx.stop_propagation();
    cx.notify();
  }

  codeText(text, range, selBg) {
    if (!range) return h_flex().flex_1().min_w(0).h_full().overflow_hidden().whitespace_nowrap().cursor_text().child(text);
    const [s0, s1] = range;
    return h_flex().flex_1().min_w(0).h_full().overflow_hidden().whitespace_nowrap().cursor_text()
      .when(s0 > 0, (e) => e.child(h_flex().flex_none().h_full().whitespace_nowrap().child(text.slice(0, s0))))
      .child(h_flex().flex_none().h_full().whitespace_nowrap().bg(selBg).child(text.slice(s0, s1)))
      .when(s1 < text.length, (e) => e.child(h_flex().flex_none().h_full().whitespace_nowrap().child(text.slice(s1))));
  }

  diffRow({ kind, oldNumber, newNumber, text }, rowIdx, sel, t, d) {
    const range = sel ? rowSelRange(sel, rowIdx, text.length) : null;
    const selBg = t.selection ?? (t.accent + "44");
    if (kind === "@") {
      return h_flex().w_full().px(HUNK_X).h(ROW_H).flex_none().overflow_hidden().bg(t.raised).text_color(t.dim)
        .child(this.codeText(text, range, selBg));
    }
    const tone = kind === "+" ? d.plus : kind === "-" ? d.minus : t.dim;
    return h_flex().w_full().h(ROW_H).flex_none().pl(6).gap(6).when(kind === "+", (e) => e.bg(d.add)).when(kind === "-", (e) => e.bg(d.del))
      .child(div().w(34).flex_none().text_right().text_color(kind === "+" ? t.dim : tone).child(oldNumber === undefined ? "" : String(oldNumber)))
      .child(div().w(34).flex_none().text_right().text_color(kind === "-" ? t.dim : tone).child(newNumber === undefined ? "" : String(newNumber)))
      .child(div().w(8).flex_none().text_color(tone).child(kind === "+" ? "+" : kind === "-" ? "-" : ""))
      .child(this.codeText(text, range, selBg));
  }

  // The height the card's own layout will take, from the sizes above.
  cardHeight(file) {
    if (!this.expanded.has(file.path)) return HEAD_H;
    const state = this.diffs.get(file.path);
    if (!state || state.error || !state.rows.length) return HEAD_H + NOTE_H;
    return HEAD_H + state.rows.length * ROW_H + STRIP_H;
  }

  toggle(path, cx) {
    if (!this.expanded.has(path)) { this.expanded.add(path); cx.notify(); return; }
    // Fold the card where it is pinned instead of letting its height drop out
    // from under the viewport and throwing the scroll away.
    if (this.pinnedPath === path) this.scrollY = this.pinnedTop;
    if (this.sel?.path === path) { this.sel = null; this.selecting = false; }
    this.expanded.delete(path);
    cx.notify();
  }

  // A file's header row, drawn both in its card and pinned over the list so a
  // long diff never hides which file it belongs to.
  fileHead(file, t, d, cx, pinned) {
    const open = this.expanded.has(file.path);
    const [dir, name] = splitPath(file.path);
    return h_flex().id(`${pinned ? "pinned-head" : "file-head"}-${file.path}`).h(HEAD_H).flex_none().px(8).gap(6).items_center().bg(t.raised).cursor_pointer()
      // Pinned over the list it is a bar with the card's bottom corners: the
      // outline and top corners belong to the card, not to a floating header.
      .when(pinned, (el) => el.rounded_b(8))
      .when(!pinned, (el) => el.rounded_t(8))
      .when(!pinned && !open, (el) => el.rounded_b(8))
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggle(file.path, cx))
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().flex_none().text_size(11).text_color(statusColor(file, t)).child(file.status))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(dir)).child(div().min_w(0).truncate().text_color(t.foreground).child(name)))
      .when(file.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.plus).child(`+${file.add}`)))
      .when(file.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(d.minus).child(`−${file.del}`)));
  }

  // One file's card: a header that folds it, then its diff. The card is placed
  // at its edge from the model rather than stacked, so GPUI's per-element pixel
  // rounding cannot drift the headers apart over a long list.
  fileSection(file, t, d, cx, top, height, pinnedBottom, maxScroll) {
    return v_flex().absolute().left(LIST_PAD).right(12).top(top).h(height).rounded(8).overflow_hidden()
      .child(this.fileHead(file, t, d, cx, false))
      .when(this.expanded.has(file.path), (el) => el.child(this.fileDiff(file, t, d, top, pinnedBottom, maxScroll)))
      .child(div().absolute().inset_0().rounded(8).border_1().border_color(t.border));
  }

  fileDiff(file, t, d, top, pinnedBottom, maxScroll) {
    const state = this.diffs.get(file.path);
    // Every piece draws the card's border on its own edges, so the 1px line
    // follows each rounded corner instead of being clipped square.
    const note = (text, color) => div().h(NOTE_H).px(12).flex().items_center().truncate().text_size(11).text_color(color).rounded_b(8).child(text);
    if (!state) return note("Loading diff…", t.dim);
    if (state.error) return note(state.error, t.ansi1);
    if (!state.rows.length) return note("No text diff", t.dim);
    // The card's overflow is clipped square, so the last row's tint is carried
    // into a rounded bottom strip; without it the color shows past the corner.
    const last = state.rows[state.rows.length - 1];
    const tone = last.kind === "+" ? d.add : last.kind === "-" ? d.del : last.kind === "@" ? t.raised : t.background;
    // A long diff draws only the rows the viewport can see; each row is placed
    // at its own offset, so the ones left out cost nothing to skip.
    const rowsH = state.rows.length * ROW_H, first = top + HEAD_H;
    const from = Math.max(0, Math.floor(-first / ROW_H) - 1);
    const to = Math.min(state.rows.length, Math.ceil((this.viewH - first) / ROW_H) + 1);
    const sel = this.sel?.path === file.path ? normSel(this.sel, state.rows.length) : null;
    const rows = [];
    for (let i = from; i < to; i++) {
      rows.push(div().absolute().left(0).right(0).top(i * ROW_H).child(this.diffRow(state.rows[i], i, sel, t, d)));
    }
    return v_flex().w_full()
      .child(div().relative().w_full().h(rowsH).overflow_x_scrollbar()
        .child(div().id(`diff-body-${file.path}`).relative().w_full().min_w(state.width).h(rowsH).font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
          .on_mouse_down("left", (e, cx) => this.startSelect(file.path, state.rows, top, pinnedBottom, e, cx))
          .when(this.selecting && this.sel?.path === file.path, (el) =>
            el.on_window_mouse_move((e, cx) => this.moveSelect(file.path, state.rows, top, pinnedBottom, maxScroll, e, cx)))
          .children(rows)))
      // Tall enough that the 8px bottom radius is not clamped to half the box.
      .child(div().w_full().h(STRIP_H).flex_none().rounded_b(8).bg(tone));
  }

  // Cards sit in one column at computed offsets. Only an open card pins its
  // header at the top edge: a folded one is a single row and scrolls away like
  // any other, while the next card pushes the pinned header off. Clamping the
  // scroll position is part of it: content can shrink under the viewport.
  listLayout(shown) {
    const tops = [], heights = shown.map((file) => this.cardHeight(file));
    let y = LIST_PAD;
    for (const height of heights) { tops.push(y); y += height + CARD_GAP; }
    const contentH = shown.length ? y - CARD_GAP + LIST_PAD : 0;
    const max = Math.max(0, contentH - this.viewH);
    this.scrollY = Math.max(0, Math.min(this.scrollY, max));
    let last = -1;
    for (let i = 0; i < shown.length && tops[i] - this.scrollY < 0; i++) last = i;
    const pinned = last >= 0 && this.expanded.has(shown[last].path) ? last : -1;
    const push = pinned >= 0 && pinned + 1 < shown.length
      // Start moving up a card gap early, so the pinned bar slides away instead
      // of sitting flush against the next card's header.
      ? Math.min(0, tops[pinned + 1] - this.scrollY - CARD_GAP - HEAD_H)
      : 0;
    this.pinnedPath = pinned >= 0 ? shown[pinned].path : null;
    this.pinnedTop = pinned >= 0 ? tops[pinned] : 0;
    return { tops, heights, max, contentH, pinned, push };
  }

  thumbMetrics(layout) {
    const track = Math.max(1, this.viewH - 2 * LIST_PAD);
    const height = Math.max(24, track * (layout.contentH ? this.viewH / layout.contentH : 0));
    return { height, travel: Math.max(0, track - height) };
  }

  scrollThumb(t, layout) {
    const { height, travel } = this.thumbMetrics(layout);
    return div().id("changes-thumb").absolute().right(2).top(LIST_PAD + (this.scrollY / layout.max) * travel).w(8).h(height).rounded(4).bg(t.dim + "66").cursor_grab()
      .when(this.dragging, (el) => el.cursor_grabbing())
      .hover((s) => s.bg(t.dim + "aa"))
      .on_mouse_down("left", (e, cx) => {
        this.dragging = true; this.dragFrom = e.position.y; this.dragScroll = this.scrollY;
        cx.stop_propagation();
        cx.notify();
      });
  }

  dragScroll(e, layout, cx) {
    const { travel } = this.thumbMetrics(layout);
    if (!this.dragging || travel <= 0) return;
    const dy = (e.position.y - this.dragFrom) / (settings().zoom ?? 1);
    this.scrollY = Math.max(0, Math.min(this.dragScroll + dy * (layout.max / travel), layout.max));
    cx.notify();
  }

  // The scrolling list: the cards at their model edges, the header at the top
  // pinned, and a bar for the scroll position.
  fileList(shown, t, d, cx) {
    const layout = this.listLayout(shown);
    const pinned = layout.pinned >= 0 ? shown[layout.pinned] : null;
    const pinnedBottom = pinned ? Math.max(0, layout.push + HEAD_H) : 0;
    // Off-screen cards are not built: a scroll frame then costs the rows one
    // screen shows, not every diff in the list.
    const cards = shown.map((file, i) => {
      const top = layout.tops[i] - this.scrollY, height = layout.heights[i];
      if (this.viewH > 0 && (top >= this.viewH || top + height <= 0)) return null;
      return this.fileSection(file, t, d, cx, top, height, pinnedBottom, layout.max);
    }).filter(Boolean);
    return div().id("changes-files").absolute().inset_0().overflow_hidden()
      .track_focus(this.diffHandle)
      .key_context("VerticalChangesDiff")
      .on_action("changes_copy", (_e, cx) => this.copySelection(cx))
      .on_action("changes_select_all", (_e, cx) => this.selectAll(cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.sel) {
          this.sel = null; this.selecting = false;
          cx.stop_propagation(); cx.notify();
        } else if (e.keystroke === "cmd-c" || e.keystroke === "ctrl-c") {
          this.copySelection(cx);
        } else if (e.keystroke === "cmd-a" || e.keystroke === "ctrl-a") {
          this.selectAll(cx);
        }
      })
      .on_scroll_wheel((e, cx) => {
        const next = Math.max(0, Math.min(this.scrollY - e.delta.y, layout.max));
        if (next !== this.scrollY) { this.scrollY = next; cx.notify(); }
      })
      .on_mouse_down("left", (_e, cx) => {
        if (this.sel) { this.sel = null; this.selecting = false; cx.notify(); }
      })
      .on_mouse_move((e, cx) => this.dragScroll(e, layout, cx))
      // Entering again after the pointer left the window must not resume a
      // drag whose button was released out there.
      .on_hover((_hovered, cx) => { if (this.dragging) { this.dragging = false; cx.notify(); } })
      .on_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_window_mouse_up("left", (_e, cx) => { if (this.dragging || this.selecting) { this.dragging = false; this.selecting = false; cx.notify(); } })
      .on_size_change((size, cx) => {
        const h = size.height / (settings().zoom ?? 1);
        if (Math.abs(h - this.viewH) > 0.5) { this.viewH = h; cx.notify(); }
      })
      .child(div().absolute().inset_0().children(cards))
      .when(Boolean(pinned), (inner) => inner.child(this.fileHead(pinned, t, d, cx, true)
        .absolute().left(LIST_PAD).right(12).top(layout.push)))
      // Inside the area it scrolls, so a drag keeps the pointer over it.
      .when(layout.max > 0 && this.viewH > 0, (inner) => inner.child(this.scrollThumb(t, layout)));
  }

  render(cx) {
    if (key() !== this.context) this.refresh(cx);
    const t = theme(), d = diffTone(t), add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const font = settings().font_family ?? "JetBrains Mono";
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const query = this.query.trim().toLowerCase();
    const shown = query ? this.files.filter((f) => f.path.toLowerCase().includes(query)) : this.files;
    const allOpen = this.files.length > 0 && this.files.every((f) => this.expanded.has(f.path));
    return v_flex().id("changes").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      // Measure narrow and CJK glyph widths in the active mono font so mouse
      // hit-testing matches where GPUI actually paints each character.
      .child(h_flex().absolute().top(-100).left(0).opacity(0)
        .child(div().id("changes-char-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 64;
            if (w > 2 && w < 30 && Math.abs(w - this.charW) > 0.01) this.charW = w;
          })
          .child("M".repeat(64)))
        .child(div().id("changes-wide-probe").flex_none().font_family(font).text_size(11).whitespace_nowrap()
          .on_size_change((size) => {
            const w = size.width / (settings().zoom ?? 1) / 32;
            if (w > 4 && w < 40 && Math.abs(w - this.wideW) > 0.01) this.wideW = w;
          })
          .child("汉".repeat(32))))
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Changes"))
        .child(div().flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.search).h_full().text_size(12).text_color(t.foreground)))
        // The summary cluster is one control: hover or click anywhere on it.
        .child(h_flex().h(28).px(6).rounded(6).gap(8).items_center()
          .when(this.files.length > 0, (el) => el.cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .tooltip(allOpen ? "Collapse all" : "Expand all")
            .on_click((_e, cx) => {
              if (allOpen) { this.expanded.clear(); this.sel = null; this.selecting = false; }
              else for (const f of this.files) this.expanded.add(f.path);
              cx.notify();
            }))
          .child(div().px(5).py(1).rounded(4).text_size(11).text_color(t.muted).child(`${this.files.length} files`))
          .child(div().text_size(11).text_color(d.plus).child(`+${add}`)).child(div().text_size(11).text_color(d.minus).child(`−${del}`))
          .when(this.files.length > 0, (el) => el.child(svg(`mods/vertical-changes/${allOpen ? "collapse" : "expand"}.svg`).size(14).flex_none().text_color(t.dim)))))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_1().min_h(0).relative()
        .when(shown.length > 0, (el) => el.child(this.fileList(shown, t, d, cx)))
        .when(!shown.length, (el) => el.child(h_flex().absolute().inset_0().items_center().justify_center().p(16).text_color(t.dim).child(
          this.files.length ? "No matching files" : this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit")));
  }
}
