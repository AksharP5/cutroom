import { useState } from "react";
import { CaretDown, X } from "@phosphor-icons/react";
import { create } from "zustand";
import { WebMediaSchema } from "../../shared/webMedia";
import type { WebMedia } from "../../shared/webMedia";
import { api, json, subscribeProjectEvents } from "../api";
import { showToast } from "../workspace";
import { formatBytes } from "./RendersList";
import "./web-media.css";

const RESCAN_MS = 300;
const PROGRESS_MS = 400;

const useWebMedia = create<{
  projectId: string | null;
  web: WebMedia | null;
  hidden: string | null;
}>(() => ({ projectId: null, web: null, hidden: null }));

const path = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}/media/web`;

const listKey = (web: WebMedia) => web.files.map(({ url }) => url).join("\n");

let refresh = (_projectId: string) => {};

export function watchWebMedia(projectId: string, signal: AbortSignal) {
  useWebMedia.setState({ projectId, web: null, hidden: null });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = 0;
  const load = async () => {
    const read = ++latest;
    const web = await api(path(projectId), WebMediaSchema, { signal }).catch(
      () => null,
    );
    if (signal.aborted || read !== latest) return;
    if (web) useWebMedia.setState({ web });
    if ((web ?? useWebMedia.getState().web)?.download) schedule(PROGRESS_MS);
  };
  const schedule = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), delay);
  };
  refresh = (changed) => {
    if (changed === projectId) schedule(0);
  };
  schedule(0);
  const stopReady = subscribeProjectEvents(projectId, "ready", () =>
    schedule(0),
  );
  const stopEvents = subscribeProjectEvents(projectId, "message", (event) => {
    if (/"changed":"[^"]+\.(?:html?|css|svg|[cm]?[jt]sx?)"/i.test(event.data))
      schedule(RESCAN_MS);
  });
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    stopReady();
    stopEvents();
  });
}

const send = (projectId: string, init: RequestInit) =>
  api(path(projectId), WebMediaSchema, init)
    .then((web) => {
      if (useWebMedia.getState().projectId === projectId)
        useWebMedia.setState({ web });
    })
    .catch((error: unknown) =>
      showToast(error instanceof Error ? error.message : String(error)),
    )
    .finally(() => refresh(projectId));

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

export function WebMediaBar({ projectId }: { projectId: string }) {
  const { web, hidden, projectId: watched } = useWebMedia();
  const [open, setOpen] = useState(false);
  if (!web || watched !== projectId) return null;
  const { download } = web;
  if (download)
    return (
      <section className="web-media" aria-label="Files from the web">
        <div className="web-media-row">
          <p role="status">
            Downloading {Math.min(download.done + 1, download.total)} of{" "}
            {download.total}
            <span>{formatBytes(download.bytes)}</span>
          </p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => void send(projectId, json("DELETE"))}
          >
            Cancel
          </button>
        </div>
      </section>
    );
  if (!web.files.length || hidden === listKey(web)) return null;
  const wanted = web.files.filter(({ blocked }) => !blocked);
  const failed = wanted.filter(({ problem }) => problem);
  const retry = wanted.length > 0 && failed.length === wanted.length;
  const sites = [...new Set(wanted.map(({ url }) => new URL(url).host))];
  const count = web.files.length;
  const only = web.files.length === 1 ? web.files[0]!.problem : undefined;
  return (
    <section className="web-media" aria-label="Files from the web">
      <div className="web-media-row">
        <p role="status">
          {retry || !wanted.length
            ? `${files(count)} from the web couldn't be downloaded`
            : `${files(count)} from the web ${count === 1 ? "is" : "are"} missing from the preview`}
          <span>
            {(web.error ?? (!open && only)) ||
              sites.slice(0, 2).join(", ") +
                (sites.length > 2 ? ` and ${sites.length - 2} more` : "")}
          </span>
          {wanted.some(({ inScript }) => inScript) && (
            <span>
              Download also updates addresses in the project's scripts.
            </span>
          )}
        </p>
        <button
          type="button"
          className="text-button quiet"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          Details
          <CaretDown size={9} weight="bold" aria-hidden />
        </button>
        {wanted.length > 0 && (
          <button
            type="button"
            className="primary-button"
            onClick={() =>
              void send(
                projectId,
                json("POST", { urls: wanted.map(({ url }) => url) }),
              )
            }
          >
            {retry ? "Try again" : "Download"}
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          aria-label="Hide"
          onClick={() => useWebMedia.setState({ hidden: listKey(web) })}
        >
          <X size={12} aria-hidden />
        </button>
      </div>
      {open && (
        <ul className="web-media-files">
          {web.files.map(({ url, problem }) => (
            <li key={url}>
              <span>{url}</span>
              {problem && <small>{problem}</small>}
            </li>
          ))}
          {web.scripts.map((url) => (
            <li key={url}>
              <span>{url}</span>
              <small>Scripts from the web stay blocked in the preview.</small>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
