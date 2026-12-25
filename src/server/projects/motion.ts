import { Hono } from "hono";
import { z } from "zod";
import { parseHTML } from "linkedom";
import type { Expression } from "acorn";
import { isTweenConfigKey } from "@hyperframes/parsers/gsap-constants";
import { addAnimationToScript } from "@hyperframes/parsers/gsap-writer-acorn";
import { fileContentVersion } from "@hyperframes/studio-server";
import { HttpError } from "../../shared/errors";
import { AGENT_HEADER } from "../../shared/review";
import { MotionReadSchema, MotionWriteSchema } from "../../shared/motion";
import type {
  MotionAddFade,
  MotionSnapshot,
  MotionUpdate,
} from "../../shared/motion";
import { clipEnd, frameTime } from "../../shared/timeline/apply";
import {
  emptyTimelineSettings,
  isAudioKind,
} from "../../shared/timeline/schema";
import type { Clip, TimelineSettings } from "../../shared/timeline/schema";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import {
  compositionScope,
  parseComposition,
  scopeElements,
} from "../timeline/composition";
import { projectMutationGuard } from "./authorization";
import { lockedCompositionTracks } from "./lockedCompositionTracks";
import {
  fields,
  numberValue,
  readMotionScript,
  simpleTimelineOptions,
  stringValue,
} from "./motionScript";
import type { MotionScript, MotionTween } from "./motionScript";
import { projectWritePath, resolveProjectPath } from "./path";
import { historyWho, parseInput } from "./routes";
import { readSource } from "./store";
import type { ProjectStore } from "./store";
import type { ReviewService } from "./review";

const FADE_SOURCE_ONLY =
  "Only direct literal calls on one top-level GSAP timeline can take a new fade. Use Source.";
const NO_FADE_CLIP = "Select a clip to add a fade.";
const FADE_FILE_LINK =
  "Open the original scene file to add a fade. This path is a file link.";

type Entry = { script: MotionScript; tween: MotionTween };

function tweenFields({ method, args }: MotionTween) {
  const vars = fields(args[method === "fromTo" ? 2 : 1]);
  return {
    from:
      method === "fromTo"
        ? fields(args[1])
        : method === "from"
          ? vars
          : new Map<string, Expression>(),
    to: method === "from" ? new Map<string, Expression>() : vars,
    vars,
    position: args[method === "fromTo" ? 3 : 2],
  };
}

function fieldsReason(tween: MotionTween) {
  const props = tweenFields(tween);
  if (!props.from || !props.to || !props.vars)
    return "Spread, computed, duplicate or indirect vars stay in Source.";
  if (props.vars.has("keyframes") || props.vars.has("motionPath"))
    return "Keyframe and path tweens stay in Source.";
  return null;
}

