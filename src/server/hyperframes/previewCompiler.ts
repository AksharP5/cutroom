import { createProjectWorker } from "./projectWorker";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { normalizePageFonts } from "@hyperframes/core/fonts/embed";
import { PREVIEW_BUNDLE_OPTIONS } from "@hyperframes/studio-server";
import type { StudioApiAdapter } from "@hyperframes/studio-server";
import { mountedCaptions } from "../captions/mounted";
import { prepareFootagePreview, previewSourceTiming } from "./previewTiming";
import { previewTimingPolicy } from "./previewTimingPolicy";
import { previewDocument } from "./previewBridge";

type Options = NonNullable<Parameters<StudioApiAdapter["bundle"]>[1]>;
async function bundle(dir: string, options: Omit<Options, "onRead">) {
  const reads: string[] = [];
  try {
    const policy = previewTimingPolicy(dir);
    const html = await bundleToSingleHtml(dir, {
      ...PREVIEW_BUNDLE_OPTIONS,
      ...options,
      prepareEntry(document) {
        if (policy.contract()) prepareFootagePreview(document);
      },
      transformMount: mountedCaptions,
      normalizePageFonts,
      onRead(path) {
        reads.push(path);
        policy.read(path);
      },
    });
    return { reads, html, allowed: policy.contract() === "attributes" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    return { reads, error: { message, code } };
  }
}

const tasks = {
  bundle,
  document: previewDocument,
  timing: previewSourceTiming,
};
type Operations = typeof tasks;
type Operation = keyof Operations;
type Inputs<K extends Operation> = Parameters<Operations[K]>;
type Output<K extends Operation> = Awaited<ReturnType<Operations[K]>>;
export type PreviewRequest<K extends Operation = Operation> = {
  kind: K;
  args: Inputs<K>;
};

export function preparePreview<K extends Operation>({
  kind,
  args,
}: PreviewRequest<K>) {
  const operations: {
    [Name in Operation]: (
      ...values: Inputs<Name>
    ) => ReturnType<Operations[Name]>;
  } = tasks;
  return operations[kind](...args);
}

/** Keep the single-editor path local. Parsing a long page can stall other clients for hundreds of milliseconds. */
export function createPreviewCompiler() {
  const worker = createProjectWorker<PreviewRequest>(
    new URL("./previewWorker.ts", import.meta.url),
    "Preview",
  );
  function run<K extends Operation>(kind: K, ...args: Inputs<K>) {
    const request = { kind, args };
    if (!worker.started) return Promise.resolve(preparePreview(request));
    return worker.run(request) as Promise<Output<K>>;
  }
  return {
    warm: worker.warm,
    release: worker.release,
    close: worker.close,
    async bundle(dir: string, { onRead, ...options }: Options = {}) {
      const reply = await run("bundle", dir, options);
      for (const path of reply.reads) onRead?.(path);
      if (reply.error)
        throw Object.assign(new Error(reply.error.message), {
          code: reply.error.code,
        });
      return reply;
    },
    run,
  };
}
