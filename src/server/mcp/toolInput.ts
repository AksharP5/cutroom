import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isZ4Schema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { safeParse, toDotPath } from "zod/v4/core";
import type { $ZodIssue, $ZodType, $ZodTypes } from "zod/v4/core";
import {
  CommandNameSchema,
  commandGuide,
  commandNames,
  commandSummaries,
} from "./timelineCommands";

type Path = (string | number)[];
type UnknownField = { path: Path; known: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A strict schema refuses unknown fields itself, but without saying which field was meant. */
const isOtherMistake = ({ code }: $ZodIssue) => code !== "unrecognized_keys";

const isNever = (schema: $ZodType) => schema._zod.def.type === "never";

/** The fields a value has that its schema does not, which parsing drops without saying so. */
function unknownFields(
  schema: $ZodType,
  value: unknown,
  path: Path = [],
): UnknownField[] {
  const { def } = (schema as $ZodTypes)._zod;
  if ("innerType" in def) return unknownFields(def.innerType, value, path);
  switch (def.type) {
    case "pipe":
      return unknownFields(def.in, value, path);
    case "array":
      return Array.isArray(value)
        ? value.flatMap((item, index) =>
            unknownFields(def.element, item, [...path, index]),
          )
        : [];
    case "record":
      return isRecord(value)
        ? Object.entries(value).flatMap(([key, item]) =>
            unknownFields(def.valueType, item, [...path, key]),
          )
        : [];
    case "union": {
      const discriminator =
        "discriminator" in def ? String(def.discriminator) : undefined;
      const option = def.options.find((option) =>
        discriminator === undefined
          ? !safeParse(option, value).error?.issues.some(isOtherMistake)
          : isRecord(value) &&
            option._zod.propValues?.[discriminator]?.has(
              value[discriminator] as string,
            ),
      );
      return option ? unknownFields(option, value, path) : [];
    }
    case "object": {
      if (!isRecord(value)) return [];
      return Object.entries(value).flatMap(([key, item]) => {
        const field = Object.hasOwn(def.shape, key)
          ? def.shape[key]
          : undefined;
        if (field) return unknownFields(field, item, [...path, key]);
        return def.catchall && !isNever(def.catchall)
          ? []
          : [{ path: [...path, key], known: Object.keys(def.shape) }];
      });
    }
    default:
      return [];
  }
}

/** Letters to change, add, drop or swap to turn one name into the other, whatever their case. */
function distance(from: string, to: string) {
  const a = from.toLowerCase();
  const b = to.toLowerCase();
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      row.push(
        Math.min(
          rows[i - 1]![j]! + 1,
          row[j - 1]! + 1,
          rows[i - 1]![j - 1]! + Number(a[i - 1] !== b[j - 1]),
          swapped ? rows[i - 2]![j - 2]! + 1 : Infinity,
        ),
      );
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** The known names that may have been meant, all equally close, or none when none is close. */
function meant<Name extends string>(name: string, known: readonly Name[]) {
  const near = known.map((field) => ({
    field,
    changes: distance(name, field),
  }));
  const least = Math.min(...near.map(({ changes }) => changes));
  return least <= Math.max(1, Math.floor(name.length / 3))
    ? near.flatMap(({ field, changes }) => (changes === least ? [field] : []))
    : [];
}

function suggestion(name: string, known: string[]) {
  if (!known.length) return "It takes no fields.";
  const [field] = meant(name, known);
  return field
    ? `Did you mean ${field}?`
    : `The fields are ${known.join(", ")}.`;
}

/** What a client that never saw the commands' fields needs to correct its mistakes in one step. */
function commandHelp(
  input: unknown,
  mistakes: readonly { path: PropertyKey[] }[],
) {
  const commands = isRecord(input) && input.commands;
  if (!Array.isArray(commands)) return [];
  const types = new Set(
    mistakes.flatMap(({ path: [field, index] }) => {
      const command: unknown =
        field === "commands" && typeof index === "number" && commands[index];
      return isRecord(command) ? [String(command.type)] : [];
    }),
  );
  const names = new Set(
    [...types].flatMap((type) => meant(type, commandNames)),
  );
  const unknown = [...types].some(
    (type) => !CommandNameSchema.safeParse(type).success,
  );
  return [
    ...(unknown ? [`The commands:\n${commandSummaries()}`] : []),
    ...(names.size ? [commandGuide(names)] : []),
  ];
}

/**
 * Why a tool cannot take this input, or undefined when it can. A mistake made in many items of a
 * list is told once, at its first place, with a count. The fields of each timeline command with a
 * mistake follow as texts of their own.
 */
export function inputProblem(
  tool: string,
  schema: RegisteredTool["inputSchema"],
  input: unknown,
) {
  if (!schema || !isZ4Schema(schema)) return undefined;
  const unknown = unknownFields(schema, input);
  const isTold = ({ code, path }: $ZodIssue) =>
    (code === "unrecognized_keys" || code === "invalid_union") &&
    unknown.some((field) => path.every((key, i) => field.path[i] === key));
  const mistakes = [
    ...unknown.map(({ path, known }) => ({
      path,
      message: "Unknown field",
      hint: `. ${suggestion(String(path.at(-1)), known)}`,
    })),
    ...(safeParse(schema, input).error?.issues ?? [])
      .filter((issue) => !isTold(issue))
      .map(({ path, message }) => ({ path, message, hint: "" })),
  ];
  if (!mistakes.length) return undefined;
  const told = new Map<string, { text: string; hint: string; count: number }>();
  for (const { path, message, hint } of mistakes) {
    const text = path.length ? `${message} at ${toDotPath(path)}` : message;
    const kind = text.replace(/\[\d+\]/g, "[]") + hint;
    const same = told.get(kind);
    if (same) same.count++;
    else told.set(kind, { text, hint, count: 1 });
  }
  const lines = [...told.values()].map(
    ({ text, hint, count }) =>
      text + (count > 1 ? `, and ${count - 1} more like it` : "") + hint,
  );
  return [
    `Input validation error: Invalid arguments for tool ${tool}: ${lines.join("\n")}`,
    ...(tool === "timeline_edit" ? commandHelp(input, mistakes) : []),
  ];
}
