// SPDX-License-Identifier: AGPL-3.0-only
// Only loaded by pages with form[data-instafy-action]. The binder validates
// every request. These controls are a convenience, never an authorization.
function scalar(field) {
  return ["string", "boolean", "integer", "number"].includes(field?.type);
}

function control(key, field, required) {
  const title = field.title || key.replace(/_/g, " ");
  const label = document.createElement("label");
  const input = document.createElement(field.enum ? "select" : "input");
  input.name = key;
  if (field.enum) {
    if (!required || field.default === undefined) input.add(new Option("Choose…", ""));
    for (const value of field.enum) input.add(new Option(String(value), String(value)));
  } else if (field.type === "boolean") {
    input.type = "checkbox";
    input.checked = field.default === true;
  } else if (field.type === "string") {
    input.type = field.format === "date" ? "date" : field.format === "uri" ? "url" : "text";
    if (field.minLength != null) input.minLength = field.minLength;
    if (field.maxLength != null) input.maxLength = field.maxLength;
  } else {
    input.type = "number";
    input.step = field.type === "integer" ? "1" : "any";
    if (field.minimum != null) input.min = field.minimum;
    if (field.maximum != null) input.max = field.maximum;
  }
  // A required boolean means include the answer, even when it is false.
  input.required = required && input.type !== "checkbox";
  if (field.default != null && input.type !== "checkbox") input.value = String(field.default);
  label.append(title, input);
  if (field.description) {
    const hint = document.createElement("small");
    hint.textContent = field.description;
    label.append(hint);
  }
  return label;
}

function render(form, def, slots, submit) {
  const { properties = {}, required = [] } = def.params;
  const fields = Object.entries(properties).filter(([, field]) => !Object.hasOwn(field, "const"));
  if (slots.length) {
    // Authors can replace a generated control without changing the action.
    const supplied = new Set([...form.elements].map(el => el.name).filter(Boolean));
    for (const slot of slots) {
      const key = slot.dataset.instafyField;
      if (slot.childElementCount || slot.textContent.trim() || supplied.has(key)) continue;
      const field = fields.find(([name]) => name === key)?.[1];
      if (!scalar(field)) return `Cannot generate a control for "${key}". Check the action schema.`;
      slot.append(control(key, field, required.includes(key)));
      supplied.add(key);
    }
    return;
  }
  if (fields.some(([, field]) => !scalar(field))) return "Use the JavaScript client for complex fields.";
  submit.type = "submit";
  submit.textContent = def.label || def.name;
  form.prepend(...fields.map(([key, field]) => control(key, field, required.includes(key))), submit);
}

// Numeric controls and submit buttons are strings in FormData. Convert only
// fields declared by this intent. Never forward another form's data or files.
export function formParams(schema, data, checkboxes) {
  const params = Object.create(null);
  for (const [key, field] of Object.entries(schema.properties || {})) {
    if (Object.hasOwn(field, "const")) {
      params[key] = field.const;
      continue;
    }
    const values = data.getAll(key);
    if (field.type === "boolean" && checkboxes.has(key)) {
      params[key] = data.has(key);
      continue;
    }
    if (!values.length) continue;
    if (values.length > 1 || values.some(value => typeof value !== "string") || !scalar(field)) {
      throw new Error("Use the JavaScript client for complex fields.");
    }
    const value = values[0];
    if (value == null || value === "") continue;
    if (field.type === "boolean") {
      if (value !== "true" && value !== "false") throw new Error("Choose true or false.");
      params[key] = value === "true";
    } else if (field.type === "string") params[key] = value;
    else {
      if (!value.trim() || !Number.isFinite(Number(value))) throw new Error("Enter a number.");
      params[key] = Number(value);
    }
  }
  return params;
}

export function mount(form, bind, definition) {
  const status = form.querySelector("[data-instafy-status]") || document.createElement("output");
  const report = text => { status.textContent = text; };
  const slots = form.querySelectorAll("[data-instafy-field]");
  let generate = !form.children.length || slots.length > 0;
  // Only manage the button we create. Page-owned buttons can have their own
  // constraints or choose a different action on the same form.
  const submit = generate && !slots.length ? document.createElement("button") : null;
  let busy = false, savedStatus, invalid;
  status.setAttribute("role", "status");
  if (!status.parentNode) form.append(status);

  // The host can offer Ask Octo after the page is already interactive.
  // Refresh availability without replacing user input or a pending result.
  function refresh() {
    const def = definition();
    if (busy) return;
    if (generate && def?.params) {
      invalid = render(form, def, slots, submit);
      generate = false;
    }
    const reason = invalid || (def?.params ? def.disabled : "This action is unavailable here.");
    if (submit) submit.disabled = !!reason;
    if (reason) {
      savedStatus ??= status.textContent;
      report(reason);
    } else if (savedStatus != null) {
      report(savedStatus);
      savedStatus = undefined;
    }
  }
  function finish(text) {
    busy = false;
    form.removeAttribute("aria-busy");
    report(text);
    if (submit) refresh(); // Host permissions may have changed while sending.
  }
  refresh();
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (busy || invalid) return;
    const current = definition(event.submitter?.dataset.instafyAction);
    if (!current?.params || current.disabled) return report(current?.disabled || "This action is unavailable here.");
    savedStatus = undefined;
    const checks = new Set([...form.elements]
      .filter(el => el.matches('input[type="checkbox"][name]:enabled')).map(el => el.name));
    try {
      const params = formParams(current.params, new FormData(form, event.submitter), checks);
      busy = true;
      if (submit) submit.disabled = true;
      form.setAttribute("aria-busy", "true");
      report("Sending…");
      bind.intent(current.name, params, {
        ref: params.ref, ui: "form",
        onStatus(message) {
          if (message.type === "ack" && message.status !== "rejected") {
            if (message.status === "needs_confirm") report("Waiting for confirmation…");
            return;
          }
          if (message.type === "progress") return report(message.progress?.message || "Working…");
          if (message.type === "results") return;
          finish(message.error?.message || message.reason || message.summary || (message.type === "done" ? "Done" : "Not sent."));
        },
      });
    } catch (error) {
      finish(error.message);
    }
  });
  return refresh;
}
