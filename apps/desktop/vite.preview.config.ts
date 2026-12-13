import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

import { LOCAL_ORIGIN } from "./src/main/Navigation.ts";
import { localModule, localRequest } from "./src/main/preview/Window.ts";

// Renderer only. There is deliberately no command to launch or package Electron.
export default defineConfig({
  root: "src/ui/preview",
  base: "./",
  publicDir: false,
  plugins: [
    react(),
    {
      name: "check-local-preview",
      generateBundle(_, bundle) {
        for (const id of this.getModuleIds()) {
          if (!localModule(id)) this.error(`Unexpected preview import: ${id}`);
        }
        for (const file of Object.keys(bundle)) {
          const kind =
            file === "index.html" ? "mainFrame" : file.endsWith(".js") ? "script" : "stylesheet";
          if (!localRequest(LOCAL_ORIGIN + "/" + file, "GET", kind)) {
            this.error(`Unexpected preview file: ${file}`);
          }
        }
      },
    },
  ],
  build: {
    outDir: "../../../dist/preview",
    emptyOutDir: true,
    modulePreload: false,
  },
});
