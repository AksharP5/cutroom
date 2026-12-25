import { spawn } from "bun";

const child = spawn(process.argv.slice(2), {
  stdio: ["inherit", "inherit", "inherit"],
});
process.on("SIGTERM", () => child.kill());
process.exitCode = await child.exited;
