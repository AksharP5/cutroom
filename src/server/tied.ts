import { fileURLToPath } from "node:url";

/** Bun, started so that it and every program it runs end with this server, even one that is killed. */
export const tiedBun = [process.execPath, "--no-orphans"];

/** A command for a program that would otherwise keep running once this server is gone. */
export const tied = (command: string[]) => [
  ...tiedBun,
  fileURLToPath(new URL("./tiedProgram.ts", import.meta.url)),
  ...command,
];
