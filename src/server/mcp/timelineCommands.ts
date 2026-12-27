import { z } from "zod";
import { CommandSchema } from "../../shared/timeline/schema";

const { options } = CommandSchema;
export const commandNames = options.map((option) => option.shape.type.value);
export const CommandNameSchema = z.enum(commandNames);
type CommandName = z.infer<typeof CommandNameSchema>;

type JsonSchema = z.core.JSONSchema.BaseSchema;

/** Each command's JSON schema, from the schema that checks an edit. */
export const commandSchemas = () =>
  options.map((option) => ({
    name: option.shape.type.value,
    schema: z.toJSONSchema(option, { target: "draft-7", io: "input" }),
  }));

/**
 * The input a client is shown for one command: its type alone. Every command's fields are over
 * 100 KB, and Codex drops a tool's notes and nested fields once its input passes 5,000 bytes.
 */
export const commandInput = {
  type: "object",
  oneOf: undefined,
  properties: { type: { type: "string", enum: commandNames } },
  required: ["type"],
};

export const firstSentence = (description: string) =>
  /^.*?[.](?=\s|$)/s.exec(description)?.[0] ?? description;

const range = ({
  minimum = -Infinity,
  maximum = Infinity,
  exclusiveMinimum,
}: JsonSchema) => {
  const from =
    typeof exclusiveMinimum === "number"
      ? `above ${exclusiveMinimum}`
      : minimum > Number.MIN_SAFE_INTEGER
        ? `${minimum}`
        : "";
  const to = maximum < Number.MAX_SAFE_INTEGER ? `${maximum}` : "";
  if (from && to) return ` ${from} to ${to}`;
  if (to) return ` up to ${to}`;
  return (
    from && (exclusiveMinimum === undefined ? ` ${from} or more` : ` ${from}`)
  );
};

const count = ({ minItems = 0, maxItems = Infinity }: JsonSchema) => {
  if (maxItems < 1_000) return ` (${minItems} to ${maxItems})`;
  return minItems > 0 ? ` (${minItems} or more)` : "";
};

const note = ({ description }: JsonSchema) =>
  description ? ` // ${description}` : "";

function shape(schema: z.core.JSONSchema._JSONSchema, indent: string): string {
  if (typeof schema === "boolean") return "any";
  const { anyOf, oneOf, items, prefixItems, properties } = schema;
  const choices = oneOf ?? anyOf;
  if (choices)
    return choices
      .map((choice) => {
        const about = typeof choice === "object" && choice.description;
        return shape(choice, indent) + (about ? ` (${about})` : "");
      })
      .join(" | ");
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (prefixItems)
    return `[${prefixItems.map((item) => shape(item, indent)).join(", ")}]`;
  if (items && !Array.isArray(items))
    return `[${shape(items, indent)}, ...]${count(schema)}`;
  if (properties) return `{\n${fields(schema, `${indent}  `)}\n${indent}}`;
  if (schema.additionalProperties)
    return `{[id]: ${shape(schema.additionalProperties, indent)}}`;
  return `${[schema.type ?? "any"].flat().join(" | ")}${range(schema)}${schema.pattern ? ` matching ${schema.pattern}` : ""}`;
}

const fields = (
  { properties = {}, required = [] }: JsonSchema,
  indent: string,
) =>
  Object.entries(properties)
    .map(([name, field]) => {
      const { default: value, ...schema } =
        typeof field === "boolean" ? {} : field;
      return `${indent}${name}${required.includes(name) ? "" : "?"}: ${shape(schema, indent)}${value === undefined ? "" : ` = ${JSON.stringify(value)}`}${note(schema)}`;
    })
    .join("\n");

/** Every command with the first sentence of its note. */
export const commandSummaries = () =>
  commandSchemas()
    .map(({ name, schema: { description } }) =>
      description ? `${name}: ${firstSentence(description)}` : name,
    )
    .join("\n");

/** Every field and note of the named commands, in about half the length of their JSON schemas. */
export function commandGuide(names: Iterable<CommandName>) {
  const asked = new Set(names);
  return [
    "A ? marks a field you can leave out, and = the value it then takes. Any other field is refused.",
    ...options
      .filter((option) => asked.has(option.shape.type.value))
      .map((option) => {
        const { $schema: _, ...schema } = z.toJSONSchema(option, {
          io: "input",
        });
        return `${option.shape.type.value}${note(schema)}\n${shape(schema, "")}`;
      }),
  ].join("\n\n");
}
