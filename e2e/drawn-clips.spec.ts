import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("an export shows a clip a scene draws on a canvas, on the same frame as the clip", async ({
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Drawn clips", width: 640, height: 360, duration: 1 },
      })
    ).json(),
  );
  // Each frame is a little lighter than the one before.
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=black:s=160x90:r=30:d=1"],
    "-vf",
    "format=yuv420p,geq=lum='20+7*N':cb=128:cr=128,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
    join(project.path, "clip.mp4"),
  ]);
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#00f}video,canvas{position:absolute;left:0;width:640px;height:120px;object-fit:cover}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main data-composition-id="main" data-width="640" data-height="360" data-duration="1" data-fps="30" style="position:relative;width:640px;height:360px"><video id="clip" muted src="clip.mp4" data-start="0" data-duration="1" data-track-index="0" style="top:0"></video><canvas id="flat" width="160" height="90" style="top:120px"></canvas><canvas id="gl" width="160" height="90" style="top:240px"></canvas></main><script>
    const clip = document.getElementById("clip");
    const flat = document.getElementById("flat").getContext("2d");
    const gl = document.getElementById("gl").getContext("webgl", { preserveDrawingBuffer: true });
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"], [gl.FRAGMENT_SHADER, "precision mediump float;uniform sampler2D t;void main(){gl_FragColor=texture2D(t,vec2(.5));}"]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    addEventListener("hf-seek", () => {
      if (clip.readyState < 2) return;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, clip);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    window.__timelines = { main: gsap.timeline({ paused: true }).to({}, { duration: 1, onUpdate: () => flat.drawImage(clip, 0, 0, clip.videoWidth, clip.videoHeight) }) };
    </script></body></html>`,
  );

  const started = await request.post(`/api/projects/${project.id}/export`, {
    data: {
      format: "mp4",
      quality: "high",
      range: { start: 10, end: 14 },
      directory: project.path,
      filename: "drawn.mp4",
    },
  });
  expect(started.ok(), await started.text()).toBe(true);
  const { jobId } = await started.json();
  await request.get(`/api/render/${jobId}/progress`);
  const gray = execFileSync("ffmpeg", [
    ...["-v", "error", "-i", join(project.path, "drawn.mp4")],
    ...["-vf", "scale=1:3:flags=area,format=gray"],
    ...["-f", "rawvideo", "pipe:1"],
  ]);
  const frames = [0, 1, 2, 3].map((frame) => [
    ...gray.subarray(frame * 3, frame * 3 + 3),
  ]);
  for (const [frame, [clip, flat, gl]] of frames.entries()) {
    if (frame > 0) expect(clip).toBeGreaterThan(frames[frame - 1]![0]! + 4);
    expect(Math.abs(flat! - clip!)).toBeLessThanOrEqual(2);
    expect(Math.abs(gl! - clip!)).toBeLessThanOrEqual(2);
  }
});
