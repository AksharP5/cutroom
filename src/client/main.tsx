import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react";
import "./styles.css";
import { App } from "./App";
import { watchPointerFocus } from "./pointerFocus";

const root = document.getElementById("root");
if (!root) throw new Error("The application root is missing.");

watchPointerFocus();
createRoot(root).render(
  <StrictMode>
    <IconContext.Provider value={{ size: 16, weight: "regular" }}>
      <App />
    </IconContext.Provider>
  </StrictMode>,
);
