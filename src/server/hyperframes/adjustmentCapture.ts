import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import {
  GRADE_ATTRIBUTE,
  needsGradeCapture,
  readGrade,
} from "../../shared/timeline/grade.ts";
import type { spanIndex } from "../../shared/timeline/spanIndex.ts";

export function isGradedAdjustment({ attrs }: DefaultTreeAdapterTypes.Element) {
  return (
    attrs.some(({ name }) => name === "data-cutroom-adjustment") &&
    attrs.some(({ name }) => name === GRADE_ATTRIBUTE)
  );
}

/** A grade that changes the picture: any Cutroom reads as more than the identity, and any it cannot read. */
const changesPicture = (value: string) => {
  const read = readGrade(value);
  return (
    "restriction" in read ||
    needsGradeCapture(read.extras) ||
    !!read.grade?.details?.vignette ||
    (read.grade !== null && read.grade.intensity !== 0)
  );
};

/**
 * Find grades and mounted compositions before the producer chooses its browser mode and the
 * format of each video's frames: whether a colour adjustment grades what lies beneath it, and
 * which videos a grade that changes the picture reaches. That is a video graded itself or inside a
 * graded element, by id, any video during a graded adjustment layer, in seconds, or every video
 * when a layer's time cannot be read.
 */
export function adjustmentSources(html: string) {
  let adjustment = false;
  const graded = {
    videos: new Set<string>(),
    spans: [] as { start: number; end: number }[],
    all: false,
  };
  const scenes = new Set<string>();
  if (!html.includes("data-composition-src") && !html.includes(GRADE_ATTRIBUTE))
    return { adjustment, graded, scenes };
  const visit = (node: DefaultTreeAdapterTypes.Node, inherited: boolean) => {
    let grading = inherited;
    if ("attrs" in node) {
      const value = (name: string) =>
        node.attrs.find((attr) => attr.name === name)?.value;
      if (value("data-hidden") !== undefined) return;
      const scene = value("data-composition-src");
      if (scene) scenes.add(scene);
      adjustment ||= isGradedAdjustment(node);
      const grade = value(GRADE_ATTRIBUTE);
      const changes = grade !== undefined && changesPicture(grade);
      if (changes && value("data-cutroom-adjustment") !== undefined) {
        const start = Number(value("data-start"));
        const end = start + Number(value("data-duration"));
        if (Number.isFinite(end)) graded.spans.push({ start, end });
        else graded.all = true;
      } else grading ||= changes;
      // A graded element around a mounted scene grades its videos, which this document doesn't list.
      if (grading && scene) graded.all = true;
      if (grading && node.nodeName === "video") {
        const id = value("id");
        if (id) graded.videos.add(id);
        else graded.all = true;
      }
    }
    if ("childNodes" in node)
      node.childNodes.forEach((child) => visit(child, grading));
    if ("content" in node) visit(node.content, grading);
  };
  visit(parse(html), false);
  return { adjustment, graded, scenes };
}

/**
 * Shared by the isolated viewer and the headless renderer. Serialized into the composition. A
 * `transparent` export keeps what the page leaves clear.
 */
