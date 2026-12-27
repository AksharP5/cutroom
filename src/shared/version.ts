export { version } from "../../package.json";

const BASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?$/;

export function parseBaseVersion(
  version: string,
): readonly [number, number, number] | null {
  const match = BASE_VERSION.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareBaseVersion(left: string, right: string): number {
  const leftParts = parseBaseVersion(left);
  const rightParts = parseBaseVersion(right);
  if (!leftParts || !rightParts)
    throw new Error(`Invalid Cutroom version: ${left} vs ${right}`);
  for (let index = 0; index < 3; index++) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
