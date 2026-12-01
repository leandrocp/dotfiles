// Machines, spaces and tabs as one tree: a machine expands to its spaces, a
// space to its tabs. The layout that shows this has no horizontal tab bar;
// this tree replaces it. Open spaces and machines are remembered per window
// in localStorage.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, machines, theme, run, openOverlay, hc, exec, checking, shared, setShared } from "herdr";

const OPEN = "vertical-tabs.open";
const CLOSED = "vertical-tabs.machines";
const NAMES = "vertical-tabs.names";
// oh-my-zsh titles a shell after the command while it runs, then after the
// folder (%~) at the prompt; a folder is not worth a tab's name.
const IDLE_TITLE = /^(?:~|\/|[^\s@]+@[^\s:]+:)/;
// The names Herdr gives tabs itself: "19", "tb19", "t1g", and on a remote machine
// "<machine>/t19" (a shell that set no title keeps that pane id instead).
const AUTO_NAME = /^(?:[^\s/]+\/)?(?:(?:t|tb)[0-9a-z]+|\d+)(?: · .*)?$/;
// Idle shell names this mod assigns; if localStorage missed them (e.g. another
// window), still treat them as auto-names rather than hand-set titles.
const SHELL_NAME = /^(?:shell|zsh|bash|fish|sh|nu|pwsh)$/;
const AGY_LSOF = 'lsof -Fn -a -c agy +d "$HOME/.gemini/antigravity-cli/presence" 2>/dev/null || true';
const AGY_SQLITE = 'sqlite3 -json -cmd ".timeout 1000" "$HOME/.gemini/antigravity-cli/conversation_summaries.db" "$1" 2>/dev/null || true';
// Below this the sidebar is a rail: icons only, names in tooltips.
const NARROW = 170;
// Avatar colors shared with the shipped spaces mod, one strong color per hue.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];

export default class SpaceTree extends View {
  init(_props, cx) {
    this.scroll = ScrollHandle.new();
    this.open = new Set(JSON.parse(localStorage.getItem(OPEN) ?? "[]"));
    this.closedMachines = new Set(JSON.parse(localStorage.getItem(CLOSED) ?? "[]"));
    this.width = Infinity;
    this.selected = null; // the tab the list last scrolled to
    this.lastActive = null;
    this.hoveredMachine = null;
    this.hoveredTab = null;
    this.pressed = null; // the space row a drag started on
    this.over = null; // the space row the drag is over
    this.machines = []; // hc machine ls: name, state, ...
    this.autoNames = JSON.parse(localStorage.getItem(NAMES) ?? "{}");
    this.agyTitles = new Map(); // terminal address -> conversation title
    this.agyBusy = false;
    this.repos = new Map(); // machine + folder -> repo name, or null outside git
    this.reposBusy = false;
    if (!checking()) {
      this.refreshMachines(cx);
      this.refreshAgyTitles(cx);
      this.refreshRepos(cx);
      cx.timer.every(3000, (cx) => this.refreshRepos(cx));
      cx.timer.every(15000, (cx) => this.refreshMachines(cx));
      cx.timer.every(3000, (cx) => this.refreshAgyTitles(cx));
      cx.timer.every(1000, () => this.followTitles());
    }
  }

  isAgy(pane, term) {
    return term?.foreground?.name === "agy"
      || pane?.program?.key === "antigravity"
      || (pane?.app === "antigravity" && Boolean(pane?.status));
  }

