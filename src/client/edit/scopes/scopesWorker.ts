import { READ_HEIGHT, READ_WIDTH, traceFrame } from "./traces";

const reader = new OffscreenCanvas(READ_WIDTH, READ_HEIGHT).getContext("2d", {
  willReadFrequently: true,
})!;
self.onmessage = ({ data: frame }: MessageEvent<ImageBitmap>) => {
  reader.drawImage(frame, 0, 0, READ_WIDTH, READ_HEIGHT);
  frame.close();
  const traces = traceFrame(
    reader.getImageData(0, 0, READ_WIDTH, READ_HEIGHT).data,
  );
  self.postMessage(traces, {
    transfer: [traces.parade.data.buffer, traces.vector.data.buffer],
  });
};
