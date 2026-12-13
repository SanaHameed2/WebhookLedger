import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "playwright-report/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "no-console": "error",
      // SQL injection guard: raw string-built SQL is banned outside migrations.
      "no-restricted-syntax": [
        "error",
        {
          selector: "TemplateLiteral[expressions.length>0][quasis.0.value.raw=/^\\s*(SELECT|INSERT|UPDATE|DELETE)\\b/i]",
          message: "Do not interpolate values into SQL. Use parameterized queries ($1, $2...).",
        },
      ],
    },
  },
  {
    // Plain Node scripts: Node globals, and process.stdout instead of console.
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { process: "readonly", URL: "readonly" } },
  },
  {
    // Tests build SQL from static, hard-coded table names only (never user input).
    files: ["tests/**/*.ts", "**/*.test.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
);
