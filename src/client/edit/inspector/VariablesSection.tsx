import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { Clip } from "../../../shared/timeline/schema";
import {
  localMediaPath,
  previewMediaPath,
  sourceUrl,
} from "../../../shared/media";
import {
  MAX_LABEL,
  renderCommand,
  variableDefaultValue,
  VariableDeclarationSchema,
  SceneVariablesSchema,
  VariableIdSchema,
} from "../../../shared/variables";
import type {
  CompositionVariable,
  SceneVariables,
  VariableValue,
} from "../../../shared/variables";
import { X } from "@phosphor-icons/react";
import { CopyButton } from "../../components/CopyButton";
import { SelectMenu } from "../../components/SelectMenu";
import { api, json, subscribeProjectEvents } from "../../api";
import { showToast, useWorkspace } from "../../workspace";
import { focusByKeyboard } from "../../keymap";
import { useCode } from "../code/code";
import { useTextEdit } from "../preview";
import { editCompositionSource, useTimeline } from "../timeline";
import { FontVariableMenu } from "../FontVariableMenu";
import { ImageVariableMenu } from "../ImageVariableMenu";
import {
  declareVariable,
  bindVariable,
  makeDefault,
  previewVariable,
  removeVariable,
  useVariables,
} from "../variables";
import { ColourFields, DraftField, Row } from "./TitleSection";

/**
 * The open composition's variables. Editing a value previews it without touching the source;
 * Set default writes it into the declaration.
 */
export function VariablesSection({
  projectId,
  projectPath,
}: {
  projectId: string;
  projectPath: string;
}) {
  const state = useVariables((store) => store.state);
  const [adding, setAdding] = useState(false);
  if (!state) return null;
  return (
    <section className="inspector-section inspector-variables">
      <h3>
        Variables{" "}
        {state.declarations.length > 0 && (
          <span className="inspector-count">{state.declarations.length}</span>
        )}
        {!adding && (
          <button
            className="inspector-format-edit"
            type="button"
            aria-label="Add variable"
            onClick={() => setAdding(true)}
          >
            Add
          </button>
        )}
      </h3>
      {state.declarations.map((variable) => (
        <VariableRow
          key={variable.id}
          projectId={projectId}
          variable={variable}
          preview={state.preview[variable.id]}
        />
      ))}
      {adding && (
        <NewVariable
          projectId={projectId}
          declarations={state.declarations}
          onClose={() => setAdding(false)}
        />
      )}
      {!adding && state.declarations.length > 0 && (
        <CopyButton
          text={renderCommand(projectPath, state)}
          label="Copy render command"
          className="inspector-variables-copy"
        />
      )}
    </section>
  );
}

const TYPES = [
  { value: "string", label: "Words" },
  { value: "number", label: "Number" },
  { value: "color", label: "Colour" },
  { value: "boolean", label: "Switch" },
  { value: "enum", label: "Menu" },
  { value: "image", label: "Image" },
  { value: "font", label: "Font" },
] as const;

/** The form for a variable no clip uses yet. A menu starts on its first choice. */
function NewVariable({
  projectId,
  declarations,
  onClose,
}: {
  projectId: string;
  declarations: readonly CompositionVariable[];
  onClose(): void;
}) {
  const font = useTimeline((store) => store.view?.timeline.fonts?.[0]);
  const [name, setName] = useState("");
  const [type, setType] = useState<CompositionVariable["type"]>("string");
  const blank = blankVariable(type, font);
  const [value, setValue] = useState(variableDefaultValue(blank));
  const [choices, setChoices] = useState("");
  const [saving, setSaving] = useState(false);
  const add = async () => {
    const options = [
      ...new Set(choices.split(",").map((choice) => choice.trim())),
    ]
      .filter(Boolean)
      .map((choice) => ({ value: choice, label: choice }));
    const declaration = VariableDeclarationSchema.safeParse({
      type,
      id: freeId(name.trim().toLowerCase(), declarations),
      label: name,
      ...(type === "enum"
        ? { default: options[0]?.value ?? "", options }
        : { default: value }),
    });
    if (!declaration.success)
      return showToast(declaration.error.issues[0]!.message);
    setSaving(true);
    if (await declareVariable(projectId, declaration.data)) onClose();
    else setSaving(false);
  };
  return (
    <form
      className="inspector-inline-form"
      aria-label="New variable"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() && !saving) void add();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <Row label="Name">
        <input
          type="text"
          aria-label="Variable name"
          value={name}
          maxLength={120}
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
      </Row>
      <Row label="Type">
        <SelectMenu
          label="Variable type"
          value={type}
          options={TYPES}
          onChange={(next) => {
            setType(next);
            setValue(variableDefaultValue(blankVariable(next, font)));
          }}
        />
      </Row>
      {type === "enum" ? (
        <Row label="Choices">
          <input
            type="text"
            aria-label="Choices"
            placeholder="Small, Large"
            value={choices}
            onChange={(event) => setChoices(event.target.value)}
          />
        </Row>
      ) : (
        <Row label="Value">
          <VariableControl variable={blank} value={value} onChange={setValue} />
        </Row>
      )}
      <div>
        <button type="button" disabled={saving} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" disabled={saving || !name.trim()}>
          Add
        </button>
      </div>
    </form>
  );
}

