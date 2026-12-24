/** Counts the environments the server has had. Whatever started under an earlier one starts again. */
export let environmentVersion = 0;

/** Gives the chats that run from now on this environment, as if its owner had started the server. */
export function adoptEnvironment(next: Record<string, string>) {
  const names = new Set([...Object.keys(process.env), ...Object.keys(next)]);
  const changed = [...names].filter((name) => process.env[name] !== next[name]);
  if (!changed.length) return;
  for (const name of changed) {
    if (next[name] === undefined) delete process.env[name];
    else process.env[name] = next[name];
  }
  environmentVersion++;
}

/** Bun looks commands up in the environment it started with unless it is given one. */
export const findCommand = (name: string) =>
  Bun.which(name, { PATH: process.env.PATH ?? "" });
