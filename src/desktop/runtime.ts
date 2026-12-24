import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";

export function localServerUrl(rawPort = "4317") {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("CUTROOM_PORT must be a valid TCP port.");
  return `http://127.0.0.1:${port}`;
}

export function isApplicationUrl(value: string, baseUrl: string) {
  try {
    return new URL(value).origin === baseUrl;
  } catch {
    return false;
  }
}

type HealthResult = { ok: false } | { ok: true; version?: string };

async function health(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<HealthResult> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/health`, {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(700)])
        : AbortSignal.timeout(700),
    });
  } catch {
    return { ok: false };
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(
      "Another application is using Cutroom's port. Set CUTROOM_PORT to an available port.",
    );
  }
  if (
    !response.ok ||
    !value ||
    typeof value !== "object" ||
    !("app" in value) ||
    value.app !== "cutroom" ||
    !("ok" in value) ||
    value.ok !== true
  ) {
    throw new Error(
      "Another application is using Cutroom's port. Set CUTROOM_PORT to an available port.",
    );
  }
  return {
    ok: true,
    version:
      "version" in value && typeof value.version === "string"
        ? value.version
        : undefined,
  };
}

function allocateLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close(() =>
          reject(new Error("Could not allocate a local Cutroom port.")),
        );
        return;
      }
      const { port } = address;
      probe.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

/** The desktop owns only the server process it started; an existing workspace keeps running. */
export async function connectLocalServer(options: {
  root: string;
  runtimeBin?: string;
  baseUrl: string;
  expectedVersion?: string;
  allowFallbackPort?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  options.signal?.throwIfAborted();
  let targetUrl = options.baseUrl;
  let existing = await health(targetUrl, options.signal);
  if (existing.ok) {
    const versionMatches =
      !options.expectedVersion ||
      !existing.version ||
      existing.version === options.expectedVersion;
    if (versionMatches) {
      return {
        owned: false,
        baseUrl: targetUrl,
        version: existing.version,
        stop: async () => {},
      };
    }
    // Wait briefly in case the previous version's server is still shutting down during a restart.
    const settleDeadline = Date.now() + 1_500;
    while (Date.now() < settleDeadline && existing.ok) {
      options.signal?.throwIfAborted();
      await new Promise((done) => setTimeout(done, 100));
      existing = await health(targetUrl, options.signal);
      if (existing.ok && existing.version === options.expectedVersion) {
        return {
          owned: false,
          baseUrl: targetUrl,
          version: existing.version,
          stop: async () => {},
        };
      }
    }
    if (existing.ok) {
      if (!options.allowFallbackPort) {
        const port = new URL(targetUrl).port;
        throw new Error(
          `Cutroom ${existing.version} is already running on port ${port}; expected ${options.expectedVersion}.`,
        );
      }
      targetUrl = `http://127.0.0.1:${await allocateLocalPort()}`;
    }
  }
  options.signal?.throwIfAborted();
  const env = options.env ?? process.env;
  const bundledBun =
    options.runtimeBin &&
    join(options.runtimeBin, process.platform === "win32" ? "bun.exe" : "bun");
  const bun =
    env.CUTROOM_BUN_PATH ||
    (bundledBun && existsSync(bundledBun) ? bundledBun : "bun");
  const child = spawn(bun, [join(options.root, "src/server/index.ts")], {
    cwd: options.root,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...env,
      CUTROOM_PORT: new URL(targetUrl).port,
      CUTROOM_URL: targetUrl,
      ...(options.runtimeBin
        ? { PATH: `${options.runtimeBin}${delimiter}${env.PATH ?? ""}` }
        : {}),
      HYPERFRAMES_NO_TELEMETRY: "1",
      DO_NOT_TRACK: "1",
    },
  });
  let startupError: Error | undefined;
  let diagnostics = "";
  child.on("error", (error) => {
    startupError = error;
  });
  const record = (bytes: Buffer) => {
    diagnostics = (diagnostics + bytes.toString()).slice(-8000);
  };
  child.stdout?.on("data", record);
  child.stderr?.on("data", record);
  const exited = new Promise<void>((done) => child.once("close", () => done()));
  let stopped = false;
  const stop = async () => {
    if (
      stopped ||
      !child.pid ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      return;
    stopped = true;
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(timeout);
  };
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      if (startupError)
        throw new Error(`Cutroom could not start Bun: ${startupError.message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          diagnostics.trim() || "The local editor stopped before it was ready.",
        );
      const live = await health(targetUrl, options.signal);
      if (live.ok) {
        options.signal?.throwIfAborted();
        if (
          options.expectedVersion &&
          live.version &&
          live.version !== options.expectedVersion
        )
          throw new Error(
            `Cutroom started server version ${live.version}, expected ${options.expectedVersion}.`,
          );
        return { owned: true, baseUrl: targetUrl, version: live.version, stop };
      }
      await new Promise((done) => setTimeout(done, 80));
    }
    throw new Error(
      diagnostics.trim() || "The local editor did not start within 20 seconds.",
    );
  } catch (error) {
    await stop();
    throw error;
  }
}
