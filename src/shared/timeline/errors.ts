export const timelineErrorCodes = [
  "not_found",
  "locked",
  "overlap",
  "out_of_bounds",
  "nothing_to_split",
  "duplicate_id",
  "track_kind",
  "unsupported",
] as const;
export type TimelineErrorCode = (typeof timelineErrorCodes)[number];

/** A refusal's code: the edit was declined as asked, not broken. */
export const isTimelineErrorCode = (code?: string): code is TimelineErrorCode =>
  (timelineErrorCodes as readonly (string | undefined)[]).includes(code);

/**
 * `removes_clips`: a ripple would take a whole clip off that it was not asked to remove; add them.
 * `long_selected`: long clips it was asked to remove, such as a bed sent with a shot, are why;
 * drop them.
 */
export type TimelineErrorReason =
  "locked" | "min_duration" | "removes_clips" | "long_selected";

// Plain fields rather than parameter properties: export's Node worker strips types only.
export class TimelineError extends Error {
  readonly code: TimelineErrorCode;
  /** Index of the failing command within its batch. */
  readonly command?: number;
  /** Track index that refused the edit, when a lock or neighbour stopped it. */
  readonly track?: number;
  /** Specific cause when `code` stays broader (for instance a locked linked track during a ripple). */
  readonly reason?: TimelineErrorReason;
  /** Specific clip ids that refused the edit; an empty array marks a targetless refusal. */
  readonly clipIds?: readonly string[];

  constructor(
    code: TimelineErrorCode,
    message: string,
    command?: number,
    track?: number,
    reason?: TimelineErrorReason,
    clipIds?: readonly string[],
  ) {
    super(message);
    this.name = "TimelineError";
    this.code = code;
    this.command = command;
    this.track = track;
    this.reason = reason;
    this.clipIds = clipIds;
  }
}