  // Antigravity CLI (agy) does not set an OSC terminal title; map each running
  // agy process via its presence lock file to its conversation summary title.
  refreshAgyTitles(cx) {
    if (this.agyBusy) return;
    const ps = panes();
    const ts = new Map(terminals().map((t) => [t.address, t]));
    const byMachine = new Map();
    for (const space of spaces()) {
      const machine = space.machine ?? null;
      for (const tab of space.tabs ?? []) {
        for (const pane of ps) {
          if (pane.tab !== tab.id || !pane.terminal) continue;
          const term = ts.get(pane.terminal);
          if (!this.isAgy(pane, term)) continue;
          const pid = term?.foreground?.pid ?? term?.pid;
          if (!pid) continue;
          if (!byMachine.has(machine)) byMachine.set(machine, []);
          byMachine.get(machine).push({ address: pane.terminal, pid });
        }
      }
    }
    if (!byMachine.size) {
      this.agyTitles.clear();
      return;
    }
    this.agyBusy = true;
    cx.spawn(async () => {
      try {
        const next = new Map();
        for (const [machine, entries] of byMachine) {
          try {
            const opts = machine ? { on: machine, timeout: 5000 } : { timeout: 5000 };
            const lsof = await exec("sh", ["-c", AGY_LSOF], opts);
            if (lsof.code !== 0) continue;
            const pidToConv = new Map();
            let curPid = null;
            for (const line of lsof.stdout.split("\n")) {
              if (line.startsWith("p")) {
                curPid = Number(line.slice(1));
              } else if (curPid && line.startsWith("n")) {
                const m = line.match(/\/([0-9a-f-]+)\.lock$/i);
                if (m) pidToConv.set(curPid, m[1]);
              }
            }
            const addrToConv = new Map();
            const convIds = new Set();
            for (const { address, pid } of entries) {
              const cid = pidToConv.get(pid);
              if (cid) {
                addrToConv.set(address, cid);
                convIds.add(cid);
              }
            }
            if (!convIds.size) continue;
            const inList = [...convIds].map((id) => `'${id}'`).join(",");
            const sql = `SELECT conversation_id, title, preview FROM conversation_summaries WHERE conversation_id IN (${inList});`;
            const db = await exec("sh", ["-c", AGY_SQLITE, "_", sql], opts);
            if (db.code !== 0 || !db.stdout.trim()) continue;
            const rows = JSON.parse(db.stdout);
            const convToTitle = new Map();
            for (const row of rows) {
              const label = (row.title || row.preview || "").replace(/\s+/g, " ").trim();
              if (label) convToTitle.set(row.conversation_id, label);
            }
            for (const [address, cid] of addrToConv) {
              const label = convToTitle.get(cid);
              if (label) next.set(address, label);
            }
          } catch {}
        }
        this.agyTitles = next;
        this.followTitles();
      } finally {
        this.agyBusy = false;
      }
    });
  }

  // A tab is named after what its terminal is doing: an agent's own title
  // (Claude Code puts its conversation name there, agy is read from its local
  // conversation summary) or the command a shell is running. Names someone set
  // by hand are left alone.
  followTitles() {
    const ps = panes();
    const ts = new Map(terminals().map((t) => [t.address, t]));
    let changed = false;
    for (const space of spaces()) {
      for (const tab of space.tabs ?? []) {
        const pane = this.leadPane(tab, ps);
        if (!pane) continue;
        const term = pane.terminal ? ts.get(pane.terminal) : null;
        const agy = this.isAgy(pane, term);
        const title = pane.title?.trim();
        let name;
        if (agy) {
          name = (pane.terminal && this.agyTitles.get(pane.terminal))
            || pane.program?.name
            || "Antigravity";
        } else {
          if (!title) continue;
          // Codex titles a terminal "conversation | folder | status"; the
          // conversation is the part worth a tab's name.
          const shown = pane.app === "codex" ? title.split(" | ")[0] : title;
          // A pane still titled with its own id is a shell that set no title.
          const idle = !pane.program?.agent && (IDLE_TITLE.test(title) || AUTO_NAME.test(title));
          name = idle ? pane.program?.name ?? "shell" : shown;
        }
        // Follow the default names, idle shell names, and this mod's own; a hand-set name stays.
        const last = this.autoNames[tab.id];
        const follows = !tab.named
          || (last !== undefined && last === tab.name)
          || AUTO_NAME.test(tab.name)
          || SHELL_NAME.test(tab.name);
        if (!follows || tab.name === name) continue;
        this.autoNames[tab.id] = name;
        changed = true;
        run("tab.rename", { id: tab.id, name: name });
      }
    }
    if (changed) localStorage.setItem(NAMES, JSON.stringify(this.autoNames));
  }

  persist() {
    localStorage.setItem(OPEN, JSON.stringify([...this.open]));
  }

  persistMachines() {
    localStorage.setItem(CLOSED, JSON.stringify([...this.closedMachines]));
  }

  expand(id, open, cx) {
    if (open) this.open.add(id);
    else this.open.delete(id);
    this.persist();
    cx.notify();
  }

