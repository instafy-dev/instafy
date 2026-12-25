import { lazy, useCallback, useState, type ComponentType, type LazyExoticComponent } from "react";
import type { EditorProps } from "@monaco-editor/react";
import { Button } from "../../../components/Button";
import { LazyBoundary } from "../../../components/LazyBoundary";

type EditorComponent = ComponentType<EditorProps>;

/** Fetch the editor with the first file that opens, and keep a failed download inside the file view. */
export function createCodeEditor(load: () => Promise<{ default: EditorComponent }>) {
  // Every file shares one download. A failed one is not kept, so Retry and the next file fetch again.
  const fetchEditor = (): LazyExoticComponent<EditorComponent> => lazy(() => load().catch((error: unknown) => {
    sharedEditor = fetchEditor();
    throw error;
  }));
  let sharedEditor = fetchEditor();

  return function CodeEditor(props: EditorProps) {
    const [Editor, setEditor] = useState(() => sharedEditor);
    const [attempt, setAttempt] = useState(0);
    const retry = useCallback(() => {
      setEditor(() => sharedEditor);
      setAttempt((current) => current + 1);
    }, []);

    return (
      <LazyBoundary key={attempt} loading={props.loading} error={
        <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center" data-testid="code-editor-load-error">
          <p role="alert" className="text-sm text-slate-600 dark:text-slate-400">
            {/* Many browsers remember a failed script until the page reloads. There, no Retry can help. */}
            {attempt === 0 ? "Couldn’t load the editor. Check your connection and try again."
              : "Still couldn’t load the editor. Check your connection, then reload the app."}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" size="sm" onPress={retry}>Retry</Button>
            <Button variant="ghost" size="sm" onPress={() => window.location.reload()}>Reload app</Button>
          </div>
        </div>
      }>
        <Editor {...props} />
      </LazyBoundary>
    );
  };
}

export const CodeEditor = createCodeEditor(() => import("./monacoEditor"));
