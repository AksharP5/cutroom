/**
 * Where content may sit on the frame, as a percent of the frame's width or height in from each
 * edge: action-safe for everything visible, title-safe for captions and key content.
 * The same insets apply to wide and vertical frames.
 */
export const SAFE_INSET = { action: 5, title: 10 } as const;

/**
 * Where caption lines sit: the title-safe box's sides, and its bottom on a wide frame. A
 * vertical frame lifts them higher to clear the app controls drawn over the lower part.
 */
export const captionInset = (frame: { width: number; height: number }) => ({
  side: SAFE_INSET.title,
  bottom: frame.width >= frame.height ? SAFE_INSET.title : 28,
});

/**
 * How far up lower-third titles rest. A wide or square frame puts them above the captions
 * (title-safe, two 7% caption lines, which is as high as captions reach there, and a 3% gap), so
 * a title never covers captions. A vertical frame lifts its captions higher instead, so its lower
 * thirds keep to title-safe.
 */
export const LOWER_THIRD_INSET = {
  wide: 27,
  vertical: SAFE_INSET.title,
} as const;
