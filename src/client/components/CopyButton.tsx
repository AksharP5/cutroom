import { useEffect, useRef, useState } from "react";

/** A button that copies its text and says so in place. */
export function CopyButton({
  text,
  label,
  className,
  ...labelled
}: {
  text: string;
  label: string;
  className: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}) {
  const [copied, setCopied] = useState(false);
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  return (
    <button
      type="button"
      className={className}
      {...labelled}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          clearTimeout(reset.current);
          setCopied(true);
          reset.current = setTimeout(() => setCopied(false), 1000);
        })
      }
    >
      <span className="copy-label">
        <span aria-hidden={copied || undefined}>{label}</span>
        <span aria-hidden={!copied || undefined}>Copied</span>
      </span>
    </button>
  );
}
