// Modified by Cutroom to hold CSS animations until the runtime seeks them, to lay out scenes
// without a size before their scripts run, to read the text of scenes still hidden, to draw
// canvases that set up late, and to scroll without the browser's own easing.
import { refreshSvgSelectorAliases } from "../compiler/svgSelectorAliases";
import { postPageStep, recordStartupFailure } from "./bridge";
import {
  initSandboxRuntimeModular,
  installAuthoredMediaCapture,
  installFlatGsapTransforms,
} from "./init";
import { installAuthoredOpacityCapture } from "./colorGrading";
import { deferMediaUntilDue } from "./preloadMedia";
import { holdCssAnimationsUntilFirstSeek } from "./adapters/css";
import { installLateSeekListeners } from "./adapters/lateSeekListeners";
import { readHiddenText } from "./hiddenText";
import { hideTimedClipsUntilFirstPass, keepInlineHideRulesForOlderShaders } from "./timedClipHide";
import { fitTextFontSize } from "../text/fitTextFontSize";
import { pretext } from "../text/pretext";
import { assetUrl } from "./assetUrl";
import { getDeclaredVariableSources, getVariables } from "./getVariables";
import { clearRuntimeData, registerRuntimeDataHandler, setRuntimeData } from "./runtimeData";
import { runScriptsAfterFonts } from "./afterFonts";
import { AFTER_FONTS_SCRIPTS } from "../compiler/scriptRuns";
import { hasFrameSources, registerFrameSource } from "./frameSources";
import { createFilmBridge } from "./filmBridge";
import { makePlaceForStandIn } from "./standInPlace";
import { announceExportedPicture } from "./drawnVideos";
import { trackAcceleratedCanvases } from "./captureMotionBlur";
import { parkFarScenesAtBoot } from "./sceneWindow";
import { scrollAtOnce } from "./scrollAtOnce";
import { layOutUnsizedScenes } from "./unsizedScenes";
import { paintHiddenCanvases } from "./hiddenCanvasPaint";
import { installPausedVideoCallbacks } from "./pausedVideoCallbacks";
import { corsForSealedMedia } from "./sealedMediaCors";
import { corsForSealedPictures } from "./sealedPictureCors";
import { postStaticCompositionWhenParsed } from "./staticCompositionPost";
import { installPreviewKeyShield } from "./editing/canvasKeys";
import { answerEditingConnects, offerEditingPort, takePreviewDocumentSecret } from "./editingAgent";

type HyperframeWindow = Window & {
  __hyperframeRuntimeBootstrapped?: boolean;
  __hyperframes?: {
    assetUrl: typeof assetUrl;
    fitTextFontSize: typeof fitTextFontSize;
    getVariables: typeof getVariables;
    getDeclaredVariableSources: typeof getDeclaredVariableSources;
    pretext: typeof pretext;
    registerRuntimeDataHandler: typeof registerRuntimeDataHandler;
    setRuntimeData: typeof setRuntimeData;
    clearRuntimeData: typeof clearRuntimeData;
    registerFrameSource: typeof registerFrameSource;
    createFilmBridge: typeof createFilmBridge;
  };
};

// Inline composition scripts can run before DOMContentLoaded.
// Ensure timeline registry exists at script evaluation time.
(window as HyperframeWindow).__timelines = (window as HyperframeWindow).__timelines || {};

offerEditingPort(undefined, takePreviewDocumentSecret());
answerEditingConnects();

// Stamp color-graded elements with their authored inline opacity BEFORE the
// composition's animation scripts (and the grading hide) mutate it — must run
// at script evaluation time, while the document is still parsing.
installAuthoredOpacityCapture();
installAuthoredMediaCapture();
corsForSealedMedia();
corsForSealedPictures();
installPreviewKeyShield();
installPausedVideoCallbacks();
installFlatGsapTransforms();
installLateSeekListeners();
trackAcceleratedCanvases();
paintHiddenCanvases();
readHiddenText();
scrollAtOnce();
window.__hfHasFrameSources = hasFrameSources;
window.__hfMakePlaceForStandIn = makePlaceForStandIn;
window.__hfAnnounceExportedPicture = announceExportedPicture;

const defersFirstPass =
  document.readyState === "loading" ||
  Boolean((window as { __hfTimelinesBuilding?: boolean }).__hfTimelinesBuilding) ||
  document.querySelector(AFTER_FONTS_SCRIPTS) !== null ||
  document.querySelector("[data-composition-src]") !== null;
hideTimedClipsUntilFirstPass({ deferFirstPass: defersFirstPass });
if (!(window as HyperframeWindow).__hyperframeRuntimeBootstrapped) holdCssAnimationsUntilFirstSeek();
deferMediaUntilDue();

// Expose runtime helpers immediately so composition scripts can use them
// before DOMContentLoaded (font sizing runs during script evaluation, and
// getVariables is read by composition setup before the timeline is built).
(window as HyperframeWindow).__hyperframes = {
  assetUrl,
  fitTextFontSize,
  getVariables,
  getDeclaredVariableSources,
  pretext,
  registerRuntimeDataHandler,
  setRuntimeData,
  clearRuntimeData,
  registerFrameSource,
  createFilmBridge,
};

function bootstrapHyperframeRuntime(): void {
  const win = window as HyperframeWindow;
  if (win.__hyperframeRuntimeBootstrapped) {
    return;
  }
  win.__hyperframeRuntimeBootstrapped = true;
  postPageStep("no-player");
  keepInlineHideRulesForOlderShaders();
  initSandboxRuntimeModular();
}

// Compiled composition scripts wait for web fonts, so what they measure matches every run.
function startAfterCompositionScripts(): void {
  postPageStep("scripts-waiting");
  try {
    parkFarScenesAtBoot();
    refreshSvgSelectorAliases();
    layOutUnsizedScenes();
    const deferred = Array.from(document.querySelectorAll(AFTER_FONTS_SCRIPTS));
    if (deferred.length === 0) bootstrapHyperframeRuntime();
    else {
      void runScriptsAfterFonts(deferred, bootstrapHyperframeRuntime).catch((err: unknown) => {
        recordStartupFailure(err);
        reportError(err);
      });
    }
  } catch (err) {
    recordStartupFailure(err);
    throw err;
  }
}

postStaticCompositionWhenParsed();

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startAfterCompositionScripts, { once: true });
} else {
  startAfterCompositionScripts();
}
