// Suggested replies for any agent, in a pane beside it. When an agent in this tab finishes a
// turn, a small model reads its screen and predicts what you are likely to send next.
// Pressing a reply (or its number while the pane has the keyboard) sends it to the agent.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, exec, focused, hc, home, nextCommand, notify, panes, props, run, theme } from "herdr";

const MAX = 3;
const SCREEN_CHARS = 8000;
// Harnesses can report idle for a moment between steps of one turn, so wait for the status to settle
const SETTLE_MS = 2500;

// The predictor follows the agent's harness, by Herdr's program name. Any CLI that reads the
// prompt on stdin and prints only the answer works. Other harnesses use DEFAULT.
const PREDICTORS = {
  "claude-code": [
    "claude", "-p", "--model", "haiku", "--no-session-persistence",
    "--tools", "", "--setting-sources", "", "--strict-mcp-config",
  ],
  codex: [
    "codex", "exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only",
    "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low",
  ],
  pi: ["pi", "-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--thinking", "off"],
};
const DEFAULT = "claude-code";

// Herdr's PATH lacks the mise and ~/.local/bin tools, so the shell adds them before it runs one.
const SHELL = 'PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"; p=$1; shift; printf "%s" "$p" | exec "$@"';

const INSTRUCTIONS = `You predict the next message a developer will type to their coding agent.
Below is the end of the agent's terminal screen. Ignore interface chrome such as status lines, the empty prompt box, key hints and token counts.
Write 1 to 3 messages the developer is most likely to send next, in their own voice and style.
Most next messages accept or answer what the agent proposed or asked, take the next step toward the goal, or ask for one precise change to what the agent just did.
Each message is the developer speaking to the agent. Never repeat or rephrase the agent's own words or questions.
Make each one a different choice, not a rewording of another, for example yes, no, or a different next step.
Name the specific action ("Yes, commit it on master", not "Yes"). Keep each under 70 characters.
Write one per line, most likely first, with no numbering, bullets, quotes or commentary. If you cannot tell what the developer will say, write nothing.

<screen>
`;

