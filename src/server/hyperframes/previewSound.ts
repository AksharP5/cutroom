import { createHash } from "node:crypto";
import { parse, parseFragment, serialize, serializeOuter } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parseFpsWithDefault } from "@hyperframes/core";
import { RATE_TARGET } from "@hyperframes/core/audio-automation";
import { isSlowed } from "../../shared/timeline/rampRuns";
import { SOUND_ATTRIBUTES } from "../../shared/preview";
import type { PreviewSound, PreviewTiming } from "../../shared/preview";
import type { Project } from "../../shared/project";
import type { TimelineSettings } from "../../shared/timeline/schema";
import { renderCaptions } from "../captions/captions";
import { placedCaptions } from "../captions/project";
import { mixCompositionInstances } from "../timeline/composition";
import { compiledWindow, fingerprint } from "./previewTiming";
import { isRampSlice } from "./rampPreview";
import { soundSrc } from "./soundPreview";

type Node = DefaultTreeAdapterTypes.Element;
type Sound = { id: string; shape: string; node: Node };
type SoundRead = { rest: string; page: string; sounds: Sound[] };

const ROOT = "index.html";
/** What names a clip or groups it with others, which nothing plays differently for. */
const NAMES = [
  "id",
  "data-link",
  "data-sync-origin",
  "data-hf-id",
  "data-hf-cutroom-clip-id",
  "data-hf-render-id",
];
/** What a compile adds to a sound without changing what it plays. */
const COMPILED = [
  ...NAMES,
  "crossorigin",
  "preload",
  "data-has-audio",
  "data-hf-group-render-id",
];
const isSoundAttribute = (name: string) =>
  SOUND_ATTRIBUTES.some((attribute) => attribute === name);
const attribute = (node: Node, name: string) =>
  node.attrs.find((entry) => entry.name === name)?.value;
const children = (node: DefaultTreeAdapterTypes.ParentNode) =>
  node.childNodes.filter((child): child is Node => "tagName" in child);

/** Whether nothing in this element can play, run, load or hold a sound. */
const soundless = (node: Node): boolean =>
  (node.tagName === "video"
    ? attribute(node, "muted") !== undefined && !children(node).length
    : ![
        "audio",
        "script",
        "iframe",
        "object",
        "embed",
        "template",
        "link",
        "hf-audio-group",
      ].includes(node.tagName)) &&
  !node.attrs.some(({ name }) => name.startsWith("on")) &&
  attribute(node, "data-composition-id") === undefined &&
  attribute(node, "data-composition-src") === undefined &&
  children(node).every(soundless);

/** What a clip plays apart from its place, level, automation and fades: equal for pieces of one clip. */
const shapeOf = (node: Node) =>
  JSON.stringify(
    node.attrs
      .filter(({ name }) => !NAMES.includes(name) && !isSoundAttribute(name))
      .map(({ name, value }) => [name, value])
      .sort(([a], [b]) => a!.localeCompare(b!)),
  );

/**
 * Every sound at the top of a saved timeline as its preview would play it, without compiling, and
 * hashes of all else that could be heard and of all else on the page. Null when only a compile can
 * say.
 * `silentScenes` are the scene files known to hold no sound, whose hosts may move.
 */
