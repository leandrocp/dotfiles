// Asks for a branch, makes its worktree with `wt` in the focused tab's repo,
// and opens Claude Code there as a new tab of the shown space.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, focused, spaces, exec } from "herdr";

const AGENT = ["claude"];

export default class WtTab extends View {
  init(_props, cx) {
    const f = focused();
    const space = spaces().find((s) => s.id === f?.space) ?? spaces().find((s) => s.active);
    this.space = space?.id ?? null;
    this.on = space?.machine ?? null;
    this.cwd = f?.cwd ?? space?.folder ?? null;
    this.busy = false;
    this.error = null;
    this.text = "";
    this.input = InputState.new({ value: "" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  async switch(branch, create) {
    const args = ["-C", this.cwd, "switch", ...(create ? ["--create"] : []), branch, "--no-cd", "--format", "json"];
    return exec("wt", args, { on: this.on, timeout: 120000 });
  }

  submit(cx) {
    const branch = this.text.trim();
    if (!branch || this.busy) return;
    if (!this.cwd) { this.error = "The focused tab has no folder."; cx.notify(); return; }
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let r = await this.switch(branch, false);
        if (r.code !== 0 && /No branch named/.test(r.stderr)) r = await this.switch(branch, true);
        let path = null;
        try { path = JSON.parse(r.stdout).path; } catch {}
        if (!path) {
          const why = r.stderr.split("\n").map((l) => l.replace(/^[✗↳○✓]\s*/, "").trim()).filter(Boolean)[0];
          throw new Error(why || `wt exited with code ${r.code}`);
        }
        closeOverlay(props().overlay);
        run("tab.new", { space: this.space, name: branch, folder: path, argv: AGENT });
      } catch (e) {
        this.busy = false;
        this.error = String(e?.message ?? e).replace(/^`herdr\.exec`: /, "");
        cx.notify();
      }
    });
  }

  key(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
  }

  render() {
    const t = theme();
    const label = (text) => div().pt(14).pb(7).text_size(11.5).text_color(t.dim).child(text);
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .when(this.busy, (el) => el.opacity(0.6))
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("wt-tab").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("New worktree tab"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(4).text_size(11.5).text_color(t.dim).truncate().child(`Repo: ${this.cwd ?? "none"}`))
      .child(label("Branch (new or existing)"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background)
        .text_size(12.8).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().pt(8).text_size(11.5).text_color(t.ansi1).child(this.error)))
      .child(h_flex().pt(18).gap(8).justify_end()
        .child(button("wt-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("wt-go", this.busy ? "Creating…" : "Create", true, (_e, cx) => this.submit(cx))));
  }
}
