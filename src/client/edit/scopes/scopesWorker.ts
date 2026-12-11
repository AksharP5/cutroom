import { READ_HEIGHT, READ_WIDTH, traceFrame } from "./traces";

const reader = new OffscreenCanvas(READ_WIDTH, READ_HEIGHT).getContext("2d", {
  willReadFrequently: true,
})!;
self.onmessage = ({ data: layers }: MessageEvent<ImageBitmap[]>) => {
  reader.clearRect(0, 0, READ_WIDTH, READ_HEIGHT);
  for (const layer of layers) {
    reader.drawImage(layer, 0, 0, READ_WIDTH, READ_HEIGHT);
    layer.close();
  }
  const traces = traceFrame(
    reader.getImageData(0, 0, READ_WIDTH, READ_HEIGHT).data,
  );
  self.postMessage(traces, {
    transfer: [traces.parade.data.buffer, traces.vector.data.buffer],
  });
};
