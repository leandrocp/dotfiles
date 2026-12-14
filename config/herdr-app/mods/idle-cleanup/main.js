// Automatically closes inactive shell terminals without agents after a
// configurable awake duration (default 6h), excluding sleep/suspend time,
// preserving at least one tab per space, and posting a toast notification.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, terminals, agents, focused, machines, theme, run, notify, openOverlay, closeOverlay, props, checking, shared, setShared, nextCommand } from "herdr";

const IDLE_KEY = "idle-cleanup.state";
const CONFIG_KEY = "idle-cleanup.config";
const DEFAULT_HOURS = 6;
const PRESET_HOURS = [1, 2, 4, 6, 12];
const IDLE_TICK_MS = 5000;
// Any tick gap larger than this means the Mac slept or the app was suspended;
// sleep time is excluded from the inactivity counter.
const IDLE_SLEEP_GAP_MS = 30000;
const IDLE_PERSIST_MS = 15000;
const IDLE_PRUNE_MS = 7 * 86400000;
const IDLE_CLOSE_COOLDOWN_MS = 30000;
const SHELL_NAME = /^(?:shell|zsh|bash|fish|sh|nu|pwsh)$/;

function readConfig() {
  const raw = shared(CONFIG_KEY);
  const hours = typeof raw?.hours === "number" && Number.isFinite(raw.hours) && raw.hours > 0
    ? raw.hours
    : DEFAULT_HOURS;
  return { enabled: raw?.enabled !== false, hours };
}

function writeConfig(patch) {
  setShared(CONFIG_KEY, { ...readConfig(), ...patch });
}

