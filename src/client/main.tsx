import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react";
import "./styles.css";
import { App } from "./App";
import { watchPointerFocus } from "./pointerFocus";

const root = document.getElementById("root");
if (!root) throw new Error("The application root is missing.");

// While an input method is composing, Enter picks its word and Esc drops it: no field or shortcut
// hears them. Safari reports the key that ends a composition as 229 without isComposing.
window.addEventListener(
  "keydown",
  (event) => {
    if (event.isComposing || event.keyCode === 229)
      event.stopImmediatePropagation();
  },
  true,
);
watchPointerFocus();
createRoot(root).render(
  <StrictMode>
    <IconContext.Provider value={{ size: 16, weight: "regular" }}>
      <App />
    </IconContext.Provider>
  </StrictMode>,
);