export function readSounds(
  source: string,
  settings: TimelineSettings,
  lengths: ReadonlyMap<string, number>,
  silentScenes: ReadonlySet<string>,
): SoundRead | null {
  const document = parse(
    mixCompositionInstances(source, settings, ROOT, ROOT, lengths),
  );
  const page = children(document).find((node) => node.tagName === "html");
  const body = page && children(page).find((node) => node.tagName === "body");
  const roots = body && children(body);
  const root = roots?.[0];
  if (
    !root ||
    roots.length !== 1 ||
    attribute(root, "data-composition-id") === undefined
  )
    return null;
  const rate = parseFpsWithDefault(attribute(root, "data-fps"));
  if (!rate.ok) return null;
  const sounds: Sound[] = [];
  const ids = new Set<string>();
  const kept: DefaultTreeAdapterTypes.ChildNode[] = [];
  for (const node of root.childNodes) {
    if (!("tagName" in node)) {
      if ("value" in node && node.value.trim()) kept.push(node);
      continue;
    }
    if (node.tagName === "audio") {
      const id = attribute(node, "id");
      if (
        !id ||
        children(node).length ||
        ids.has(id) ||
        node.attrs.some(({ name }) => name.startsWith("data-var-")) ||
        !compiledWindow(node, rate.value)
      )
        return null;
      ids.add(id);
      sounds.push({ id, shape: shapeOf(node), node });
      continue;
    }
    const scene = attribute(node, "data-composition-src");
    if (scene !== undefined && silentScenes.has(scene)) continue;
    if (!soundless(node)) kept.push(node);
  }
  const hash = () =>
    createHash("sha256").update(serialize(document)).digest("hex");
  root.childNodes = root.childNodes.filter(
    (node) =>
      !("tagName" in node && node.tagName === "audio") &&
      !("value" in node && !node.value.trim()),
  );
  const rendered = hash();
  root.childNodes = kept;
  root.attrs = root.attrs.filter(({ name }) => name !== "data-duration");
  // No stylesheet changes what a sound plays, and generated ones follow the clips.
  const drop = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    parent.childNodes = parent.childNodes.filter(
      (node) =>
        !("tagName" in node && node.tagName === "style") &&
        !("value" in node && !node.value.trim()),
    );
    for (const node of children(parent)) drop(node);
  };
  drop(document);
  return { rest: hash(), page: rendered, sounds };
}

/** The scenes a page mounts whose files hold nothing that plays or runs. */
export async function silentSceneFiles(
  source: string,
  read: (path: string) => Promise<string>,
) {
  const scenes = new Set(
    [...source.matchAll(/\sdata-composition-src="([^"]*)"/g)].map(
      ([, path]) => path!,
    ),
  );
  const silent = await Promise.all(
    [...scenes].map(async (path) => {
      const text = await read(path).catch(() => null);
      return text !== null &&
        !/<(?:audio|video|script|iframe|object|embed|source|link)\b|\son\w+\s*=|data-composition-src/i.test(
          text,
        )
        ? [path]
        : [];
    }),
  );
  return new Set(silent.flat());
}

/**
 * Whether the only project files that changed are captions exactly as Cutroom generates them, which
 * hold words. A replaced recording or any other file may be heard.
 */
export async function onlyCaptionsChanged(
  project: Project,
  source: string,
  before: string,
  after: string,
) {
  if (before === after) return true;
  const old = new Set(before.split("\n"));
  const now = new Set(after.split("\n"));
  const changed = new Set(
    [
      ...[...old].filter((line) => !now.has(line)),
      ...[...now].filter((line) => !old.has(line)),
    ].map((line) => line.slice(0, line.indexOf("\0"))),
  );
  for (const placed of await placedCaptions(project, ROOT, source)) {
    const { file, content, captions, frame, fileDuration } = placed;
    if (
      changed.has(file) &&
      content === renderCaptions(captions, frame, fileDuration, source) &&
      now.has(fingerprint(file, `${Buffer.byteLength(content)}\0`, content))
    )
      changed.delete(file);
  }
  return !changed.size;
}

/** The served markup of a sound without its values, from what it or its twin was served with. */
function servedPiece(node: Node, sound: Sound) {
  const attrs = [
    ...node.attrs.flatMap(({ name, value }) =>
      isSoundAttribute(name) ||
      ["data-link", "data-sync-origin", "data-hf-id"].includes(name)
        ? []
        : [{ name, value: NAMES.includes(name) ? sound.id : value }],
    ),
    ...sound.node.attrs.filter(
      ({ name }) => name === "data-link" || name === "data-sync-origin",
    ),
  ];
  return serializeOuter({ ...node, attrs });
}

/** A clip's served markup where its page plays it now: an update in place moves only its values. */
function timedSound(
  html: string,
  values: PreviewTiming["clips"][number]["values"],
) {
  const [node, ...rest] = parseFragment(html).childNodes;
  if (!node || !("tagName" in node) || rest.length) return null;
  node.attrs = [
    ...node.attrs.filter(({ name }) => !(name in values)),
    ...Object.entries(values).flatMap(([name, value]) =>
      value === null || value === undefined ? [] : [{ name, value }],
    ),
  ];
  return node;
}