  foldMachine(key, cx) {
    if (this.closedMachines.has(key)) this.closedMachines.delete(key);
    else this.closedMachines.add(key);
    this.persistMachines();
    cx.notify();
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
      } catch {}
      cx.notify();
    });
  }

  leadPane(tab, ps = panes()) {
    return ps.find((p) => p.tab === tab.id && p.focused)
      ?? ps.find((p) => p.tab === tab.id && p.program?.agent)
      ?? ps.find((p) => p.tab === tab.id);
  }

  // Each tab can sit in its own repo, so the repo is resolved per folder:
  // a worktree reports its main checkout's .git as the common dir.
  refreshRepos(cx) {
    if (this.reposBusy) return;
    const ps = panes();
    const todo = new Map();
    for (const space of spaces()) {
      for (const tab of space.tabs ?? []) {
        const cwd = this.leadPane(tab, ps)?.cwd;
        if (!cwd) continue;
        const key = `${space.machine ?? ""}\u0000${cwd}`;
        if (!this.repos.has(key)) todo.set(key, { cwd, on: space.machine ?? null });
      }
    }
    if (!todo.size) return;
    this.reposBusy = true;
    cx.spawn(async (cx) => {
      try {
        for (const [key, { cwd, on }] of todo) {
          let repo = null;
          try {
            const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on, timeout: 5000 });
            if (r.code === 0) {
              const dir = r.stdout.trim().replace(/\/+$/, "");
              const parts = dir.split("/");
              const last = parts.pop();
              repo = last === ".git" ? parts.pop() ?? null : last.replace(/\.git$/, "");
            }
          } catch {}
          this.repos.set(key, repo);
        }
      } finally {
        this.reposBusy = false;
      }
      cx.notify();
    });
  }

  // Where a tab works: "repo · branch" in git, else its folder.
  place(space, tab) {
    const pane = this.leadPane(tab);
    if (!pane?.cwd) return null;
    const repo = this.repos.get(`${space.machine ?? ""}\u0000${pane.cwd}`);
    if (repo === undefined) return null;
    const folder = pane.cwd.replace(/\/+$/, "").split("/").pop() || "/";
    const text = repo ? (pane.branch ? `${repo} · ${pane.branch}` : repo) : folder;
    return { text, path: pane.cwd };
  }

  // The program a tab runs: an agent's own program wins, else its first pane's.
  program(tab) {
    const ps = panes();
    return ps.find((p) => p.tab === tab.id && p.program?.agent)?.program
      ?? ps.find((p) => p.tab === tab.id)?.program;
  }

  tabName(tab) {
    const program = this.program(tab);
    return /^tb\d+$/.test(tab.name) ? program?.name ?? "Terminal" : tab.name;
  }

  spaceMenu(space) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 300, props: { tab: "space", target: { id: space.id } } });
  }

  tabMenu(space, tab) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "tab", target: { id: tab.id, space: space.id } } });
  }

  // Idle needs no mark: the dot earns its place only while something is
  // working, blocked or done. Callers already skip a null indicator.
  indicator(status, t) {
    if (status === "idle") return null;
    return status === "working"
      ? svg("mods/space-tree/hourglass.svg").size(11).flex_none().text_color(t.working).loop("opacity", { from: 0.35, to: 0.8, period: 1200 })
      : div().size(6).rounded(3).flex_none().bg(t[status]);
  }

  // The space's stable colored initial, the same one the shipped spaces mod draws.
  avatar(space, t) {
    const color = (shared("space.colors") ?? {})[space.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    return h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center()
      .text_size(10.5).font_bold().text_color("#ffffff")
      .child([...space.name][0]?.toUpperCase() ?? "?");
  }

  programIcon(program, t) {
    if (!program?.icon) return svg("mods/workspace-chrome/terminal.svg").size(13).flex_none().text_color(t.dim);
    return program.tint
      ? svg(program.icon).size(13).flex_none().text_color(t.muted)
      : image(program.icon).size(13).flex_none();
  }

  // A fixed-width cell in the rail, so machine icons, space avatars and tab
  // icons share one column and their status marks share another.
  railSlot(el, width = 18) {
    return div().w(width).flex_none().flex().items_center().justify_center()
      .when(Boolean(el), (d) => d.child(el));
  }

  machineRow(m, t, narrow, current) {
    const key = m ?? "";
    const folded = this.closedMachines.has(key);
    const info = this.machines.find((k) => k.name === m);
    const connected = !m || info?.state === "connected";
    const state = m && info?.state && info.state !== "connected" ? info.state.replace(/_/g, " ") : null;
    const login = m && info?.state === "needs_login" ? `hc machine login ${m}` : null;
    const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(12).flex_none();
    const dot = div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim);
    if (narrow) {
      return h_flex().id(`machine-${key}`).h(26).flex_none().px(6).gap(3).items_center()
        .hover((s) => s.bg(t.hover))
        .when(Boolean(login), (el) => el.tooltip(login))
        .child(this.railSlot(icon))
        .child(this.railSlot(dot, 11));
    }
    // The new-space button stays out of the way except on the machine holding
    // the shown space, or while the pointer is on its row.
    const showNew = current || this.hoveredMachine === key;
    return h_flex().id(`machine-${key}`)
      .h(26).flex_none().pl(6).pr(7).gap(5).rounded(6).items_center().text_size(12.5).text_color(t.dim)
      .hover((s) => s.bg(t.hover))
      .when(Boolean(login), (el) => el.tooltip(login))
      .on_hover((hovered, cx) => {
        if (hovered && this.hoveredMachine !== key) {
          this.hoveredMachine = key;
          cx.notify();
        } else if (!hovered && this.hoveredMachine === key) {
          this.hoveredMachine = null;
          cx.notify();
        }
      })
      .on_click((_e, cx) => this.foldMachine(key, cx))
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10).flex_none())
      .child(icon)
      .child(div().flex_1().min_w(0).truncate().font_bold().child(m ?? "This computer"))
      .when(Boolean(state), (el) => el.child(div().flex_none().max_w(90).truncate().child(state)))
      .child(div().id(`machine-new-${key}`).size(20).flex_none().flex().items_center().justify_center().rounded(4)
        .opacity(showNew ? 1 : 0)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); if (showNew) run("space.new", { machine: m ?? "" }); })
        .child(svg("mods/workspace-chrome/plus.svg").size(11)))
      .child(div().size(20).flex_none().flex().items_center().justify_center().child(dot));
  }

  dragProps(space, el, t) {
    const list = spaces();
    const source = list.find((s) => s.id === this.pressed);
    const fromIndex = source ? list.indexOf(source) : -1;
    const i = list.findIndex((s) => s.id === space.id);
    const sameMachine = (s) => (s?.machine ?? null) === (space.machine ?? null);
    return el
      .relative()
      .when(this.pressed === space.id && this.over !== space.id, (e) => e.opacity(0.5))
      .when(this.pressed !== null && this.over === space.id && this.pressed !== space.id, (e) => e.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, (line) => line.bottom(0))
          .when(fromIndex > i, (line) => line.top(0)),
      ))
      .on_mouse_down("left", () => { this.pressed = space.id; this.over = space.id; })
      .on_mouse_move((_e, cx) => {
        const over = source && sameMachine(source) ? space.id : null;
        if (this.pressed !== null && this.over !== over) { this.over = over; cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === space.id && from !== space.id && i !== -1) {
          run("space.move", { id: from, index: i + 1 });
        }
        cx.notify();
      });
  }

  spaceRow(space, t, narrow) {
    const open = this.open.has(space.id);
    // An expanded space leaves the working mark to its tab rows; collapsed,
    // it is the only place that can show it. Blocked/done marks always stay.
    const status = space.status && (!open || space.status !== "working") ? this.indicator(space.status, t) : null;
    const click = (_e, cx) => {
      if (!space.active) {
        run("space.select", { id: space.id });
        this.expand(space.id, true, cx);
      } else {
        this.expand(space.id, !open, cx);
      }
    };
    if (narrow) {
      return this.dragProps(space, h_flex().id(`space-${space.id}`).h(32).flex_none().px(6).gap(3).rounded(7).items_center()
        .tooltip(`${space.name}${open ? " · open" : ""}`)
        .bg(t.hover), t)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.spaceMenu(space); })
        .on_click(click)
        .child(this.railSlot(this.avatar(space, t)))
        .child(this.railSlot(status, 11));
    }
    return this.dragProps(space, h_flex().id(`space-${space.id}`)
      .h(32).flex_none().px(7).gap(6).rounded(7).items_center()
      // An expanded space is one card: its rows below share the fill, so only
      // the top corners are rounded.
      .when(open, (el) => el.rounded_b(0))
      .bg(t.hover), t)
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.spaceMenu(space); })
      .on_click(click)
      .child(
        div().id(`chevron-${space.id}`).size(16).flex_none().flex().items_center().justify_center().rounded(4)
          .hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.expand(space.id, !open, cx); })
          .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(t.dim)))
      .child(this.avatar(space, t))
      .child(div().flex_1().min_w(0).truncate().text_size(14)
        .text_color(space.active ? t.foreground : t.muted).child(space.name))
      // An expanded space offers a new tab right on its row.
      .when(open, (el) => el.child(
        div().id(`space-new-tab-${space.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New tab")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.new", { space: space.id }); })
          .child(svg("mods/workspace-chrome/plus.svg").size(11))))
      .when(Boolean(status), (el) => el.child(
        div().size(20).flex_none().flex().items_center().justify_center().child(status)));
  }

  tabRow(space, tab, t, narrow, last) {
    const program = this.program(tab);
    const name = this.tabName(tab);
    const place = this.place(space, tab);
    const status = tab.status ? this.indicator(tab.status, t) : null;
    // Only the tab of the space on screen is current: every space keeps its
    // own shown tab, but the other spaces' are just entries in the list.
    const current = space.active && tab.active;
    const focus = () => {
      if (!space.active) run("space.select", { id: space.id });
      run("tab.select", { id: tab.id });
    };
    if (narrow) {
      return h_flex().id(`tab-${tab.id}`).h(34).flex_none().px(6).gap(3).rounded(6).items_center()
        .tooltip(place ? `${space.name} › ${name}\n${place.text}` : `${space.name} › ${name}`)
        .when(current, (el) => el.bg(t.selected))
        .when(!current, (el) => el.hover((s) => s.bg(t.hover)))
        .when(tab.settled, (el) => el.opacity(0.55))
        .on_mouse_down("left", (e) => { if (e.click_count === 2) run("tab.rename", { id: tab.id }); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(space, tab); })
        .on_click(focus)
        .child(this.railSlot(this.programIcon(program, t)))
        .child(this.railSlot(status, 11));
    }
    // One flat fill for the whole tree: a space and its tabs are one block, and
    // only the current tab's inset pill lifts out of it.
    const fill = t.hover;
    const pill = t.hover;
    const pillBottom = last ? 6 : 2;
    return h_flex().id(`tab-${tab.id}`)
      .h(34).flex_none().pl(26).pr(7).gap(6).relative().items_center()
      .bg(fill)
      .when(last, (el) => el.h(38).pb(4).rounded_b(7))
      .when(tab.settled, (el) => el.opacity(0.55))
      .on_hover((hovered, cx) => {
        if (hovered && this.hoveredTab !== tab.id) {
          this.hoveredTab = tab.id;
          cx.notify();
        } else if (!hovered && this.hoveredTab === tab.id) {
          this.hoveredTab = null;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e) => { if (e.click_count === 2) run("tab.rename", { id: tab.id }); })
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.tabMenu(space, tab); })
      .on_click(focus)
      // Hover and selection use the same inset pill, so both follow the card's shape.
      .when(!current && this.hoveredTab === tab.id, (el) => el.child(
        div().absolute().left(4).right(4).top(2).bottom(pillBottom).rounded(6).bg(pill)))
      .when(current, (el) => el.child(
        div().absolute().left(4).right(4).top(2).bottom(pillBottom).rounded(6).bg(t.hover)))
      .when(Boolean(place), (el) => el.tooltip(place.path))
      .child(this.programIcon(program, t))
      .child(v_flex().flex_1().min_w(0)
        .child(div().min_w(0).truncate().text_size(12.5)
          .text_color(current ? t.foreground : t.muted).child(tab.zoomed ? `${name} Z` : name))
        .when(Boolean(place), (el) => el.child(div().min_w(0).truncate().text_size(11)
          .text_color(t.dim).child(place.text))))
      .when(Boolean(status), (el) => el.child(
        div().size(20).flex_none().flex().items_center().justify_center().child(status)))
      // The current tab always offers close; any other tab shows it on hover.
      .when(current || this.hoveredTab === tab.id, (el) => el.child(
        div().id(`close-${tab.id}`).size(20).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: tab.id }); })
          .child(svg("mods/pane/close.svg").size(11))));
  }

  emptyRow(m, t) {
    return h_flex().id(`machine-empty-${m ?? "local"}`)
      .h(28).flex_none().pl(8).pr(6).gap(7).rounded(7).items_center()
      .text_size(12).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", { machine: m ?? "" }))
      .child(svg("mods/workspace-chrome/plus.svg").size(12).flex_none())
      .child(div().child(m ? "New space there" : "New space"));
  }

  loadingRow(m, t) {
    return h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().pl(12)
      .items_center().text_size(12).text_color(t.dim).child("Loading…");
  }

  render() {
    const t = theme();
    const narrow = this.width < NARROW;
    const all = spaces();
    const activeSpace = all.find((s) => s.active);

    // Keep every space's avatar color stable and distinct, in the shared map
    // the shipped spaces mod uses so both layouts agree. A transient empty
    // list (the first render) leaves the map alone.
    if (all.length) {
      const ids = new Set(all.map((s) => s.id));
      const stored = shared("space.colors") ?? {};
      const kept = Object.fromEntries(Object.entries(stored).filter(([id]) => ids.has(id)));
      let changed = Object.keys(kept).length !== Object.keys(stored).length;
      for (const space of all) {
        if (kept[space.id] || space.name === "~") continue;
        const uses = (color) => Object.values(kept).filter((v) => v === color).length;
        kept[space.id] = PALETTE.reduce((best, color) => (uses(color) < uses(best) ? color : best));
        changed = true;
      }
      if (changed) setShared("space.colors", kept);
    }

    // The shown space (and its machine) opens when it becomes active
    // elsewhere (a key, a new space), so its tabs are always in the list.
    if (activeSpace && this.lastActive !== activeSpace.id) {
      this.lastActive = activeSpace.id;
      if (!this.open.has(activeSpace.id)) {
        this.open.add(activeSpace.id);
        this.persist();
      }
      if (this.closedMachines.delete(activeSpace.machine ?? "")) this.persistMachines();
    }

    // Spaces of this computer first, then machines by name. A machine header
    // appears only when there is another machine to tell this one from.
    const remote = [...new Set([...all.map((s) => s.machine).filter(Boolean), ...this.machines.map((m) => m.name)])].sort();
    const groups = remote.length ? [null, ...remote] : [null];

    const rows = [];
    const gap = (key, height) => ({ key, el: h_flex().h(height).flex_none() });
    for (const m of groups) {
      const key = m ?? "";
      const mine = all.filter((s) => (s.machine ?? null) === m);
      // Machines sit apart from one another; the first header needs no lead-in.
      if (remote.length && rows.length) rows.push(gap(`machine-gap-${key}`, 12));
      if (remote.length) rows.push({ key: `machine-${key}`, el: this.machineRow(m, t, narrow, mine.some((s) => s.active)) });
      if (remote.length && this.closedMachines.has(key)) continue;
      if (!mine.length) {
        if (narrow) continue;
        const loading = machines().find((k) => k.name === m)?.layout === "loading";
        rows.push({ key: `empty-${key}`, el: loading ? this.loadingRow(m, t) : this.emptyRow(m, t) });
        continue;
      }
      for (const [i, space] of mine.entries()) {
        rows.push({ key: space.id, el: this.spaceRow(space, t, narrow) });
        if (this.open.has(space.id)) {
          for (const [j, tab] of (space.tabs ?? []).entries()) {
            rows.push({ key: tab.id, el: this.tabRow(space, tab, t, narrow, j === space.tabs.length - 1) });
          }
        }
        // A space's rows stay together; the gap goes before the next space.
        if (i < mine.length - 1) rows.push(gap(`space-gap-${space.id}`, narrow ? 2 : 8));
      }
    }

    const activeTab = activeSpace?.tabs.find((tab) => tab.active);
    const activeIndex = activeTab ? rows.findIndex((r) => r.key === activeTab.id) : -1;
    if (activeTab && activeIndex >= 0) {
      if (this.selected !== activeTab.id) {
        this.selected = activeTab.id;
        this.scroll.scroll_to_item(activeIndex);
      }
    } else {
      // Collapsed or gone: reveal it again when it comes back.
      this.selected = null;
    }

    const measure = (size, cx) => {
      if (Math.abs(size.width - this.width) > 1) {
        this.width = size.width;
        cx.notify();
      }
    };

    return v_flex().id("root").size_full().min_h(0).bg(t.chrome).text_size(13)
      .on_size_change(measure)
      .child(v_flex().id("vertical-tabs").flex_1().min_h(0).px(narrow ? 0 : 10).pt(8).pb(10)
        .overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        .children(rows.length ? rows.map((r) => r.el) : [
          h_flex().id("vertical-tabs-empty").h(30).px(8).items_center().text_size(12).text_color(t.dim).child("No spaces yet"),
        ]));
  }
}
