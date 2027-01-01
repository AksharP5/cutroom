const enableFeatures = "--enable-features=";

/** Full Chromium's legacy CDP screenshot can wait two seconds for a redraw. */
export function captureBrowserArgs(args: string[]) {
  if (process.platform !== "linux") return args;
  const features = new Set<string>();
  const otherArgs: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith(enableFeatures)) {
      otherArgs.push(arg);
      continue;
    }
    for (const entry of arg.slice(enableFeatures.length).split(",")) {
      const feature = entry.trim();
      if (feature) features.add(feature);
    }
  }
  features.add("CDPScreenshotNewSurface");
  // Headless Chromium offers WebGPU no GPU through its default Vulkan backend.
  if (otherArgs.includes("--use-angle=gl-egl"))
    otherArgs.push("--use-webgpu-adapter=opengles");
  return [...otherArgs, `${enableFeatures}${[...features].join(",")}`];
}