function blankVariable(
  type: CompositionVariable["type"],
  font = "",
): CompositionVariable {
  const base = { id: "", label: "Value" };
  switch (type) {
    case "number":
      return { ...base, type, default: 0 };
    case "boolean":
      return { ...base, type, default: false };
    case "enum":
      return { ...base, type, default: "", options: [] };
    case "color":
      return { ...base, type, default: "#ffffff" };
    default:
      return { ...base, type, default: type === "font" ? font : "" };
  }
}

function VariableRow({
  projectId,
  variable,
  preview,
}: {
  projectId: string;
  variable: CompositionVariable;
  preview: VariableValue | undefined;
}) {
  const overridden = preview !== undefined;
  return (
    <div className="inspector-field" data-overridden={overridden || undefined}>
      <span
        className="inspector-label"
        title={overridden ? "Double-click to preview the default" : undefined}
        onDoubleClick={
          overridden
            ? () => void previewVariable(projectId, variable.id, null)
            : undefined
        }
      >
        {variable.label}
      </span>
      <div className="inspector-value">
        <VariableControl
          variable={variable}
          value={preview ?? variableDefaultValue(variable)}
          onChange={(value) =>
            void previewVariable(projectId, variable.id, value)
          }
        />
        {overridden && (
          <button
            type="button"
            onClick={() => void makeDefault(projectId, variable.id)}
          >
            Set default
          </button>
        )}
        <button
          type="button"
          className="icon-button inspector-variable-remove"
          aria-label={`Remove ${variable.label}`}
          data-tip="Remove variable"
          onClick={() => void removeVariable(projectId, variable.id)}
        >
          <X size={12} aria-hidden />
        </button>
      </div>
    </div>
  );
}

const SceneFileChangeSchema = z.object({ path: z.string() });

