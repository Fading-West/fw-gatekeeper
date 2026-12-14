// Lets `node` run scripts that import domain/ (extensionless relative imports and a JSON import, as Vite allows).
// Usage: node --import ./scripts/ts-resolve.mjs scripts/<script>.ts
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && !/\.(?:[cm]?[jt]s|json)$/.test(specifier)) {
      try {
        return next(`${specifier}.ts`, context);
      } catch {
        // fall through to the normal resolution and its error
      }
    }
    const result = next(specifier, context);
    return result.url.endsWith(".json") ? { ...result, format: "json", importAttributes: { type: "json" } } : result;
  },
});
