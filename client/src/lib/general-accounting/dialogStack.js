// Which General Accounting dialog an Esc closes (review of Task 2, 2026-11-21). Every open GaDialog is on one stack, in the order it
// opened, and Esc goes to the one on top and to that one only: a dialog opened over another (the create form over the list of
// ledgers) never takes the one beneath with it, and a dialog on top that will not close now (a busy one) keeps the Esc rather than
// letting it fall through to the one under it. A dialog leaves the stack when it closes or unmounts, in whatever order that happens;
// opened again while it is still on the stack, it keeps its place.
//
//   const dialogs = gaDialogStack();
//   const me = { close: () => onClose() };
//   dialogs.open(me);          when it opens
//   dialogs.escape();          an Esc: calls the top one's close; false when none is open
//   dialogs.shut(me);          when it closes or unmounts
//
// PURE: no React, no DOM (shell/GaDialog.jsx keeps the one stack and the one Esc listener), so the server's tests import it by path.
// Client code rules: no Object.hasOwn, no .at().
export function gaDialogStack() {
  let open = [];
  const top = () => (open.length ? open[open.length - 1] : null);
  return {
    open(dialog) { if (dialog && !open.includes(dialog)) open = [...open, dialog]; },
    shut(dialog) { open = open.filter(d => d !== dialog); },
    top,
    escape() {
      const dialog = top();
      if (!dialog) return false;
      dialog.close();
      return true;
    },
  };
}