export function SceneVariablesSection({
  projectId,
  composition,
  clipId,
  revision,
  disabled,
}: {
  projectId: string;
  composition: string;
  clipId: string;
  revision: string;
  disabled: boolean;
}) {
  const [snapshot, setSnapshot] = useState<SceneVariables | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [generation, setGeneration] = useState(0);
  const writing = useRef(false);
  const path = `/projects/${encodeURIComponent(projectId)}/variables/instance`;
  const sourceBusy = useCode(
    (state) =>
      state.projectId === projectId &&
      (state.file?.path === composition ||
        state.file?.path === snapshot?.scene) &&
      (state.edited || state.saving),
  );
  useEffect(() => {
    const closing = new AbortController();
    const query = new URLSearchParams({ composition, clipId });
    void api(`${path}?${query}`, SceneVariablesSchema, {
      signal: closing.signal,
    })
      .then((state) => {
        if (closing.signal.aborted) return;
        setSnapshot(state);
        setError("");
      })
      .catch((error: unknown) => {
        if (closing.signal.aborted) return;
        setSnapshot(null);
        setError(error instanceof Error ? error.message : String(error));
      });
    return () => closing.abort();
  }, [clipId, composition, path, revision, generation]);

  const scene = snapshot?.scene;
  useEffect(() => {
    // A scene that failed to load names no file here, so any repair is worth another read.
    if (!scene && !error) return;
    return subscribeProjectEvents(projectId, "file-change", (event) => {
      const change = SceneFileChangeSchema.safeParse(JSON.parse(event.data));
      if (error || change.data?.path === scene)
        setGeneration((value) => value + 1);
    });
  }, [projectId, scene, error]);

  const blocked = disabled || !!snapshot?.locked || sourceBusy || saving;
  const save = async (id: string, value: VariableValue | null) => {
    if (!snapshot || blocked || writing.current) return;
    writing.current = true;
    setSaving(true);
    try {
      const next = await editCompositionSource(projectId, composition, () => {
        const code = useCode.getState();
        if (
          code.projectId === projectId &&
          (code.file?.path === composition ||
            code.file?.path === snapshot.scene) &&
          (code.edited || code.saving)
        )
          throw new Error(
            "Save or discard Source changes to edit these values.",
          );
        return api(
          path,
          SceneVariablesSchema,
          json("PUT", {
            composition,
            clipId,
            id,
            value,
            expectedVersion: snapshot.version,
          }),
        );
      });
      setSnapshot(next);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
      setGeneration((value) => value + 1);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  const fields = snapshot?.declarations.filter(
    (variable) => VariableIdSchema.safeParse(variable.id).success,
  );
  const section = useRef<HTMLElement>(null);
  const typeInto = useTextEdit((state) => state.clipId === clipId);
  // A clip just placed from the Library opens on its first field, ready for its words.
  useEffect(() => {
    if (!typeInto || (!snapshot && !error)) return;
    useTextEdit.setState({ clipId: null });
    const field = section.current?.querySelector<HTMLInputElement>(
      "input.inspector-variable-text:not(:disabled)",
    );
    if (field) focusByKeyboard(field);
  }, [typeInto, snapshot, error]);
  if (!error && !fields?.length) return null;
  return (
    <section
      ref={section}
      className="inspector-section inspector-variables"
      aria-label="Scene variables"
    >
      <h3>Scene variables</h3>
      {error && (
        <p className="inspector-warning" role="status">
          {error}
        </p>
      )}
      {sourceBusy && (
        <p className="inspector-warning" role="status">
          Save or discard Source changes to edit these values.
        </p>
      )}
      {snapshot &&
        fields?.map((variable) => {
          const value = snapshot.values[variable.id];
          const overridden = Object.hasOwn(snapshot.values, variable.id);
          return (
            <div
              key={variable.id}
              className="inspector-field"
              data-overridden={overridden || undefined}
            >
              <span className="inspector-label">{variable.label}</span>
              <div className="inspector-value">
                <VariableControl
                  variable={variable}
                  value={value ?? variableDefaultValue(variable)}
                  imageComposition="index.html"
                  disabled={blocked}
                  onChange={(next) => void save(variable.id, next)}
                />
                {overridden && (
                  <button
                    type="button"
                    aria-label={`Reset ${variable.label}`}
                    title="Inherit the scene default"
                    disabled={blocked}
                    onClick={() => void save(variable.id, null)}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
          );
        })}
    </section>
  );
}

function VariableControl({
  variable,
  value,
  onChange,
  disabled = false,
  imageComposition,
}: {
  variable: CompositionVariable;
  value: VariableValue;
  onChange(value: VariableValue): void;
  disabled?: boolean;
  imageComposition?: string;
}) {
  switch (variable.type) {
    case "image":
      return (
        <ImageVariableMenu
          label={variable.label}
          value={String(value)}
          onChange={onChange}
          composition={imageComposition}
          disabled={disabled}
        />
      );
    case "font":
      return (
        <FontVariableMenu
          label={variable.label}
          value={String(value)}
          onChange={onChange}
          disabled={disabled}
        />
      );
    case "string":
      return (
        <DraftField
          label={variable.label}
          className="inspector-variable-text"
          value={String(value)}
          disabled={disabled}
          parse={(text) => text}
          onCommit={onChange}
        />
      );
    case "number":
      return (
        <DraftField
          label={variable.label}
          className="inspector-number"
          value={String(value)}
          disabled={disabled}
          parse={(text) => {
            const number = Number(text.trim());
            if (!text.trim() || !Number.isFinite(number))
              throw new Error(`Enter a number for ${variable.label}.`);
            return String(number);
          }}
          onCommit={(text) => onChange(Number(text))}
        />
      );
    case "color":
      return (
        <ColourFields
          label={variable.label}
          value={String(value).toLowerCase()}
          disabled={disabled}
          onCommit={onChange}
        />
      );
    case "boolean":
      return (
        <input
          type="checkbox"
          aria-label={variable.label}
          checked={value === true}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          onKeyDown={(event) => event.stopPropagation()}
        />
      );
    case "enum":
      return (
        <SelectMenu
          label={variable.label}
          value={String(value)}
          options={variable.options}
          disabled={disabled}
          onChange={onChange}
        />
      );
  }
}

/** A variable id from a clip's: letters, digits, - and _, unused in this composition. */
function freeId(base: string, taken: readonly CompositionVariable[]) {
  const stem =
    base
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^[^A-Za-z_]+/, "")
      .slice(0, 56) || "variable";
  let id = stem;
  for (let n = 2; taken.some((item) => item.id === id); n++)
    id = `${stem}-${n}`;
  return id;
}

/** A new variable's label: the clip's name, cut to leave room for what it sets. */
const labelFor = (name: string, sets: string) =>
  `${name.slice(0, MAX_LABEL - sets.length - 1)} ${sets}`;

export function BindImageVariable({
  projectId,
  clip,
  name,
  disabled,
}: {
  projectId: string;
  clip: Clip;
  name: string;
  disabled: boolean;
}) {
  const state = useVariables((store) => store.state);
  const files = useWorkspace((store) => store.fileChanges);
  if (!state || clip.sourceRestrictions?.imageVariable) return null;
  const current = clip.variableBindings?.image;
  const options = state.declarations
    .filter(({ type }) => type === "image")
    .map(({ id, label }) => ({ value: id, label: `${label} (${id})` }));
  const src = clip.src;
  const local = src && localMediaPath(state.composition, src);
  const resolved = src && previewMediaPath(state.composition, src, files);
  const value =
    src && resolved && resolved !== local && !/[?#]/.test(src)
      ? sourceUrl(state.composition, resolved)
      : src;
  const declaration = VariableDeclarationSchema.safeParse({
    type: "image",
    id: freeId(`${clip.id}-image`, state.declarations),
    label: labelFor(name, "image"),
    default: value,
  });
  if (!current && !declaration.success && !options.length) return null;
  if (!current || !options.some(({ value }) => value === current))
    options.unshift({
      value: current ?? "",
      label: current ?? "Choose variable",
    });
  if (!current && declaration.success)
    options.push({ value: "@new", label: "New variable…" });
  const bind = { clipId: clip.id, to: "image" } as const;
  return (
    <section className="inspector-section">
      <h3>Image</h3>
      <Row label="Source">
        <SelectMenu
          label="Image variable"
          value={current ?? ""}
          options={options}
          disabled={disabled}
          onChange={(id) => {
            if (id === "@new" && declaration.success)
              void declareVariable(projectId, declaration.data, bind);
            else if (id && id !== current)
              void bindVariable(projectId, id, bind);
          }}
        />
      </Row>
    </section>
  );
}

/** Binds words, colour or font to a declared variable, or creates one with the clip's value. */
export function BindVariable({
  projectId,
  clip,
  name,
}: {
  projectId: string;
  clip: Clip;
  name: string;
}) {
  const state = useVariables((store) => store.state);
  if (!state || clip.kind !== "element" || clip.title) return null;
  // One line of plain words: HyperFrames replaces only an element's own text, not its line breaks.
  const plain =
    clip.text !== null &&
    !clip.text.includes("\n") &&
    !clip.sourceRestrictions?.text;
  const words = plain && !clip.variableBindings?.text;
  const colour = clip.style.color;
  if (
    !words &&
    !colour &&
    !clip.style.fontFamily &&
    !clip.variableBindings?.text &&
    !clip.variableBindings?.color &&
    !clip.variableBindings?.font &&
    !state.declarations.some(({ type }) => type === "font")
  )
    return null;
  const targets = [
    {
      to: "text",
      row: "Words",
      type: "string",
      value: clip.text ?? "",
      allowed: words,
      create: words,
    },
    {
      to: "color",
      row: "Colour",
      type: "color",
      value: colour,
      allowed: plain && (!!colour || !!clip.variableBindings?.color),
      create: !!colour && !clip.variableBindings?.color,
    },
    {
      to: "font",
      row: "Font",
      type: "font",
      value: clip.style.fontFamily,
      allowed: plain,
      create: !!clip.style.fontFamily && !clip.variableBindings?.font,
    },
  ] as const;
  return targets.map(({ to, row, type, value, allowed, create }) => {
    const label = `${row} variable`;
    const current = clip.variableBindings?.[to];
    const available = state.declarations.filter(
      (variable) => variable.type === type,
    );
    if (!current && !create && (!allowed || !available.length)) return null;
    const binding = { clipId: clip.id, to };
    return (
      <Row key={to} label={row}>
        <SelectMenu
          label={label}
          value={current ?? ""}
          readOnly={!allowed && !create}
          options={[
            ...(!current ? [{ value: "", label: "Choose variable" }] : []),
            ...(current &&
            !available.some((variable) => variable.id === current)
              ? [{ value: current, label: current }]
              : []),
            ...(allowed
              ? available
              : available.filter(({ id }) => id === current)
            ).map((variable) => ({
              value: variable.id,
              label: `${variable.label} (${variable.id})`,
            })),
            ...(create ? [{ value: "@new", label: "New variable…" }] : []),
          ]}
          onChange={(id) => {
            if (id === "@new") {
              const declaration = VariableDeclarationSchema.safeParse({
                id: freeId(`${clip.id}-${to}`, state.declarations),
                type,
                label: labelFor(
                  name,
                  row === "Words" ? "text" : row.toLowerCase(),
                ),
                default: value,
              });
              if (!declaration.success)
                return showToast(declaration.error.issues[0]!.message);
              void declareVariable(projectId, declaration.data, binding);
            } else if (id) void bindVariable(projectId, id, binding);
          }}
        />
      </Row>
    );
  });
}
