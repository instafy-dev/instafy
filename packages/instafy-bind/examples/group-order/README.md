# Lunch club

Try the same shared lunch page in two browser windows. Each seat is a shared label anyone with the link may edit. The demo has no account, restaurant service or checkout.

From the binder package, run these commands against a disposable copy so the test leaves the example unchanged.

```sh
dir="$(mktemp -d)"
cp -R examples/group-order/. "$dir"
node bin/instafy-bind.mjs actions "$dir"
node bin/instafy-bind.mjs serve "$dir"
```

Open the printed viewer link twice. Pick a bowl in each window and check that both lists update. **Request approval** sends a copy of the list to the owner's terminal. Review the displayed items, then enter `n <job>` to decline or `y <job>` to approve. Change a seat while a request waits. An approval preserves the original list. Closing and reopening the page shows the current choices and the last approved copy.

The first form is empty. The binder reads the `choose` schema in [bound.json](bound.json) and supplies labels, choices and a submit button. The second form has its own controls. Both use the same [local handler](handlers/menu.mjs). To try the JavaScript interface from the running page, use the same action and parameter types.

```js
instafyBind.intent("choose", { seat: 3, bowl: "Ginger tofu", lime: true });
```

The sample persists seat labels, choices and approved copies in site records. Keep private participant data out of those records. The binder verifies that a viewer holds the link. It cannot verify who picked a seat. A real purchase would require a separately authorized connector and confirmation in trusted UI.
