/** The WebSocket close code for a project or chat that is not there, so the tab stops asking. */
export const STREAM_GONE = 4404;
export const RECONNECT_MS = 3_000;
/** A brief disconnect leaves the old preview available for the returning editor. */
export const PREVIEW_GRACE_MS = 3 * RECONNECT_MS;
