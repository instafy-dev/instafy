// CSS masking still exposes the value to accessibility clients. Keep the
// native secure field and ask password managers to ignore these non-login keys.
export function secretInputProps(visible = false) {
  return {
    type: visible ? "text" : "password",
    autoComplete: "off",
    autoCapitalize: "none",
    autoCorrect: "off",
    spellCheck: false,
    "data-1p-ignore": "true",
    "data-lpignore": "true",
    "data-bwignore": "true",
  };
}
