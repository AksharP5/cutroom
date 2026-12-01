import { FolderOpen, Plus } from "@phosphor-icons/react";
import { Logo } from "./Logo";

export function EmptyState({
  onCreate,
  onImport,
}: {
  onCreate: () => void;
  onImport: () => void;
}) {
  return (
    <section className="welcome">
      <h1>
        <Logo />
      </h1>
      <div className="welcome-actions">
        <button className="primary-button" onClick={onCreate}>
          <Plus />
          New project
        </button>
        <button className="secondary-button" onClick={onImport}>
          <FolderOpen />
          Open folder
        </button>
      </div>
    </section>
  );
}
