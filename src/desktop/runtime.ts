import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export class PortConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortConflictError";
  }
}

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

type HealthResult =
  | { status: "free" }
  | { status: "unresponsive" }
  | { status: "ok"; version?: string };

function isConnectionRefused(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  if ("code" in error) {
    const code = error.code;
    if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true;
  }
  if ("errors" in error && Array.isArray(error.errors)) {
    if (
      error.errors.length > 0 &&
      error.errors.every((item) => isConnectionRefused(item, depth + 1))
    )
      return true;
  }
  if ("cause" in error && isConnectionRefused(error.cause, depth + 1))
    return true;
  return false;
}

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
  } catch (error: unknown) {
    signal?.throwIfAborted();
    return isConnectionRefused(error)
      ? { status: "free" }
      : { status: "unresponsive" };
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new PortConflictError(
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
    throw new PortConflictError(
      "Another application is using Cutroom's port. Set CUTROOM_PORT to an available port.",
    );
  }
  return {
    status: "ok",
    version:
      "version" in value && typeof value.version === "string"
        ? value.version
        : undefined,
  };
}

/** The desktop owns only the server process it started; an existing workspace keeps running. */
export async function connectLocalServer(options: {
  root: string;
  runtimeBin?: string;
  baseUrl: string;
  expectedVersion?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  options.signal?.throwIfAborted();
  const matchesVersion = (version: string | undefined) =>
    !options.expectedVersion || !version || version === options.expectedVersion;

  let existing = await health(options.baseUrl, options.signal);
  if (existing.status === "ok" && matchesVersion(existing.version)) {
    return {
      owned: false,
      baseUrl: options.baseUrl,
      version: existing.version,
      stop: async () => {},
    };
  }
  if (existing.status !== "free") {
    // Wait briefly in case a previous server is still shutting down or busy.
    const settleDeadline = Date.now() + 1_500;
    while (Date.now() < settleDeadline && existing.status !== "free") {
      options.signal?.throwIfAborted();
      await new Promise((done) => setTimeout(done, 100));
      existing = await health(options.baseUrl, options.signal);
      if (existing.status === "ok" && matchesVersion(existing.version)) {
        return {
          owned: false,
          baseUrl: options.baseUrl,
          version: existing.version,
          stop: async () => {},
        };
      }
    }
    const port = new URL(options.baseUrl).port;
    if (existing.status === "ok") {
      throw new PortConflictError(
        `Cutroom ${existing.version} is already running on port ${port}. Quit it before opening Cutroom ${options.expectedVersion}.`,
      );
    }
    if (existing.status === "unresponsive") {
      throw new PortConflictError(
        `Port ${port} is already in use and did not answer Cutroom's health check. Quit the other Cutroom or application on that port before opening Cutroom.`,
      );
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
      CUTROOM_PORT: new URL(options.baseUrl).port,
      CUTROOM_URL: options.baseUrl,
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
      const live = await health(options.baseUrl, options.signal);
      if (live.status === "ok") {
        options.signal?.throwIfAborted();
        if (
          options.expectedVersion &&
          live.version &&
          live.version !== options.expectedVersion
        )
          throw new PortConflictError(
            `Cutroom ${live.version} is already running on port ${new URL(options.baseUrl).port}. Quit it before opening Cutroom ${options.expectedVersion}.`,
          );
        return {
          owned: true,
          baseUrl: options.baseUrl,
          version: live.version,
          stop,
        };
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