export function parse(text) {
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/^["“'](.*)["”']$/, "$1").trim())
    .filter((l) => l.length > 0 && l.length <= 120)
    .slice(0, MAX);
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const READY = new Set(["idle", "done"]);

export default class SuggestedReplies extends View {
  init(_props, cx) {
    this.status = {};
    this.replies = {};
    this.seen = {};
    this.last = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) === "focus") this.handle.focus();
        cx.notify();
      }
    });
  }

  tab() {
    return panes().find((p) => p.pane === props()?.pane)?.tab ?? focused()?.tab ?? null;
  }

  // The agent in this tab that was focused last, as the Inbox pane does
  agent(tab) {
    const mine = agents().filter((a) => a.tab === tab);
    const f = focused();
    if (f?.tab === tab && mine.some((a) => a.address === f.terminal)) this.last = f.terminal;
    return mine.find((a) => a.address === this.last) ?? mine[0] ?? null;
  }

  // Runs on every render, which Herdr repeats whenever an agent's status changes
  watch(tab, cx) {
    for (const a of agents()) {
      if (a.tab !== tab) continue;
      const was = this.status[a.address];
      this.status[a.address] = a.status;
      if (was === a.status) continue;
      if (READY.has(a.status) && was === "working") this.settle(a.address, cx);
      else if (!READY.has(a.status)) this.reset(a.address);
    }
  }

  settle(address, cx) {
    const gen = this.reset(address);
    this.replies[address].loading = true;
    cx.spawn(async (cx) => {
      await cx.sleep(SETTLE_MS);
      if (this.replies[address]?.gen !== gen) return;
      if (READY.has(agents().find((a) => a.address === address)?.status)) this.predict(address, cx);
    });
  }

  reset(address) {
    const gen = (this.replies[address]?.gen ?? 0) + 1;
    this.replies[address] = { gen, loading: false, list: [] };
    return gen;
  }

  // Reuses the last replies when the screen did not change, unless forced by Refresh
  predict(address, cx, force = false) {
    const gen = this.reset(address);
    this.replies[address].loading = true;
    cx.spawn(async (cx) => {
      let list = [];
      try {
        const read = await hc(["read", address, "--lines", "200", "--json"]);
        const screen = JSON.parse(read.stdout).text.slice(-SCREEN_CHARS);
        const prev = this.seen[address];
        if (!force && prev?.screen === screen) {
          list = prev.list;
        } else {
          const prompt = INSTRUCTIONS + screen + "\n</screen>";
          const program = agents().find((a) => a.address === address)?.program?.name;
          const predictor = PREDICTORS[program] ?? PREDICTORS[DEFAULT];
          const args = ["-c", SHELL, "sh", prompt, ...predictor];
          const out = await exec("sh", args, { cwd: home(), timeout: 60000 });
          if (out.code === 0) {
            list = parse(out.stdout);
            this.seen[address] = { screen, list };
          } else console.log(`suggested-replies: ${predictor[0]} exited ${out.code}: ${out.stderr.trim()}`);
        }
      } catch (e) {
        console.log(`suggested-replies: ${e}`);
      }
      if (this.replies[address]?.gen !== gen) return;
      this.replies[address] = { gen, loading: false, list };
      cx.notify();
    });
  }

  send(address, text, cx) {
    this.reset(address);
    cx.notify();
    run("pane.focus", { terminal: address });
    cx.spawn(async () => {
      const r = await hc(["send", address, text]);
      if (r.code !== 0) {
        notify({ title: "Reply not sent", body: (r.stderr || r.stdout).trim(), level: "error" });
      }
    });
  }

  key(e, a, r, cx) {
    if (!a) return;
    const n = Number(e.key);
    if (n >= 1 && n <= (r?.list.length ?? 0)) this.send(a.address, r.list[n - 1], cx);
    else if (e.key === "r" && READY.has(a.status)) this.predict(a.address, cx, true);
    else if (e.key === "escape") run("pane.focus", { terminal: a.address });
    cx.notify();
  }

  render(cx) {
    const t = theme();
    const tab = this.tab();
    if (!checking()) this.watch(tab, cx);
    const a = this.agent(tab);
    if (a && READY.has(a.status) && !this.replies[a.address] && !checking()) this.predict(a.address, cx);
    const r = a ? this.replies[a.address] : null;
    const ready = a && READY.has(a.status);

    const note = (text, spin) => h_flex().gap(8).items_center().text_color(t.muted)
      .when(spin, (el) => el.child(div().text_color(t.dim).frames(SPINNER, 90)))
      .child(text);

    let body;
    if (!a) body = note("No agent in this tab");
    else if (a.status === "working") body = note("Waiting for the agent to finish", true);
    else if (a.status === "blocked") body = note("The agent is waiting on a prompt");
    else if (r?.loading) body = note("Predicting replies", true);
    else if (!r?.list.length) body = note("No suggestions");
    else body = v_flex().gap(10).children(r.list.map((text, i) =>
      h_flex().gap(10).items_center()
        .child(div().w(12).flex_shrink_0().text_color(t.dim).text_size(12).child(String(i + 1)))
        .child(div().id(`reply-${i}`).min_w(0).px(12).py(5).rounded(16).border(1).border_color(t.input)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.send(a.address, text, cx))
          .child(text))));

    return v_flex().id("root").size_full().track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, a, r, cx))
      .bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().px(16).pt(14).pb(12).gap(8).items_center()
        .child(div().font_semibold().flex_shrink_0().child("Replies"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(a ? a.title || a.program?.name || "" : ""))
        .when(Boolean(ready), (el) => el.child(div().id("refresh").flex_shrink_0().px(8).py(2).rounded(6)
          .text_color(t.muted).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.predict(a.address, cx, true))
          .child("Refresh"))))
      .child(v_flex().id("body").flex_1().min_h(0).px(16).overflow_y_scrollbar().child(body))
      .when(Boolean(r?.list.length && ready), (el) => el.child(div().px(16).py(10).text_size(12).text_color(t.dim)
        .child("Press 1 to 3 to send, R to refresh, Esc to go back to the agent")));
  }
}
