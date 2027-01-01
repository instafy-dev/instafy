// The transcript clips both the speaker and the live reply. Wake slightly
// before either reaches the visible edge, including on a reverse swipe.
export function observeChatMotion(node: Element, setOutside: (outside: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") return;
  let connected = true;
  const observer = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    // An intersecting zero-size box can grow without crossing a threshold.
    if (connected && entry) setOutside(!entry.isIntersecting);
  }, {
    root: node.closest(".chat-transcript-scroll"),
    rootMargin: "100px 0px",
  });
  observer.observe(node);
  return () => {
    connected = false;
    observer.disconnect();
  };
}