function formatDuration(ms) {
  const m = Math.floor((ms ?? 0) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function isAgy(pane, term) {
  return term?.foreground?.name === "agy"
    || pane?.program?.key === "antigravity"
    || (pane?.app === "antigravity" && Boolean(pane?.status));
}

function isIdleShell(pane, term) {
  if (!pane?.program?.shell || !term?.foreground) return false;
  if (term.pid != null && term.foreground.pid != null) return term.foreground.pid === term.pid;
  return SHELL_NAME.test(term.foreground.name ?? "");
}

function hasAgent(pane, term, agentAddrs, parentAddrs) {
  return Boolean(pane.program?.agent)
    || pane.status != null
    || agentAddrs.has(pane.terminal)
    || isAgy(pane, term)
    || parentAddrs.has(pane.terminal);
}

function tabLabel(tab, pane) {
  return /^tb\d+$/.test(tab.name) ? pane?.program?.name ?? "Terminal" : tab.name;
}

function terminalSig(pane, term) {
  return [
    term.turn ?? "",
    term.status_ms ?? "",
    term.foreground?.pid ?? "",
    term.foreground?.name ?? "",
    pane.cwd ?? "",
    pane.title ?? "",
  ].join("\u0000");
}

function buildSnapshotContext(allPanes, allTerms) {
  const panesByTab = new Map();
  for (const p of allPanes) {
    if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
    panesByTab.get(p.tab).push(p);
  }
  return {
    ts: new Map(allTerms.map((t) => [t.address, t])),
    agentAddrs: new Set(agents().map((a) => a.address)),
    parentAddrs: new Set(allTerms.filter((t) => t.state === "live" && t.parent).map((t) => t.parent)),
    readyMachines: new Set(machines().filter((m) => m.layout === "ready").map((m) => m.name ?? "")),
    focusedAddr: focused()?.terminal ?? null,
    panesByTab,
  };
}

// Select candidates to close (non-active tabs first, then most idle) while
// preserving at least one live tab/pane per space.
function selectClosable(candidates, liveTabs, livePanesByTab) {
  const ordered = [...candidates].sort(
    (a, b) => Number(a.tab.active) - Number(b.tab.active) || b.idleMs - a.idleMs,
  );
  const selected = [];
  for (const c of ordered) {
    const tabPanes = livePanesByTab.get(c.tab.id);
    if (!tabPanes || !tabPanes.has(c.pane.pane)) continue;
    if (tabPanes.size <= 1 && liveTabs.size <= 1) continue;
    tabPanes.delete(c.pane.pane);
    if (tabPanes.size === 0) liveTabs.delete(c.tab.id);
    selected.push(c);
  }
  return selected;
}

export default class IdleCleanup extends View {
  init(_props, cx) {
    this.isOverlay = Boolean(props()?.overlay);
    this.idleState = JSON.parse(localStorage.getItem(IDLE_KEY) ?? "{}");
    this.lastIdleTick = Date.now();
    this.lastIdlePersist = this.lastIdleTick;
    this.closingAt = new Map();
    if (checking()) return;
    if (this.isOverlay) {
      cx.timer.every(5000, (cx) => cx.notify());
      return;
    }
    cx.timer.every(IDLE_TICK_MS, () => this.sweepIdleTerminals());
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "clean") {
          this.cleanNow();
          cx.notify();
        } else if (cmd === "toggle") {
          const cfg = readConfig();
          writeConfig({ enabled: !cfg.enabled });
          cx.notify();
        }
      }
    });
  }

  cleanNow() {
    this.sweepIdleTerminals({ manual: true });
  }

  notifyClosed(closed) {
    if (closed.length === 1) {
      const hours = Math.max(1, Math.round(closed[0].idleMs / 3600000));
      const detail = closed[0].idleMs >= 3600000
        ? `idle ${hours}h`
        : `idle ${formatDuration(closed[0].idleMs)}`;
      notify({
        title: "Closed idle terminal",
        body: `${closed[0].spaceName} › ${closed[0].label} (${detail})`,
        level: "info",
        timeout: 5000,
      });
      return;
    }
    const preview = closed.slice(0, 3).map((c) => `${c.spaceName} › ${c.label}`).join(", ");
    const extra = closed.length > 3 ? `, +${closed.length - 3} more` : "";
    notify({
      title: `Closed ${closed.length} idle terminals`,
      body: `${preview}${extra}`,
      level: "info",
      timeout: 5000,
    });
  }

  sweepIdleTerminals({ manual = false } = {}) {
    const now = Date.now();
    const rawDt = now - this.lastIdleTick;
    this.lastIdleTick = now;
    const slept = rawDt > IDLE_SLEEP_GAP_MS;
    const dt = rawDt > 0 && !slept ? rawDt : 0;

    const cfg = readConfig();
    const limitMs = manual ? 0 : cfg.hours * 3600000;
    const canClose = manual || (cfg.enabled && !slept);
    const effectiveDt = cfg.enabled ? dt : 0;

    const allSpaces = spaces();
    const allTerms = terminals();
    if (!allSpaces.length || !allTerms.length) {
      if (manual) {
        notify({ title: "No idle terminals to clean", body: "Every space keeps at least one tab", level: "info", timeout: 3000 });
      }
      return;
    }

    const allPanes = panes();
    const { ts, agentAddrs, parentAddrs, readyMachines, focusedAddr, panesByTab } = buildSnapshotContext(allPanes, allTerms);

    let dirty = false;
    const closed = [];
    const seenLive = new Set();

    for (const space of allSpaces) {
      if (!readyMachines.has(space.machine ?? "")) continue;
      const liveTabs = new Set((space.tabs ?? []).map((t) => t.id));
      const livePanesByTab = new Map();
      const candidates = [];

      for (const tab of space.tabs ?? []) {
        const tabPanes = panesByTab.get(tab.id) ?? [];
        const activeTabPanes = new Set();
        for (const pane of tabPanes) {
          const closing = pane.terminal && now - (this.closingAt.get(pane.terminal) ?? 0) < IDLE_CLOSE_COOLDOWN_MS;
          if (!closing) activeTabPanes.add(pane.pane);
        }
        if (activeTabPanes.size === 0 && tabPanes.length > 0) liveTabs.delete(tab.id);
        livePanesByTab.set(tab.id, activeTabPanes);

        for (const pane of tabPanes) {
          if (!pane.terminal) continue;
          const term = ts.get(pane.terminal);
          if (!term || term.state !== "live") continue;
          seenLive.add(pane.terminal);
          if (now - (this.closingAt.get(pane.terminal) ?? 0) < IDLE_CLOSE_COOLDOWN_MS) continue;

          const sig = terminalSig(pane, term);
          let entry = this.idleState[pane.terminal];
          const isNew = !entry;
          if (!entry) {
            entry = {
              idleMs: 0,
              sig,
              scrollTotal: pane.scroll?.total ?? null,
              seenAt: now,
            };
            this.idleState[pane.terminal] = entry;
            dirty = true;
            if (!manual) continue;
          }

          entry.seenAt = now;
          let scrollChanged = false;
          if (pane.scroll?.total != null) {
            if (!isNew && entry.scrollTotal != null && entry.scrollTotal !== pane.scroll.total) scrollChanged = true;
            entry.scrollTotal = pane.scroll.total;
          }

          const pinned = Boolean(term.labels?.["herdr.pinned"]);
          const isFocused = Boolean(pane.focused) || focusedAddr === pane.terminal;
          const agent = hasAgent(pane, term, agentAddrs, parentAddrs);
          const idleShell = isIdleShell(pane, term);
          const active = agent || !idleShell || pinned || isFocused || entry.sig !== sig || scrollChanged;

          if (active) {
            if (entry.idleMs !== 0 || entry.sig !== sig) dirty = true;
            entry.idleMs = 0;
            entry.sig = sig;
          } else if (!isNew && effectiveDt > 0) {
            entry.idleMs = (entry.idleMs ?? 0) + effectiveDt;
          }

          if (!active && canClose && entry.idleMs >= limitMs) {
            candidates.push({ space, tab, pane, term, idleMs: entry.idleMs });
          }
        }
      }

      const selected = selectClosable(candidates, liveTabs, livePanesByTab);
      const closingByTab = new Map();
      for (const c of selected) {
        if (!closingByTab.has(c.tab.id)) closingByTab.set(c.tab.id, []);
        closingByTab.get(c.tab.id).push(c);
      }

      for (const [tabId, items] of closingByTab) {
        if ((livePanesByTab.get(tabId)?.size ?? 0) === 0) {
          run("tab.close", { id: tabId, confirmed: true });
        } else {
          for (const c of items) run("pane.close", { pane: c.pane.pane });
        }
        for (const c of items) {
          this.closingAt.set(c.pane.terminal, now);
          delete this.idleState[c.pane.terminal];
          dirty = true;
          closed.push({
            spaceName: c.space.name || "space",
            label: tabLabel(c.tab, c.pane),
            idleMs: c.idleMs,
          });
        }
      }
    }

    for (const [addr, entry] of Object.entries(this.idleState)) {
      if (!seenLive.has(addr) && now - (entry?.seenAt ?? 0) > IDLE_PRUNE_MS) {
        delete this.idleState[addr];
        dirty = true;
      }
    }
    for (const [addr, at] of this.closingAt) {
      if (now - at > IDLE_CLOSE_COOLDOWN_MS * 2) this.closingAt.delete(addr);
    }

    if (dirty || now - this.lastIdlePersist >= IDLE_PERSIST_MS) {
      localStorage.setItem(IDLE_KEY, JSON.stringify(this.idleState));
      this.lastIdlePersist = now;
    }

    if (closed.length > 0) {
      this.notifyClosed(closed);
    } else if (manual) {
      notify({
        title: "No idle terminals to clean",
        body: "Every space keeps at least one tab",
        level: "info",
        timeout: 3000,
      });
    }
  }

  collectIdlePreview() {
    const saved = JSON.parse(localStorage.getItem(IDLE_KEY) ?? "{}");
    const allSpaces = spaces();
    const allTerms = terminals();
    if (!allSpaces.length || !allTerms.length) return { items: [], cleanableCount: 0 };

    const allPanes = panes();
    const { ts, agentAddrs, parentAddrs, readyMachines, focusedAddr, panesByTab } = buildSnapshotContext(allPanes, allTerms);
    const items = [];
    let cleanableCount = 0;

    for (const space of allSpaces) {
      if (!readyMachines.has(space.machine ?? "")) continue;
      const liveTabs = new Set((space.tabs ?? []).map((t) => t.id));
      const livePanesByTab = new Map();
      const candidates = [];

      for (const tab of space.tabs ?? []) {
        const tabPanes = panesByTab.get(tab.id) ?? [];
        livePanesByTab.set(tab.id, new Set(tabPanes.map((p) => p.pane)));
        for (const pane of tabPanes) {
          if (!pane.terminal) continue;
          const term = ts.get(pane.terminal);
          if (!term || term.state !== "live") continue;
          const pinned = Boolean(term.labels?.["herdr.pinned"]);
          const isFocused = Boolean(pane.focused) || focusedAddr === pane.terminal;
          if (pinned || isFocused || hasAgent(pane, term, agentAddrs, parentAddrs) || !isIdleShell(pane, term)) continue;

          const idleMs = saved[pane.terminal]?.idleMs ?? 0;
          candidates.push({ space, tab, pane, term, idleMs });
        }
      }

      const closableSet = new Set(selectClosable(candidates, liveTabs, livePanesByTab).map((c) => c.pane.pane));
      for (const c of candidates) {
        const keptByFloor = !closableSet.has(c.pane.pane);
        if (!keptByFloor) cleanableCount++;
        items.push({
          spaceName: c.space.name || "space",
          label: tabLabel(c.tab, c.pane),
          pane: c.pane.pane,
          terminal: c.pane.terminal,
          idleMs: c.idleMs,
          keptByFloor,
        });
      }
    }

    items.sort((a, b) => b.idleMs - a.idleMs || a.spaceName.localeCompare(b.spaceName));
    return { items, cleanableCount };
  }

  renderBar(t) {
    const cfg = readConfig();
    const tip = cfg.enabled
      ? `Idle cleanup: ${cfg.hours}h (click to configure)`
      : "Idle cleanup: paused (click to configure)";
    return h_flex()
      .size_full()
      .items_center()
      .justify_end()
      .pr(3)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .child(
        h_flex()
          .id("idle-cleanup-btn")
          .h(22)
          .px(7)
          .gap(5)
          .flex_none()
          .items_center()
          .rounded(5)
          .text_size(11.5)
          .bg(t.chrome)
          .text_color(t.dim)
          .when(!cfg.enabled, (el) => el.opacity(0.5))
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(tip)
          .on_click(() => openOverlay({ mod: "idle-cleanup", kind: "popup", width: 270, height: 340 }))
          .child(svg("mods/idle-cleanup/broom.svg").size(13).flex_none())
          .child(div().child(cfg.enabled ? `${cfg.hours}h` : "off")),
      );
  }

  renderPopup(t) {
    const cfg = readConfig();
    const { items, cleanableCount } = this.collectIdlePreview();
    const overlayId = props().overlay;

    return v_flex()
      .size_full()
      .min_h(0)
      .p(10)
      .gap(8)
      .bg(t.popover)
      .text_size(12.5)
      .text_color(t.foreground)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().font_medium().child("Idle Cleanup"))
          .child(
            div()
              .id("idle-toggle")
              .h(22)
              .px(8)
              .flex()
              .items_center()
              .rounded(5)
              .text_size(11.5)
              .bg(cfg.enabled ? t.selected : t.hover)
              .text_color(cfg.enabled ? t.foreground : t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => writeConfig({ enabled: !cfg.enabled }))
              .child(cfg.enabled ? "On" : "Paused"),
          ),
      )
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .children(
            PRESET_HOURS.map((h) => {
              const active = cfg.hours === h;
              return div()
                .id(`idle-hours-${h}`)
                .flex_1()
                .h(24)
                .flex()
                .items_center()
                .justify_center()
                .rounded(5)
                .text_size(11.5)
                .bg(active ? t.selected : t.surface)
                .text_color(active ? t.foreground : t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => writeConfig({ hours: h, enabled: true }))
                .child(`${h}h`);
            }),
          ),
      )
      .child(div().h(1).flex_none().bg(t.border))
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .text_size(11)
          .text_color(t.dim)
          .child("Idle shells")
          .child(String(items.length)),
      )
      .child(
        v_flex()
          .id("idle-list")
          .flex_1()
          .min_h(0)
          .gap(2)
          .overflow_y_scrollbar()
          .when(items.length === 0, (el) =>
            el.child(div().py(8).text_size(11.5).text_color(t.dim).child("No idle shell terminals")),
          )
          .children(
            items.map((item) =>
              h_flex()
                .id(`idle-row-${item.pane}`)
                .h(26)
                .px(6)
                .gap(6)
                .flex_none()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => {
                  run("pane.focus", { pane: item.pane });
                  closeOverlay(overlayId);
                })
                .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${item.spaceName} › ${item.label}`))
                .when(item.keptByFloor, (el) =>
                  el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("keep")),
                )
                .child(div().flex_none().text_size(11).text_color(t.dim).child(formatDuration(item.idleMs))),
            ),
          ),
      )
      .child(div().h(1).flex_none().bg(t.border))
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(10.5).text_color(t.dim).child("Excludes sleep · keeps 1 tab/space"))
          .when(cleanableCount > 0, (el) =>
            el.child(
              h_flex()
                .id("idle-clean-now")
                .h(28)
                .items_center()
                .justify_center()
                .rounded(6)
                .bg(t.solid)
                .text_size(12)
                .font_medium()
                .text_color(t.solid_foreground)
                .cursor_pointer()
                .hover((s) => s.opacity(0.9))
                .on_click(() => {
                  run("idle-cleanup.clean");
                  closeOverlay(overlayId);
                })
                .child(`Clean ${cleanableCount} idle now`),
            ),
          )
          .when(cleanableCount === 0, (el) =>
            el.child(
              h_flex()
                .h(26)
                .items_center()
                .justify_center()
                .rounded(6)
                .bg(t.surface)
                .text_size(11.5)
                .text_color(t.dim)
                .child("No extra idle shells"),
            ),
          ),
      );
  }

  render() {
    const t = theme();
    return this.isOverlay ? this.renderPopup(t) : this.renderBar(t);
  }
}
