import { importSocketPath } from "../local/mediaImport";
import { holdServer, localServerUrl } from "../local/server";
import { version } from "../shared/version";

const help = `Cutroom is a local video editor. These commands work with its window open or closed.

  cutroom                      Open the window
  cutroom --help               Show this help
  cutroom --version            Print the installed version
  cutroom tools                List every tool
  cutroom tools <name>         Show what a tool does and the input it takes
  cutroom tools timeline_edit <command>
                               Show the input one edit command takes
  cutroom call <name> [json]   Run a tool
  cutroom status               Show whether Cutroom's server runs and what it is working on
  cutroom stop                 Stop the server, unless it is working or the window is open
  cutroom server               Run the server until you press Ctrl+C
  cutroom mcp                  Connect an MCP client over stdio

A tool's input is a JSON object, passed as an argument or on stdin:

  cutroom call projects_list '{}'
  cutroom call timeline_read '{"projectId": "..."}'
  cutroom call timeline_edit - < edit.json

The first call starts the server, which stops ten minutes after its last use. The result is one
line of JSON on stdout: {"result": ...}, with the historyId of an edit that history_undo takes.
Pictures are saved and given as paths, kept for a day. Errors go to stderr with exit code 1 when
the tool failed and 2 when the command or its JSON was wrong.

Exports and transcriptions run in the background. Start one, then read its status tool until it
is done. To begin, call projects_list or project_create, then timeline_read before each edit.

Edits appear in the project's history as made by Shell. Set CUTROOM_AGENT_NAME to use another
name. Each name undoes only its own edits.`;

/** The commands beside the window: the installed launcher passes them here without starting Electron. */
const args = process.argv.slice(2);
const [command, name, input] = args;
if (
  !command ||
  command === "help" ||
  args.includes("--help") ||
  args.includes("-h")
)
  console.log(help);
else if (args.includes("--version") || args.includes("-v"))
  console.log(version);
else if (command === "mcp") await import("./mcp/stdio");
else if (command === "server") await serve();
else {
  const { status, stop, UsageError } = await import("./shellControl");
  async function run() {
    if (command === "status") return status();
    if (command === "stop") return stop();
    if (command !== "tools" && command !== "call")
      throw new UsageError(
        `There is no command called ${command}. Run cutroom help.`,
      );
    const { callTool, listTools } = await import("./shell");
    return command === "tools" ? listTools(name, input) : callTool(name, input);
  }
  try {
    process.stdout.write(`${await run()}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}

async function serve() {
  const baseUrl = localServerUrl(process.env.CUTROOM_PORT);
  const running = await holdServer(importSocketPath(baseUrl), "agent");
  if (!running || running === "closing") {
    await import("./index");
    return;
  }
  console.log(
    `Cutroom is already running at ${baseUrl}. It stays up until you press Ctrl+C.`,
  );
  await running.closed;
  console.log("Cutroom stopped.");
}