/** A prepared stretch keeps its own source boundaries through live edits. */
const rampedSound = (node: Node) =>
  isSlowed(attribute(node, "data-playback-rate")) ||
  !!attribute(node, "data-automation")?.includes(`"${RATE_TARGET}"`);
/** What the page's prepared sound for a speed change replaces on its element. */
const PREPARED = [
  "src",
  "data-automation",
  "data-media-start",
  "data-playback-start",
  "data-playback-rate",
];

const soundValues = (node: Node): PreviewSound["values"] =>
  Object.fromEntries(
    SOUND_ATTRIBUTES.map((name) => [name, attribute(node, name) ?? null]),
  ) as PreviewSound["values"];

/** Whether an edit left every sound as it was, such as a switch of camera angle. */
export const sameSounds = (before: SoundRead, after: SoundRead) =>
  before.rest === after.rest &&
  before.sounds.length === after.sounds.length &&
  before.sounds.every((sound, index) => {
    const next = after.sounds[index]!;
    return (
      sound.id === next.id &&
      sound.shape === next.shape &&
      SOUND_ATTRIBUTES.every(
        (name) => attribute(sound.node, name) === attribute(next.node, name),
      )
    );
  });

/** Check the page's original sounds against its compiled elements once, before live edits. */
export function preparePageSounds(
  before: SoundRead,
  compiled: PreviewTiming["clips"],
) {
  const served = new Map<string, Node>();
  for (const clip of compiled) {
    if (!clip.html?.startsWith("<audio")) continue;
    const node = timedSound(clip.html, clip.values);
    if (!node || served.has(clip.id)) return null;
    served.set(clip.id, node);
  }
  if (served.size !== before.sounds.length) return null;
  const known = new Map(before.sounds.map((sound) => [sound.id, sound]));
  /** The page's own elements of sounds it plays prepared, which may only move. */
  const prepared = new Map<string, Node>();
  const twins = new Map<string, Node>();
  for (const sound of before.sounds) {
    const node = served.get(sound.id);
    if (!node) return null;
    const ramped =
      rampedSound(sound.node) && isRampSlice(attribute(node, "src"));
    const heard = (name: string) => {
      const value = attribute(sound.node, name);
      const played = attribute(node, name);
      return (
        value === played ||
        // The page plays the file's sound copy.
        (name === "src" && !!value && played === soundSrc(value))
      );
    };
    if (
      [...sound.node.attrs, ...node.attrs].some(
        ({ name }) =>
          !COMPILED.includes(name) &&
          !(ramped && PREPARED.includes(name)) &&
          !heard(name),
      )
    )
      return null;
    if (ramped) prepared.set(sound.id, node);
    else if (!twins.has(sound.shape)) twins.set(sound.shape, node);
  }
  return { ...before, served, twins, prepared, known };
}

export type PageSounds = NonNullable<ReturnType<typeof preparePageSounds>>;

/** Saved sounds for this page, or null if the edit needs a fresh compile. */
export function savedSounds(
  before: PageSounds,
  after: SoundRead,
): PreviewSound[] | null {
  if (before.rest !== after.rest) return null;
  const { served, twins, prepared, known } = before;
  const sounds: PreviewSound[] = [];
  for (const sound of after.sounds) {
    const old = known.get(sound.id);
    if (old && old.shape !== sound.shape) return null;
    // Another speed, or another part of one, is sound the page doesn't have.
    if (
      prepared.size &&
      rampedSound(sound.node) &&
      !(
        old &&
        SOUND_ATTRIBUTES.every(
          (name) =>
            name === "data-start" ||
            name === "data-end" ||
            attribute(old.node, name) === attribute(sound.node, name),
        )
      )
    )
      return null;
    const twin = served.get(sound.id) ?? twins.get(sound.shape);
    const html = twin && servedPiece(twin, sound);
    if (!html) return null;
    const values = soundValues(sound.node);
    const node = prepared.get(sound.id);
    if (node)
      for (const name of SOUND_ATTRIBUTES)
        if (PREPARED.includes(name))
          values[name] = attribute(node, name) ?? null;
    sounds.push({ id: sound.id, values, html });
  }
  return sounds;
}
