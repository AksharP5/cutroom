import { CaretRight } from "@phosphor-icons/react";

/** An agent's own output about a failure, closed until someone wants it. */
export function FailureDetail({ detail }: { detail?: string }) {
  if (!detail) return null;
  return (
    <div className="chat-tools">
      <details className="chat-tool">
        <summary>
          <CaretRight className="chat-tool-caret" size={10} weight="bold" />
          Details
        </summary>
        <pre>{detail}</pre>
      </details>
    </div>
  );
}
