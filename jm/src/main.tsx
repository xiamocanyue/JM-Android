import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import App from "./App";
import AppErrorBoundary from "./components/AppErrorBoundary";
import { initAccent } from "./settings/accent";
import { initTheme } from "./settings/theme";
import { initShell } from "./platform/shell";

initTheme();
initAccent();
// No-op unless the Android shell bridge is present.
initShell();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
