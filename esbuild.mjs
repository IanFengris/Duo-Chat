import { build } from "esbuild";
await build({
  entryPoints: ["src/extension.ts"], bundle: true, platform: "node", format: "cjs", outfile: "dist/extension.js", external: ["vscode"],
  // The SDK uses import.meta.url; it does not exist in the CJS bundle.
  banner: { js: 'const import_meta_url = require("url").pathToFileURL(__filename).href;' },
  define: { "import.meta.url": "import_meta_url" },
});
await build({ entryPoints: ["src/ui/webview/main.ts"], bundle: true, format: "iife", outfile: "dist/webview.js" });
