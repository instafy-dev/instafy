import { useCallback, useEffect, useReducer, useRef, type RefObject } from "react";
import type { OnMount } from "@monaco-editor/react";
import type { CodeFile } from "../../../types";
import { isFileBufferDirty } from "./filesVersioning";

type Editor = Parameters<OnMount>[0];
type EditorContainer = HTMLElement & { __studioEditorInstance?: Editor };

function connectedEditor(container: EditorContainer | null, path: string) {
  return container?.isConnected && container.dataset.studioEditorPath === path
    ? container.__studioEditorInstance : undefined;
}

/** Call just before dispatching a clean, in-place update to an open file. */
export function useLiveEditorView(
  editorContainerRef: RefObject<HTMLElement | null>,
  activeFile: CodeFile | null,
  workspaceOwnerKey?: string | null,
): (path: string, nextText: string) => void {
  const pending = useRef<{
    file: CodeFile;
    owner: typeof workspaceOwnerKey;
    editor: Editor;
    model: NonNullable<ReturnType<Editor["getModel"]>>;
    view: NonNullable<ReturnType<Editor["saveViewState"]>>;
    nextText: string;
  } | null>(null);
  // Batch with the workspace update. Even a rejected reducer update must
  // consume the snapshot so a later visit to the same text can't use it.
  const [, checkNextRender] = useReducer(n => n + 1, 0);

  // The child Monaco wrapper replaces the full range in a passive effect.
  // Its parent's passive effect runs afterwards, without taking focus.
  useEffect(() => {
    const saved = pending.current;
    pending.current = null;
    if (!saved || !activeFile || saved.owner !== workspaceOwnerKey ||
        activeFile.id !== saved.file.id || activeFile.path !== saved.file.path ||
        activeFile.originId !== saved.file.originId || isFileBufferDirty(activeFile) ||
        activeFile.modified !== saved.nextText) return;
    const editor = connectedEditor(editorContainerRef.current, activeFile.path);
    if (editor === saved.editor && editor.getModel() === saved.model && editor.getValue() === saved.nextText) {
      editor.restoreViewState(saved.view);
    }
  });

  return useCallback((path, nextText) => {
    pending.current = null;
    if (!activeFile || activeFile.path !== path || isFileBufferDirty(activeFile) || activeFile.modified === nextText) return;
    const editor = connectedEditor(editorContainerRef.current, path);
    const model = editor?.getModel?.();
    if (!editor || !model || editor.getValue() !== activeFile.modified) return;
    const view = editor.saveViewState();
    if (!view) return;
    pending.current = { file: activeFile, owner: workspaceOwnerKey, editor, model, view, nextText };
    checkNextRender();
  }, [activeFile, editorContainerRef, workspaceOwnerKey]);
}
