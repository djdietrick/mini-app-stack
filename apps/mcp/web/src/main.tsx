import React from "react";
import ReactDOM from "react-dom/client";
import { AuthGate } from "@stack/auth-ui";
import { StackAuthProvider } from "./authProvider";
import { App } from "./App";
import "./index.css";

/**
 * The consent page Claude sends people to when they add the connector. It is
 * an ordinary stack SPA behind <AuthGate>, so signing in here is the same
 * sign-in as Crate or Pantry. Deliberately not installable (no manifest or
 * service worker): it is a page you pass through, not an app.
 */
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StackAuthProvider>
      <AuthGate>
        <App />
      </AuthGate>
    </StackAuthProvider>
  </React.StrictMode>,
);