/** What a part is called in a list: its own words when it has a few, otherwise its id or class. */
function partName(elements: readonly Element[], selector: string) {
  const words = elements.map((element) =>
    [...element.childNodes].some(
      (node) => node.nodeType === 3 && node.textContent?.trim(),
    )
      ? element.textContent.replace(/\s+/g, " ").trim()
      : "",
  );
  const text = words.join(", ");
  if (words.length && words.every(Boolean) && text.length <= 60) return text;
  const ids = selector.split(",").map((part) => {
    const last = part.trim().split(/\s+/).at(-1)!;
    return (/#([\w-]+)/.exec(last) ?? /\.([\w-]+)/.exec(last))?.[1];
  });
  return ids.every((id) => id !== undefined) ? ids.join(", ") : selector;
}

/** Source and identities come from this one read. Templates use the timeline projection's scope. */
function inspect(
  content: string,
  version: string,
  composition: string,
  clipId: string | undefined,
  settings: TimelineSettings,
  sourceLocks: ReadonlySet<number>,
) {
  const projection = parseComposition(content, settings, {
    scope: compositionScope(composition),
  });
  const element =
    clipId === undefined ? undefined : projection.elements.get(clipId);
  const clip = projection.timeline.clips.find((clip) => clip.id === clipId);
  if (clipId !== undefined && (!element || !clip))
    throw new HttpError(404, `No clip ${clipId} in ${composition}.`);
  const all = scopeElements(projection.roots, projection.scope);
  const lockedTracks = new Set(sourceLocks);
  for (const track of projection.timeline.tracks)
    if (track.locked) lockedTracks.add(track.index);
  const lockedElements = projection.timeline.clips
    .filter((clip) => lockedTracks.has(clip.track))
    .map((clip) => projection.elements.get(clip.id)!)
    .toSorted((a, b) => a.openEnd - b.openEnd);
  // Tag parser-located owners only in the query copy. This maps even generated clip IDs to
  // their real DOM nodes, without writing IDs or markers into the composition source.
  const lockAttribute = `data-cutroom-motion-lock-${randomUUID()}`;
  let cursor = 0;
  const queryContent =
    lockedElements
      .map((owner) => {
        const at = owner.openEnd - (content[owner.openEnd - 2] === "/" ? 2 : 1);
        const before = content.slice(cursor, at);
        cursor = at;
        return `${before} ${lockAttribute}`;
      })
      .join("") + content.slice(cursor);
  const { document } = parseHTML(queryContent);
  const queryRoot =
    projection.scope === "sub-composition"
      ? (document.querySelector("template")?.content ?? document)
      : document;
  const selected = [...queryRoot.querySelectorAll("[id]")].filter(
    (node) => node.id === element?.attrs.id,
  );
  const clipIds = new Set(
    projection.timeline.clips.map(
      (clip) => projection.elements.get(clip.id)!.attrs.id,
    ),
  );
  const snapshot: Omit<MotionSnapshot, "fadeReason"> = {
    composition,
    clipId,
    version,
    reason: null,
    notices: [],
    animations: [],
  };
  if (element && (!element.attrs.id || selected.length !== 1))
    snapshot.reason =
      "Motion needs a unique authored element id in this composition. Use Source for this clip.";
  const targetCount = (selector: string) => {
    try {
      return queryRoot.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  };
  const scripts: MotionScript[] = [];
  for (const script of all.filter((node) => node.tag === "script")) {
    if (script.attrs.src) {
      snapshot.notices.push("External JavaScript stays in Source.");
      continue;
    }
    if (
      script.attrs.type &&
      !["text/javascript", "application/javascript", "module"].includes(
        script.attrs.type,
      )
    )
      continue;
    const end = projection.nodes[script.index]!.own.at(-1)?.[0];
    if (end === undefined || end < script.openEnd) continue;
    const code = content.slice(script.openEnd, end);
    if (!code.trim()) continue;
    const parsed = readMotionScript(code, script.openEnd, targetCount);
    if (!parsed) {
      snapshot.notices.push(
        "An inline script could not be inspected. Its motion stays in Source.",
      );
      snapshot.reason ??=
        "An inline script could not be inspected safely. Use Source.";
      continue;
    }
    scripts.push(parsed);
  }
  const rootId = projection.root.attrs["data-composition-id"]!;
  const usedElsewhere = (script: MotionScript, name: string) =>
    scripts.some((other) => other !== script && other.references.has(name));
  const pageReason = scripts.find((script) => script.pageReason)?.pageReason;
  const timelineStart = ({ timeline }: MotionTween) => {
    if (!timeline || timeline === "gsap") return { at: null, reason: null };
    const reason = timeline.startReason ?? pageReason ?? null;
    if (reason) return { at: null, reason };
    for (const id of timeline.registrations) {
      if (id === rootId) continue;
      const at = Number(
        [...queryRoot.querySelectorAll("[data-composition-id]")]
          .find((node) => node.getAttribute("data-composition-id") === id)
          ?.getAttribute("data-start") ?? 0,
      );
      if (at !== 0)
        return {
          at: Number.isFinite(at) ? at : null,
          reason: `Start stays in Source because the ${id} composition doesn't begin at 0.`,
        };
    }
    return { at: 0, reason: null };
  };
  const entries = new Map<string, Entry>();
  for (const script of scripts) {
    for (const tween of script.tweens) {
      const target = script.resolveTarget(tween, queryRoot, (name) =>
        usedElsewhere(script, name),
      );
      const targets = target.reason === null ? target.elements : [];
      // A call on an unknown object with an unknown target may not be an animation at all.
      if (target.reason !== null && !tween.timeline) continue;
      if (element && target.reason === null && !targets.includes(selected[0]!))
        continue;
      if (
        tween.timeline &&
        tween.timeline !== "gsap" &&
        tween.timeline.topLevel &&
        usedElsewhere(script, tween.timeline.name)
      )
        snapshot.reason ??=
          "Timeline references span multiple scripts. Edit this motion in Source.";
      const reason =
        tween.reason ??
        target.reason ??
        (targets.length
          ? null
          : "Nothing in this file matches this target. Use Source.") ??
        fieldsReason(tween) ??
        (targets.some((target) => target.closest(`[${lockAttribute}]`))
          ? "This motion targets a locked track."
          : null);
      const id = `${script.start}:${tween.id}`;
      const { method } = tween;
      const props = tweenFields(tween);
      const position = numberValue(props.position);
      const start = timelineStart(tween);
      const fixedStart = position === null ? null : start.reason;
      const selector =
        target.reason === null ? target.selector : "Unresolved target";
      const sourceOnly: string[] = [];
      const numeric = (values: Map<string, Expression> | null, side: string) =>
        Object.fromEntries(
          [...(values ?? [])].flatMap(([name, node]) => {
            const parsed = numberValue(node);
            const animated =
              !isTweenConfigKey(name) ||
              (side === "from" && method === "fromTo");
            if (parsed !== null && animated) return [[name, parsed]];
            sourceOnly.push(`${side}.${name}`);
            return [];
          }),
        );
      const from = numeric(props.from, "from");
      const to = numeric(props.to, "to");
      // Timing and ease have their own fields, not property controls.
      const sourceFields = sourceOnly.filter(
        (name) => !/^(from|to)\.(duration|ease)$/.test(name),
      );
      snapshot.animations.push({
        id,
        selector,
        name: partName(targets, selector),
        onClip: targets.some((node) => clipIds.has(node.id)),
        method,
        targets: targets.map((node) =>
          node.id ? `#${node.id}` : `${node.localName} (no id)`,
        ),
        reason,
        from,
        to,
        position: tween.timeline === "gsap" || fixedStart ? null : position,
        startReason: fixedStart,
        startsAt:
          tween.reason || start.at === null || tween.start === null
            ? null
            : start.at + tween.start,
        duration:
          method === "set" ? null : numberValue(props.vars?.get("duration")),
        ease: stringValue(props.vars?.get("ease")),
        sourceOnly: sourceFields,
      });
      entries.set(id, { script, tween });
    }
  }
  snapshot.notices = [...new Set(snapshot.notices)];
  const fadeScript = scripts.find((script) =>
    script.timelines.some(
      (timeline) =>
        timeline.plain &&
        !timeline.startReason &&
        !usedElsewhere(script, timeline.name) &&
        simpleTimelineOptions(timeline.root.arguments) &&
        timeline.registrations.length === 1 &&
        timeline.registrations[0] === rootId,
    ),
  );
  const elementId = element?.attrs.id;
  return {
    snapshot: {
      ...snapshot,
      fadeReason: clip ? fadeRestriction(clip, elementId) : NO_FADE_CLIP,
    },
    entries,
    projection,
    lockedTracks,
    clip,
    fadeScript,
    elementId,
  };

  function fadeRestriction(clip: Clip, elementId: string | undefined) {
    if (projection.scope !== "sub-composition")
      return "Add fades inside a scene so the motion moves with it.";
    if (snapshot.reason) return snapshot.reason;
    if (!fadeScript)
      return "Adding a fade needs a registered inline GSAP timeline with standard timing. Use Source.";
    if (!elementId || !/^[a-zA-Z_][\w-]*$/.test(elementId))
      return "Adding a fade needs an element id that can be used as a simple GSAP selector. Use Source.";
    if (lockedTracks.has(clip.track)) return "This clip is on a locked track.";
    if (isAudioKind(clip.kind) || clip.adjustment)
      return "Adding a fade needs a visual clip.";
    if (clip.title) return "Set a Cutroom title's fade in Title.";
    if (clip.keyframes?.opacity || snapshot.animations.length)
      return "This clip already has motion.";
    // A mounted scene can add IDs that do not exist in this file's DOM yet.
    if (
      all.some(
        (node) =>
          node !== projection.root &&
          (node.attrs["data-composition-id"] !== undefined ||
            node.attrs["data-composition-src"] !== undefined),
      )
    )
      return "Adding a fade to a scene with nested compositions stays in Source.";
    if (
      pageReason ||
      scripts.reduce((count, script) => count + script.timelineCalls, 0) !== 1
    )
      return FADE_SOURCE_ONLY;
    for (const tween of scripts.flatMap((script) => script.tweens)) {
      // The writer inserts after the last call it finds, so every call's place must be safe.
      if (
        tween.reason ||
        !tween.timeline ||
        (tween.timeline !== "gsap" && stringValue(tween.args[0]) === null) ||
        tween.path.some(
          ({ type }) =>
            ![
              "Program",
              "ExpressionStatement",
              "CallExpression",
              "MemberExpression",
            ].includes(type),
        )
      )
        return FADE_SOURCE_ONLY;
      const reason = fieldsReason(tween);
      if (reason) return reason;
      if (tween.timeline === "gsap") continue;
      const { position, vars } = tweenFields(tween);
      const start = numberValue(position);
      const delay = vars?.has("delay") ? numberValue(vars.get("delay")) : 0;
      // A negative child start moves GSAP's time zero.
      if (start === null || start < 0 || delay === null || delay < 0)
        return "Existing tweens need explicit, nonnegative start times and delays to add a fade. Use Source.";
    }
    return null;
  }
}

function addFade(
  content: string,
  inspected: ReturnType<typeof inspect>,
  input: MotionAddFade,
  settings: TimelineSettings,
) {
  const { snapshot, clip, projection, fadeScript, elementId, lockedTracks } =
    inspected;
  if (snapshot.fadeReason || !fadeScript || !elementId || !clip)
    throw new HttpError(
      422,
      snapshot.fadeReason ?? "No writable GSAP timeline was found.",
    );
  const remaining =
    Math.min(clipEnd(clip), projection.timeline.duration) - input.frame;
  if (input.frame < clip.start || remaining <= 0)
    throw new HttpError(422, "Move the playhead over the clip to add a fade.");
  const { fps } = projection.timeline;
  const position = frameTime(input.frame, fps);
  const duration = Math.min(0.5, frameTime(remaining, fps));
  const selector = `#${elementId}`;
  const { script } = addAnimationToScript(fadeScript.code, {
    method: "from",
    targetSelector: selector,
    position,
    duration,
    ease: "none",
    properties: { opacity: 0 },
    extras: { immediateRender: position === 0 },
  });
  const after =
    content.slice(0, fadeScript.start) +
    script +
    content.slice(fadeScript.start + fadeScript.code.length);
  const written = inspect(
    after,
    fileContentVersion(after),
    snapshot.composition,
    clip.id,
    settings,
    lockedTracks,
  );
  const [added] = written.snapshot.animations;
  const tween = added && written.entries.get(added.id)?.tween;
  const immediateRender =
    tween && tweenFields(tween).vars?.get("immediateRender");
  if (
    written.snapshot.reason ||
    written.snapshot.animations.length !== 1 ||
    !added ||
    added.reason ||
    added.method !== "from" ||
    added.selector !== selector ||
    added.from.opacity !== 0 ||
    added.targets.length !== 1 ||
    added.targets[0] !== selector ||
    added.position !== position ||
    added.duration !== duration ||
    added.ease !== "none" ||
    !tween ||
    tween.path.length !== 3 ||
    tween.path[1]?.type !== "ExpressionStatement" ||
    immediateRender?.type !== "Literal" ||
    immediateRender.value !== (position === 0)
  )
    throw new HttpError(
      422,
      "The GSAP writer could not add a direct fade on this clip. Use Source.",
    );
  return { after, snapshot: written.snapshot };
}

function changeSource(
  content: string,
  inspected: ReturnType<typeof inspect>,
  input: MotionUpdate,
) {
  const shown = inspected.snapshot.animations.find(
    (entry) => entry.id === input.animationId,
  );
  const found = inspected.entries.get(input.animationId);
  const reason = inspected.snapshot.reason ?? shown?.reason;
  if (reason) throw new HttpError(422, reason);
  if (!shown || !found)
    throw new HttpError(404, "That motion no longer exists. Inspect it again.");
  const { script, tween } = found;
  const props = tweenFields(tween);
  const change = input.change;
  let original;
  if (change.kind === "property") {
    if (!(change.name in shown[change.side]))
      throw new HttpError(
        422,
        "Only existing numeric motion properties are editable.",
      );
    original = props[change.side]?.get(change.name);
  } else {
    if (shown[change.kind] === null)
      throw new HttpError(
        422,
        (change.kind === "position" && shown.startReason) ||
          "This motion field is not an authored literal. Use Source.",
      );
    if (change.kind === "ease" && change.value.startsWith("__raw:"))
      throw new HttpError(422, "Use a literal GSAP ease name.");
    if (change.kind === "ease" && /<\/script/i.test(change.value))
      throw new HttpError(422, "An ease cannot close its script element.");
    original =
      change.kind === "position"
        ? props.position
        : props.vars?.get(change.kind);
  }
  if (!original)
    throw new HttpError(
      422,
      "This motion field cannot be located. Use Source.",
    );
  const replacement = JSON.stringify(change.value);
  return (
    content.slice(0, script.start + original.start) +
    replacement +
    content.slice(script.start + original.end)
  );
}

export function createMotionRoutes(
  store: ProjectStore,
  reviews: ReviewService,
) {
  const api = new Hono();
  api.use("/projects/:id/*", projectMutationGuard(reviews));
  const path = (value: string) => {
    const normalized = posix.normalize(value.replaceAll("\\", "/"));
    if (
      normalized.startsWith("/") ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      !/\.html?$/i.test(normalized)
    )
      throw new HttpError(
        400,
        "Motion is edited in an HTML composition inside the project.",
      );
    return normalized;
  };
  api.get("/projects/:id/motion", async (c) => {
    const input = parseInput(MotionReadSchema, c.req.query());
    const project = await store.get(c.req.param("id"));
    const composition = path(input.composition);
    const target = await resolveProjectPath(project, composition);
    const source = await readSource(project, composition);
    // The whole-file read runs with nothing selected, so ordinary footage timelines skip the parse.
    if (
      input.clipId === undefined &&
      !/\.\s*(to|from|fromTo|set)\s*\(/.test(source.content)
    )
      return c.json({
        composition,
        version: source.version,
        reason: null,
        fadeReason: NO_FADE_CLIP,
        notices: [],
        animations: [],
      } satisfies MotionSnapshot);
    const { timelines } = await store.document(project);
    const settings = timelines[composition] ?? emptyTimelineSettings();
    const locks = await lockedCompositionTracks(
      project,
      target.path,
      timelines,
    );
    const { snapshot } = inspect(
      source.content,
      source.version,
      composition,
      input.clipId,
      settings,
      locks,
    );
    if (target.path !== composition) snapshot.fadeReason = FADE_FILE_LINK;
    return c.json(snapshot);
  });
  api.post("/projects/:id/motion", async (c) => {
    const input = parseInput(MotionWriteSchema, await c.req.json());
    const addingFade = "frame" in input;
    let label = addingFade
      ? `Add fade-in to ${input.clipId}`
      : `Edit ${input.clipId ?? "authored"} motion`;
    const project = await store.get(c.req.param("id"));
    const composition = path(input.composition);
    const result = await reviews.editComposition(
      project,
      composition,
      c.req.header(AGENT_HEADER),
      () =>
        store.mutateWithEntry(
          project,
          label,
          async () => {
            const target = await resolveProjectPath(project, composition);
            if (addingFade && target.path !== composition)
              throw new HttpError(422, FADE_FILE_LINK);
            const source = await readSource(project, composition);
            if (source.version !== input.expectedVersion)
              throw new HttpError(
                409,
                "The source changed. Inspect motion again before editing.",
              );
            const { timelines } = await store.document(project);
            const settings = timelines[composition] ?? emptyTimelineSettings();
            const locks = await lockedCompositionTracks(
              project,
              target.path,
              timelines,
            );
            const inspected = inspect(
              source.content,
              source.version,
              composition,
              input.clipId,
              settings,
              locks,
            );
            if (!addingFade && input.clipId === undefined) {
              const edited = inspected.snapshot.animations.find(
                ({ id }) => id === input.animationId,
              );
              if (edited)
                label = `Edit ${/\s/.test(edited.name) ? `"${edited.name}"` : edited.name} motion`;
            }
            const { after, snapshot } = addingFade
              ? addFade(source.content, inspected, input, settings)
              : {
                  after: changeSource(source.content, inspected, input),
                  snapshot: null,
                };
            const absolute = await projectWritePath(project, composition);
            if (absolute !== target.absolute)
              throw new HttpError(
                409,
                "The scene file changed. Inspect motion again.",
              );
            store.writeFiles(project, [
              {
                sourceFile: composition,
                absPath: absolute,
                before: source.content,
                after,
                expectedVersion: input.expectedVersion,
              },
            ]);
            return (
              snapshot ??
              inspect(
                after,
                fileContentVersion(after),
                composition,
                input.clipId,
                settings,
                locks,
              ).snapshot
            );
          },
          historyWho(reviews, c, project),
          { relabel: () => label },
        ),
      input.noteId,
    );
    return c.json(result);
  });
  return api;
}
