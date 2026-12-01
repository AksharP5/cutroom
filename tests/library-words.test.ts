import { expect, test } from "bun:test";
import { bindSceneWords } from "../src/server/library/textFields";
import { sourceVariables } from "../src/server/timeline/composition";
import { VariableIdSchema } from "../src/shared/variables";

// The shape of the registry's lower thirds: words written into the scene, no variables.
const lowerThird = (script = "") => `<!doctype html>
<html><head><style>#root .lt-name { font-size: 52px; }</style></head>
<body><div id="root" data-composition-id="lt-clean-bar" data-width="1920" data-height="1080" data-start="0" data-duration="4.8">
<div id="lt-clip" class="clip" data-start="0" data-duration="4.8" data-track-index="0">
<div id="lt" class="lt"><div id="lt-tab"></div><div class="lt-body">
<div id="lt-name" class="lt-name">Dr. Maya Chen</div>
<div id="lt-role" class="lt-role">Host · Neuroscientist</div>
</div></div></div>
<script>${script}</script>
</div></body></html>`;

const declared = (html: string) =>
  sourceVariables(html, "sub-composition").declarations;

test("a lower third's words become per-placement fields that show what it showed", () => {
  const html = bindSceneWords(lowerThird(), "compositions/lt-clean-bar.html");
  expect(declared(html)).toEqual([
    { id: "lt-name", type: "string", label: "Name", default: "Dr. Maya Chen" },
    {
      id: "lt-role",
      type: "string",
      label: "Role",
      default: "Host · Neuroscientist",
    },
  ]);
  expect(html).toContain(
    `<div id="lt-name" class="lt-name" data-var-text="lt-name">Dr. Maya Chen</div>`,
  );
  // The same item binds to the same bytes, so a second use still shares the project's copy.
  expect(bindSceneWords(lowerThird(), "compositions/lt-clean-bar.html")).toBe(
    html,
  );
});

test("words a script writes, and scenes with their own text variables, are left alone", () => {
  const scripted = bindSceneWords(
    lowerThird(`document.getElementById("lt-name").textContent = "Live";`),
    "compositions/lt-clean-bar.html",
  );
  expect(declared(scripted).map(({ id }) => id)).toEqual(["lt-role"]);

  const own = lowerThird().replace(
    'data-duration="4.8">',
    `data-duration="4.8" data-composition-variables='[{"id":"who","type":"string","label":"Who","default":"A"}]'>`,
  );
  expect(bindSceneWords(own, "compositions/lt-clean-bar.html")).toBe(own);
});

test("ids that are an object's own built-in names are refused, since values are keyed by id", () => {
  for (const id of ["__proto__", "constructor", "toString"])
    expect(VariableIdSchema.safeParse(id).success).toBe(false);
  expect(VariableIdSchema.safeParse("lt-name").success).toBe(true);
});
