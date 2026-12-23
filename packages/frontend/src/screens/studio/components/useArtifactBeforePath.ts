import { useEffect, useState, type RefObject } from "react";
import { isExcludedFromSpaceHistoryPath } from "../../../conversations/conversationMessageUtils";
import { isArtifactPath } from "../../../workspace/artifactPath";
import type { SavedArtifactReview } from "./savedArtifactReview";

// Key consumers by review.key. A new copy has no previous path until its
// provider verifies one. History is already in view, chat waits for the card.
export function useArtifactBeforePath(candidate: SavedArtifactReview | null, cardRef?: RefObject<HTMLElement | null>) {
  const [review] = useState(candidate);
  const [beforePath, setBeforePath] = useState(() => {
    if (!review) return null;
    if (!review.created) return review.scope.group.primaryPath;
    return review.provider.findBeforePath ? undefined : null;
  });
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const find = review?.provider.findBeforePath;
    if (!review?.created || !find) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const discover = async () => {
      if (signal.aborted) return;
      if (cardRef) timer = setTimeout(() => setChecking(true), 500);
      let verified: string | null = null;
      try {
        const path = await find({ ...review.scope, signal });
        if (path && isArtifactPath(path) && !isExcludedFromSpaceHistoryPath(path)) verified = path;
      } catch {
        // Unverified ancestry still permits opening the saved output.
      } finally {
        clearTimeout(timer);
        if (!signal.aborted) {
          setBeforePath(verified);
          setChecking(false);
        }
      }
    };
    const observer = !cardRef || typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer?.disconnect();
        void discover();
      }
    });
    if (observer && cardRef?.current) observer.observe(cardRef.current);
    else void discover();
    return () => { observer?.disconnect(); clearTimeout(timer); controller.abort(); };
  }, [cardRef, review]);

  return { beforePath, checking };
}
