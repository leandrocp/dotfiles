// Opened by a key with `mod.open:inbox-toggle`. Closes the Inbox pane in the shown tab if there is one,
// otherwise splits one to the right of the focused pane, then closes itself.
import { View, div } from "gpui-kit";
import { checking, closeOverlay, focused, panes, props, run } from "herdr";

export default class InboxToggle extends View {
  init() {
    if (checking()) return;
    const tab = focused()?.tab;
    const open = panes().filter((p) => p.tab === tab && p.mod === "inbox");
    if (open.length > 0) for (const p of open) run("pane.close", { pane: p.pane });
    else run("pane.split", { direction: "right", mod: "inbox" });
    closeOverlay(props().overlay);
  }

  render() {
    return div();
  }
}