export function adjustmentCapture(
  index: typeof spanIndex,
  solidFilter: (id: string) => string,
  transparent = false,
) {
  const marker = "[data-cutroom-adjustment]";
  const attribute = "data-color-grading";
  const selector = marker + "[" + attribute + "]";
  const supported =
    typeof Reflect.get(
      CanvasRenderingContext2D.prototype,
      "drawElementImage",
    ) === "function" &&
    typeof Reflect.get(HTMLCanvasElement.prototype, "requestPaint") ===
      "function";
  const win = window as Window & {
    __hf?: {
      clipWindow?(element: Element): { start: number; end: number } | null;
      colorGrading?: {
        setGrading(id: string, grade: unknown): boolean;
        waitForActiveLuts(): Promise<number>;
      };
    };
    __hfReseekGpu?(time: number): void;
    __hfWaitForSeekCompletion?(options: {
      videoFrames: boolean;
    }): Promise<void>;
    __player?: { getTime(): number; isPlaying(): boolean };
    __HF_VIRTUAL_TIME__?: {
      originalSetTimeout(callback: () => void, ms: number): number;
    };
  };
  type CaptureCanvas = HTMLCanvasElement & { requestPaint(): void };
  type CaptureContext = CanvasRenderingContext2D & {
    drawElementImage(
      element: Element,
      x: number,
      y: number,
      width: number,
      height: number,
    ): void;
  };
  type Grade = {
    element: HTMLElement;
    root: HTMLElement;
    track: number;
    start: number;
    end: number;
    order: number;
    value: string;
    grading: { lut?: { src?: string; intensity?: number } };
  };
  type Looks = Map<number, Grade>;
  type Band = {
    track: number;
    group: HTMLDivElement;
    /** Its own copy of the filter that makes a blur solid. */
    solid: string;
    /** Its own copies of its clips' crop filters, by what their URL holds. */
    crops: Map<string, SVGFilterElement>;
    output: HTMLDivElement;
    source: HTMLCanvasElement;
    context: CanvasRenderingContext2D;
    /**
     * The picture from the bands below, drawn under this band's clips when one of them reads what
     * lies beneath it, as a blur does. It shows there one paint after it is drawn.
     */
    backdrop?: CanvasRenderingContext2D;
    value: string | undefined;
  };
  type Scene = {
    root: HTMLElement;
    looks: Looks;
    capture: CaptureCanvas;
    context: CaptureContext;
    /** Holds the page's shared SVG definitions, and draws nothing. */
    definitions: HTMLDivElement;
    bands: Band[];
    /** What follows `mark` in a band belongs back at `slot`. */
    moved: { mark: Comment; slot: Comment }[];
    /**
     * Whether its canvases have been drawn once. Chromium shows a canvas empty in the frame it is
     * made or resized, so clips move into it a frame later.
     */
    drawn: boolean;
    /** Whether its clips have just moved in, which empties their WebGL canvases and delays their SVG masks a paint. */
    fresh: boolean;
    /** Paints left until each backdrop has reached the band above it. */
    paints: number;
    /**
     * The frame in which its clips moved back, while its last picture still covers them. Chromium
     * shows a video a frame after it moves, so without the cover the page would show through.
     */
    leaving?: CSSNumberish | null;
  };
  // Here Chromium draws a clip's own canvas at the top left corner and clips it at its real place.
  // Paint containment starts its coordinates afresh, so both land where they should.
  const ownCanvases = new CSSStyleSheet();
  // A paused video's stand-in carries every style of its video, so the rule outranks it.
  ownCanvases.replaceSync("[drawable] canvas { contain: paint !important; }");
  document.adoptedStyleSheets.push(ownCanvases);
  const scenes = new Map<HTMLElement, Scene>();
  /** Canvases without clips, kept for the next look that needs as many of the same size. */
  const spare = new Map<HTMLElement, Scene>();
  /** Seconds before a look starts that playback gets its canvases ready. */
  const lead = 0.2;
  let made = 0;
  const fill =
    "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  let grades: ReturnType<typeof read> | undefined;
  const none: readonly Grade[] = [];
  let prepared = none;
  let preparedOwner: Element | null = null;
  let wanted = new Map<HTMLElement, Looks>();
  let animation = 0;
  /** Whether playback is meant to run, which holds while it waits for footage. */
  let playRequested = () => false;
  let bypassed = false;
  let pipelineRoot: Element | null = null;
  let suspended = false;
  let displayScale = 1;
  let request:
    | {
        drawn(scene: Scene): void;
        reject(error: unknown): void;
        needsLuts: boolean;
      }
    | undefined;

  const read = () => {
    const layers = [
      ...document.querySelectorAll<HTMLElement>(selector),
    ].flatMap((element, order): Grade[] => {
      if (element.closest("[data-hidden]")) return [];
      // The compiler puts mounted scene tracks inside an inner layout root.
      const root = element.parentElement?.closest<HTMLElement>(
        "[data-hf-inner-root], [data-composition-id]",
      );
      const track = Number(element.dataset.trackIndex);
      const value = element.getAttribute(attribute);
      if (!root || !Number.isFinite(track) || !value) return [];
      const window = win.__hf?.clipWindow?.(element);
      const from = window?.start ?? Number(element.dataset.start);
      const to = window?.end ?? from + Number(element.dataset.duration);
      // Stored edges are rounded to a microsecond, so one can fall just after its frame's time.
      const start = from - 1e-5;
      const end = to - 1e-5;
      if (!(start < end)) return [];
      try {
        const grading = JSON.parse(value) as Grade["grading"] | null;
        return grading && typeof grading === "object"
          ? [{ element, root, track, start, end, order, value, grading }]
          : [];
      } catch (error) {
        console.warn(
          "Could not read an adjustment layer's colour grade.",
          error,
        );
        return [];
      }
    });
    return layers.length ? index(layers) : null;
  };

  const windows = () => {
    if (grades !== undefined) return grades;
    const next = read();
    // Before the runtime initializes, a mounted scene may not yet know its root time.
    if (win.__player || win.__hf?.clipWindow) grades = next;
    return next;
  };

  const move = (parent: HTMLElement, child: ChildNode, before: Node | null) => {
    // A state-preserving move keeps the current decoded frame and running CSS animation.
    const moveBefore: unknown = Reflect.get(parent, "moveBefore");
    if (typeof moveBefore === "function")
      moveBefore.call(parent, child, before);
    else parent.insertBefore(child, before);
  };

  // The page is sandboxed, so an image from the project counts as another origin's, which a canvas
  // leaves out of the HTML it draws. The server allows the page to load it with CORS instead.
  const loads = new Map<string, Promise<unknown>>();
  // Held, so a style that names a picture again finds it still loaded.
  const pictures: HTMLImageElement[] = [];
  // No event says that a stylesheet imported by another has loaded, and an export holds the page's timers.
  const wait: (check: () => void, ms: number) => unknown =
    win.__HF_VIRTUAL_TIME__?.originalSetTimeout ?? setTimeout.bind(window);
  const sharedStyles = new WeakSet<CSSStyleSheet | CSSRule>();
  /** The layers backed now, each with the filter its own style had. */
  const backed = new WeakMap<HTMLElement, string>();

  const load = (url: string) => {
    if (loads.has(url)) return;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.src = url;
    pictures.push(image);
    loads.set(
      url,
      image.decode().catch(() => undefined),
    );
  };

  const shareStyle = (style: CSSStyleDeclaration, base: string) => {
    if (!style.cssText.includes("url(")) return;
    const shared = style.cssText.replace(
      /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"'\s)]+))\s*\)/g,
      (written, double, single, bare) => {
        const url: string = double ?? single ?? bare;
        if (/^(?:#|data:|blob:)/i.test(url) || !URL.canParse(url, base))
          return written;
        load(new URL(url, base).href);
        const quote = single === undefined ? '"' : "'";
        return `url(${quote}${url}${quote} cross-origin(anonymous))`;
      },
    );
    if (shared !== style.cssText) style.cssText = shared;
  };

  const shareRules = (rules: CSSRuleList, base: string) => {
    for (const rule of rules) {
      if (rule instanceof CSSImportRule) {
        shareImport(rule);
        continue;
      }
      // Reading every style each time is slow, so a script's later change counts for backgrounds alone.
      if (
        (rule instanceof CSSStyleRule || rule instanceof CSSKeyframeRule) &&
        (!sharedStyles.has(rule) || rule.style.backgroundImage)
      ) {
        sharedStyles.add(rule);
        shareStyle(rule.style, base);
      }
      if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList)
        shareRules(rule.cssRules, base);
    }
  };

  /** Swaps an import for one that loads with CORS. The page keeps the first until the other is ready. */
  function shareImport(rule: CSSImportRule) {
    const { styleSheet, parentStyleSheet: parent } = rule;
    try {
      if (styleSheet) {
        shareRules(styleSheet.cssRules, styleSheet.href ?? document.baseURI);
        return;
      }
    } catch {
      // Another origin's, like a linked stylesheet.
    }
    if (!parent || sharedStyles.has(rule)) return;
    sharedStyles.add(rule);
    if (rule.supportsText && !CSS.supports(rule.supportsText)) return;
    const text = rule.cssText.replace(
      /url\("(?:[^"\\]|\\.)*"(?=\))/,
      "$& cross-origin(anonymous)",
    );
    if (text === rule.cssText) return;
    const at = [...parent.cssRules].indexOf(rule) + 1;
    parent.insertRule(text, at);
    const copy = parent.cssRules[at] as CSSImportRule;
    sharedStyles.add(copy);
    loads.set(
      `import ${loads.size}`,
      new Promise<void>((resolve) => {
        // One that never loads, such as a stylesheet that imports itself, is given up on.
        let checks = 1000;
        const check = () => {
          if (!copy.styleSheet && checks--) {
            wait(check, 10);
            return;
          }
          let spare = rule;
          try {
            shareRules(copy.styleSheet!.cssRules, copy.styleSheet!.href!);
          } catch {
            spare = copy;
          }
          const index = [...parent.cssRules].indexOf(spare);
          if (index >= 0) parent.deleteRule(index);
          resolve();
        };
        wait(check, 0);
      }),
    );
  }

  function shareSheet(sheet: CSSStyleSheet) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      // A linked stylesheet is another origin's too, so its rules open once it loads with CORS.
      const link = sheet.ownerNode;
      if (
        sharedStyles.has(sheet) ||
        !(link instanceof HTMLLinkElement) ||
        link.crossOrigin !== null
      )
        return;
      sharedStyles.add(sheet);
      const copy = document.createElement("link");
      for (const { name, value } of link.attributes)
        copy.setAttribute(name, value);
      copy.crossOrigin = "anonymous";
      loads.set(
        link.href,
        new Promise<void>((resolve) => {
          copy.addEventListener("load", () => {
            link.remove();
            if (copy.sheet) shareSheet(copy.sheet);
            resolve();
          });
          copy.addEventListener("error", () => {
            copy.remove();
            resolve();
          });
        }),
      );
      link.after(copy);
      return;
    }
    shareRules(rules, sheet.href ?? document.baseURI);
  }

  const shareElements = (parent: ParentNode) => {
    for (const element of parent.querySelectorAll<HTMLElement | SVGElement>(
      '[style*="url("]',
    ))
      shareStyle(element.style, document.baseURI);
    for (const image of parent.querySelectorAll("img, image")) {
      if (!image.hasAttribute("crossorigin"))
        image.setAttribute("crossorigin", "anonymous");
      if (image instanceof HTMLImageElement) image.loading = "eager";
    }
  };

  const shareImages = () => {
    for (const sheet of document.styleSheets) shareSheet(sheet);
    for (const sheet of document.adoptedStyleSheets) shareSheet(sheet);
    for (const { capture } of scenes.values()) {
      shareElements(capture);
    }
  };

  const imagesReady = async () => {
    for (let count = -1; count !== loads.size;) {
      count = loads.size;
      await Promise.all(loads.values());
    }
    await Promise.all(
      [...scenes.values()]
        .flatMap(({ capture }) => [...capture.querySelectorAll("img")])
        .filter((image) => !image.complete)
        .map(
          (image) =>
            new Promise((resolve) => {
              image.addEventListener("load", resolve, { once: true });
              image.addEventListener("error", resolve, { once: true });
            }),
        ),
    );
  };

  const companions = (element: Element) => {
    const items = [element];
    for (
      let next = element.nextElementSibling;
      next?.matches(
        "[data-hf-color-grading-canvas], [data-cutroom-video-hold], img.__render_frame__",
      );
      next = next.nextElementSibling
    )
      items.push(next);
    return items;
  };

  const detach = (scene: Scene) => {
    const { bands, capture } = scene;
    delete scene.leaving;
    for (const band of bands) {
      if (band.value !== undefined)
        win.__hf?.colorGrading?.setGrading(band.source.id, null);
      band.value = undefined;
      band.output.style.opacity = "0";
      band.output.remove();
    }
    capture.remove();
  };

  /** What every copy of a crop filter was made from, as a cancelled drag can bring one back. */
  const cropSources = new Map<string, string>();

  /** The elements that draw in this band, not in a nested scene's, with a filter of their own. */
  const filtered = (group: HTMLElement) =>
    [...group.querySelectorAll<HTMLElement>('[style*="filter:"]')].filter(
      (element) => element.closest("[drawable]") === group,
    );

  const setFilter = (element: HTMLElement, filter: string) => {
    const { style } = element;
    if (style.filter === filter) return false;
    style.setProperty("filter", filter, style.getPropertyPriority("filter"));
    return true;
  };

  /**
   * Points each crop ahead of a shadow at a copy of its filter inside the band, as Chromium leaves
   * out a filter from a URL here. Says whether any clip changed.
   */
  const cropInside = ({ group, solid, crops }: Band) => {
    const used = new Set<string>();
    const inside = (filter: string) =>
      filter.replace(
        /url\("?(?:data:image\/svg\+xml,([^"#()]+)#crop|#([^"()]+))"?\)/g,
        (written, svg: string | undefined, id: string) => {
          const source = svg ?? cropSources.get(id);
          if (source === undefined) return written;
          used.add(source);
          let copy = crops.get(source);
          if (!copy) {
            copy = document.importNode(
              new DOMParser()
                .parseFromString(decodeURIComponent(source), "image/svg+xml")
                .querySelector("filter")!,
              true,
            );
            copy.id = "cutroom-adjustment-crop-" + ++made;
            group.querySelector("#" + solid)!.after(copy);
            crops.set(source, copy);
            cropSources.set(copy.id, source);
          }
          return `url("#${copy.id}")`;
        },
      );
    let changed = false;
    for (const element of filtered(group)) {
      if (setFilter(element, inside(element.style.filter))) changed = true;
      // Keyframes and dips read their crop from a property.
      const own = getComputedStyle(element).getPropertyValue("--cutroom-crop");
      const crop = own && inside(own);
      if (element.style.getPropertyValue("--cutroom-crop-inside") === crop)
        continue;
      element.style.setProperty("--cutroom-crop-inside", crop);
      changed = true;
    }
    for (const [source, copy] of crops)
      if (!used.has(source)) {
        copy.remove();
        crops.delete(source);
      }
    return changed;
  };

  /** Gives clips back the crop filters that also work outside a band. */
  const cropOutside = (group: HTMLElement) => {
    for (const element of filtered(group)) {
      element.style.removeProperty("--cutroom-crop-inside");
      setFilter(
        element,
        element.style.filter.replace(
          /url\("#([^"]+)"\)/g,
          (written, id: string) => {
            const source = cropSources.get(id);
            return source === undefined
              ? written
              : `url("data:image/svg+xml,${source}#crop")`;
          },
        ),
      );
    }
  };

  const unback = (layer: HTMLElement) => {
    const own = backed.get(layer);
    if (own === undefined) return;
    layer.style.backdropFilter = own;
    backed.delete(layer);
  };

  /** Moves a scene's clips back to where the page has them. */
  const empty = (scene: Scene) => {
    for (const { group } of scene.bands) {
      for (const layer of group.querySelectorAll<HTMLElement>(marker))
        unback(layer);
      cropOutside(group);
    }
    // The runtime can swap a scene for a stand-in while a band holds it, so whatever is there now
    // goes back. Going backwards, each mark's items run to the end of its band.
    for (const { mark, slot } of scene.moved.toReversed()) {
      while (mark.nextSibling) {
        if (slot.parentElement)
          move(slot.parentElement, mark.nextSibling, slot);
        else mark.nextSibling.remove();
      }
      mark.remove();
      slot.remove();
    }
    scene.moved = [];
  };

  const restore = (scene: Scene) => {
    empty(scene);
    detach(scene);
  };

  const captureSize = (root: HTMLElement, required: boolean) => {
    // Use CSS pixels while playing to avoid copying a HiDPI picture every frame.
    const scale =
      displayScale *
      (!required && win.__player?.isPlaying() ? 1 : devicePixelRatio);
    return [
      Math.round(root.offsetWidth * scale),
      Math.round(root.offsetHeight * scale),
    ] as const;
  };

  const ungraded = "The adjustment layer's colour grade could not be drawn.";

  const paintsOf = ({ bands }: Scene) =>
    1 + bands.filter(({ backdrop }) => backdrop).length;

  /** Paints a scene until what its lowest band shows has reached the top. */
  const paint = (scene: Scene) => {
    scene.paints = paintsOf(scene);
    scene.capture.requestPaint();
  };

  const canvasFor = ({ width, height }: HTMLCanvasElement) => {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("data-hf-ignore", "");
    canvas.style.cssText = fill;
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context)
      throw new Error("The adjustment layer's output canvas is unavailable.");
    return context;
  };

  function draw(scene: Scene) {
    const { looks, bands, capture, context, paints } = scene;
    const { width, height } = capture;
    if (!width || !height)
      throw new Error("The adjustment layer has no composition size.");
    const renderer = win.__hf?.colorGrading;
    if (!renderer)
      throw new Error("The adjustment layer's colour renderer is unavailable.");
    let below: HTMLCanvasElement | null = null;
    let changedLut = false;
    for (const band of bands) {
      const { source, context: destination, backdrop } = band;
      destination.clearRect(0, 0, width, height);
      // A graded canvas has the page's size, which a fitted viewer draws smaller.
      if (below && !backdrop) destination.drawImage(below, 0, 0, width, height);
      // Drawing a backdrop makes the browser paint again, so the last paint leaves it alone.
      if (below && backdrop && paints) {
        backdrop.clearRect(0, 0, width, height);
        backdrop.drawImage(below, 0, 0, width, height);
      }
      // Keep the layout canvas transparent on screen. Its HTML paint record can
      // supply the next band without drawing the same translucent pixels twice.
      context.drawElementImage(band.group, 0, 0, width, height);
      destination.drawImage(capture, 0, 0);
      context.clearRect(0, 0, width, height);
      const grade = looks.get(band.track);
      const value = grade?.value;
      const changed = band.value !== value;
      if (value !== undefined || changed) {
        if (!renderer.setGrading(source.id, grade?.grading ?? null))
          throw new Error(ungraded);
        band.value = value;
      }
      const graded = source.nextElementSibling;
      below = value && graded instanceof HTMLCanvasElement ? graded : source;
      // The renderer hides its canvas when a draw fails, leaving the picture as it was.
      if (request && below.style.display === "none") throw new Error(ungraded);
      if (changed && grade?.grading.lut?.src) changedLut = true;
    }
    if (changedLut) {
      if (request) request.needsLuts = true;
      else
        void renderer.waitForActiveLuts().then((pending) => {
          if (pending && capture.isConnected) paint(scene);
        });
    }
  }

  function build(root: HTMLElement, looks: Looks, required: boolean): Scene {
    const [width, height] = captureSize(root, required);
    const capture = document.createElement("canvas") as CaptureCanvas;
    // Chromium 155 and 156 use layoutsubtree. The finalized API uses content and drawable.
    capture.setAttribute("layoutsubtree", "");
    capture.setAttribute("content", "drawable");
    capture.setAttribute("data-hf-ignore", "");
    capture.style.cssText = fill;
    capture.width = width;
    capture.height = height;
    const context = capture.getContext("2d") as CaptureContext | null;
    if (!context)
      throw new Error("The adjustment layer's capture canvas is unavailable.");
    const definitions = document.createElement("div");
    definitions.style.position = "absolute";
    capture.append(definitions);
    const bands = [...looks.keys()].map((track): Band => {
      const group = document.createElement("div");
      group.setAttribute("drawable", "");
      group.style.cssText = fill;
      const solid = "cutroom-adjustment-solid-" + ++made;
      group.innerHTML = solidFilter(solid);
      capture.append(group);
      const output = document.createElement("div");
      output.setAttribute("data-hf-ignore", "");
      output.style.cssText = fill;
      output.style.opacity = "0";
      const destination = canvasFor(capture);
      const source = destination.canvas;
      source.id = "cutroom-adjustment-source-" + ++made;
      output.append(source);
      return {
        track,
        group,
        solid,
        crops: new Map(),
        output,
        source,
        context: destination,
        value: undefined,
      };
    });
    const scene: Scene = {
      root,
      looks,
      capture,
      context,
      definitions,
      bands,
      moved: [],
      drawn: false,
      fresh: false,
      paints: 0,
    };
    capture.addEventListener("paint", () => {
      if (!capture.isConnected) return;
      scene.drawn = true;
      // The page changed by itself, or is playing.
      if (!scene.paints || (!request && win.__player?.isPlaying()))
        scene.paints = paintsOf(scene);
      try {
        if (scene.bands.map(cropInside).includes(true)) {
          capture.requestPaint();
          return;
        }
        scene.paints--;
        draw(scene);
        if (scene.paints) capture.requestPaint();
        else request?.drawn(scene);
      } catch (error) {
        if (request) request.reject(error);
        else console.error(error);
      }
    });
    return scene;
  }

  /** Puts a scene's canvases where these looks belong. */
  function attach(scene: Scene, looks: Looks) {
    const { root, capture, bands } = scene;
    scene.looks = looks;
    const tracks = [...looks.keys()].sort((a, b) => a - b);
    const highest = looks.get(tracks.at(-1)!)!.element;
    // A look on a higher track may hold this one, which leaves its place marked.
    const place =
      scenes.get(root)?.moved.find(({ mark }) => mark.nextSibling === highest)
        ?.slot ?? highest;
    const put = (element: Element) =>
      element.isConnected
        ? move(root, element, place)
        : root.insertBefore(element, place);
    put(capture);
    for (const [index, band] of bands.entries()) {
      band.track = tracks[index]!;
      const { element, grading } = looks.get(band.track)!;
      band.output.style.zIndex = getComputedStyle(element).zIndex;
      put(band.output);
      // A grade first set while the canvas paints shows a frame late.
      win.__hf?.colorGrading?.setGrading(band.source.id, grading);
    }
    paint(scene);
  }

  /**
   * Fits each band to the blurs, highlights and blend modes among its clips, which draw from what
   * lies beneath them.
   */
  const fitBands = (scene: Scene) => {
    for (const [at, band] of scene.bands.entries()) {
      const { group, solid } = band;
      const layers = [...group.querySelectorAll<HTMLElement>(marker)];
      layers.forEach(unback);
      const reads =
        at > 0 &&
        [...group.children, ...layers].some((element) => {
          const { backdropFilter, mixBlendMode } = getComputedStyle(element);
          return backdropFilter !== "none" || mixBlendMode !== "normal";
        });
      if (reads && !band.backdrop) {
        band.backdrop = canvasFor(scene.capture);
        group.prepend(band.backdrop.canvas);
      } else if (!reads) {
        band.backdrop?.canvas.remove();
        delete band.backdrop;
      }
      // The canvas starts empty, so beneath a part-clear picture the unfiltered one would show
      // through a filter. Chromium applies only filters defined inside the canvas here.
      for (const layer of layers) {
        const filter = getComputedStyle(layer).backdropFilter.replace(
          / url\("[^"]*"\)/,
          "",
        );
        // A highlight's backing would put a dark edge round a soft picture that lies over others.
        if (filter === "none" || (transparent && !filter.startsWith("blur")))
          continue;
        backed.set(layer, layer.style.backdropFilter);
        layer.style.backdropFilter = `${filter} url(#${solid})`;
      }
    }
  };

  /** What an SVG that only defines filters, masks, gradients and the like can hold. */
  const definition =
    "defs, filter, mask, clipPath, linearGradient, radialGradient, pattern, marker, symbol, style, title, desc, metadata";

  const moveInto = (
    { moved }: Scene,
    parent: HTMLElement,
    first: Element,
    items = [first],
  ) => {
    const slot = document.createComment("");
    first.before(slot);
    const mark = document.createComment("");
    parent.append(mark);
    for (const item of items) move(parent, item, null);
    moved.push({ mark, slot });
  };

  /**
   * Brings along the SVG definitions the page keeps outside its clips. Chromium draws clips in the
   * canvas without a filter, mask or gradient from outside it, while one inside also serves the page.
   */
  const shareDefinitions = (scene: Scene) => {
    for (const svg of document.querySelectorAll("svg")) {
      const clip = svg.closest("[data-track-index]");
      if (
        svg.firstElementChild &&
        !svg.closest("canvas") &&
        (!clip || clip.contains(scene.root)) &&
        [...svg.children].every((child) => child.matches(definition))
      )
        moveInto(scene, scene.definitions, svg);
    }
  };

  /** Moves the clips under each look into the scene, and shows it. */
  function show(scene: Scene, looks: Looks) {
    delete scene.leaving;
    attach(scene, looks);
    scene.fresh = true;
    const { root, bands } = scene;
    const children = [...root.children].filter(
      (node) =>
        node.hasAttribute("data-track-index") &&
        !node.matches("audio, img.__render_frame__"),
    );
    for (const [at, { track, group }] of bands.entries()) {
      const last = bands[at - 1]?.track ?? -Infinity;
      for (const element of children) {
        const index = Number(element.getAttribute("data-track-index"));
        const region = element.matches(marker + "[data-cutroom-region]");
        if (
          index < last ||
          index > track ||
          (index === track && !region) ||
          (index === last && region)
        )
          continue;
        moveInto(scene, group, element, companions(element));
      }
    }
    shareDefinitions(scene);
    fitBands(scene);
    paint(scene);
    bands.at(-1)!.output.style.opacity = "";
    scenes.set(root, scene);
  }

  const fits = (scene: Scene, looks: Looks, required: boolean) => {
    const [width, height] = captureSize(scene.root, required);
    return (
      scene.bands.length === looks.size &&
      scene.capture.width === width &&
      scene.capture.height === height
    );
  };

  /** Canvases for these looks that are not in use, made when there are none that fit. */
  const spareFor = (root: HTMLElement, looks: Looks, required: boolean) => {
    const kept = spare.get(root);
    const fitting = kept && fits(kept, looks, required) ? kept : undefined;
    if (fitting?.drawn || fitting?.capture.isConnected) return fitting;
    if (kept && !fitting) detach(kept);
    const scene = fitting ?? build(root, looks, required);
    attach(scene, looks);
    spare.set(root, scene);
    return scene;
  };

  /** The looks each root shows, by track. */
  const select = (active: readonly Grade[]) => {
    const selection = new Map<HTMLElement, Looks>();
    for (const grade of active) {
      if (grade.root === pipelineRoot) continue;
      let tracks = selection.get(grade.root);
      if (!tracks) selection.set(grade.root, (tracks = new Map()));
      // An authored overlap on one track takes the layer later in document order.
      const current = tracks.get(grade.track);
      if (!current || current.order < grade.order)
        tracks.set(grade.track, grade);
    }
    return selection;
  };

  function prepare(time: number, required: boolean) {
    if (!supported && !required) return false;
    const active = suspended || bypassed ? none : (windows()?.(time) ?? none);
    if (!supported) {
      if (active.some(({ root }) => root !== pipelineRoot))
        throw new Error(
          "This Chromium build cannot capture adjustment layer grades.",
        );
      return false;
    }
    if (active !== prepared || preparedOwner !== pipelineRoot) {
      prepared = active;
      preparedOwner = pipelineRoot;
      wanted = select(active);
    }
    const covers =
      !required && !suspended && !bypassed && win.__player?.isPlaying();
    for (const [root, scene] of scenes)
      if (!wanted.has(root)) {
        if (covers && root !== pipelineRoot) {
          // Looks can be asked for twice in one frame.
          const frame = document.timeline.currentTime;
          if (scene.leaving === undefined) {
            empty(scene);
            scene.capture.remove();
            scene.looks = new Map();
            scene.leaving = frame;
          }
          if (scene.leaving === frame) continue;
        }
        restore(scene);
        scenes.delete(root);
        spare.set(root, scene);
      }
    for (const [root, looks] of wanted) {
      const current = scenes.get(root);
      if (current && fits(current, looks, required)) {
        const same = [...looks].every(
          ([track, { element }]) =>
            current.looks.get(track)?.element === element,
        );
        if (same) {
          current.looks = looks;
          continue;
        }
        // The next look on the same track grades the same clips, so they stay where they are.
        if ([...looks.keys()].every((track) => current.looks.has(track))) {
          attach(current, looks);
          continue;
        }
        empty(current);
        show(current, looks);
        continue;
      }
      const next = spareFor(root, looks, required);
      if (!next.drawn && !required) {
        // A root without a size never paints.
        if (next.capture.width && next.capture.height) followPlayback();
        continue;
      }
      spare.delete(root);
      if (current) {
        restore(current);
        // The colour renderer's canvas changes size with it.
        current.drawn = false;
        spare.set(root, current);
      }
      show(next, looks);
    }
    return wanted.size !== 0;
  }

  const update = (time = win.__player?.getTime() ?? 0) => {
    prepare(time, false);
    // Loading a picture again takes a moment, so those a look has yet to reach are ready before it does.
    if (supported && !bypassed && windows()) {
      shareImages();
      shareElements(document);
    }
    for (const scene of scenes.values()) {
      fitBands(scene);
      paint(scene);
    }
    return wanted.size !== 0;
  };

  const follow = () => {
    animation = 0;
    // During playback, a change of interval also matters over a static picture.
    if (bypassed || !windows()) return;
    if (win.__player?.isPlaying()) {
      const time = win.__player.getTime();
      if (prepare(time, false)) {
        shareImages();
        // A moving crop under a still picture makes the browser paint only once it is copied.
        for (const { bands } of scenes.values()) bands.forEach(cropInside);
      }
      for (const [root, looks] of select(windows()?.(time + lead) ?? none)) {
        const current = scenes.get(root);
        if (!current || !fits(current, looks, false))
          spareFor(root, looks, false);
      }
    } else if (!playRequested()) {
      if (scenes.size || wanted.size) update();
      for (const scene of spare.values()) if (scene.drawn) detach(scene);
      return;
    }
    animation = requestAnimationFrame(follow);
  };

  const followPlayback = () => {
    if (supported && !animation) animation = requestAnimationFrame(follow);
  };

  return {
    update,
    resize(scale: number) {
      if (displayScale === scale) return;
      displayScale = scale;
      update();
    },
    suspend() {
      suspended = true;
      if (scenes.size) update();
      for (const [root, scene] of spare) {
        detach(scene);
        if (!root.isConnected) spare.delete(root);
      }
      return () => {
        suspended = false;
        grades = undefined;
        return update();
      };
    },
    changed() {
      grades = undefined;
      update();
      followPlayback();
    },
    setOwnership(bypass: boolean, root: Element | null) {
      if (bypassed === bypass && pipelineRoot === root) return;
      bypassed = bypass;
      pipelineRoot = root;
      update();
      if (!bypassed) followPlayback();
    },
    play(requested: () => boolean) {
      playRequested = requested;
      followPlayback();
    },
    async render(time: number) {
      if (!prepare(time, true)) return;
      if ([...scenes.values()].some((scene) => scene.fresh)) {
        win.__hfReseekGpu?.(time);
        await win.__hfWaitForSeekCompletion?.({ videoFrames: false });
      }
      shareImages();
      await imagesReady();
      const frame = Promise.withResolvers<void>();
      const pixels = [...scenes.values()].reduce(
        (sum, { capture }) => sum + capture.width * capture.height,
        0,
      );
      const timer = setTimeout(
        () =>
          frame.reject(
            new Error("Chromium did not paint the adjustment layer."),
          ),
        2500 * Math.max(1, pixels / (1920 * 1080)),
      );
      const pending = new Set(scenes.values());
      // The first paint of a picture CSS draws can come before the picture.
      const settling = new Set(
        loads.size ? pending : [...pending].filter((scene) => scene.fresh),
      );
      for (const scene of pending) scene.fresh = false;
      request = {
        drawn(scene) {
          if (settling.delete(scene)) {
            paint(scene);
            return;
          }
          pending.delete(scene);
          if (!pending.size) frame.resolve();
        },
        reject: frame.reject,
        needsLuts: false,
      };
      try {
        for (const scene of scenes.values()) paint(scene);
        await frame.promise;
        if (
          !request.needsLuts ||
          !(await win.__hf?.colorGrading?.waitForActiveLuts())
        )
          return;
      } finally {
        clearTimeout(timer);
        request = undefined;
      }
      await this.render(time);
    },
  };
}
