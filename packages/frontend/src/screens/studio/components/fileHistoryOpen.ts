import { createContext } from "react";

// A comparison belongs to the viewer that opened it, even when the dialog
// is rendered through a portal.
export const FileHistoryOpenContext = createContext<((open: boolean) => void) | undefined>(undefined);
