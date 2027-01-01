import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // RSC boundary (docs/architecture.md §4): client leaves must never import
    // the DB layer, engine internals, or server-only env.
    files: ["src/components/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/db", "@/lib/db/*", "@/lib/config/env", "@/lib/scan/*", "@/lib/extract/*", "@/lib/pr/*"],
              message: "Client leaves must not import the DB layer, scan internals, or server env.",
            },
          ],
        },
      ],
    },
  },
  {
    // Invariant (docs/pr-engine.md §1): DocuDrift NEVER auto-merges. No merge
    // calls anywhere — grep-enforced here and asserted by a lint test.
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='merge']",
          message: "DocuDrift never auto-merges PRs (docs/pr-engine.md invariant).",
        },
      ],
    },
  },
  {
    ignores: [".next/**", "node_modules/**", "test/fixtures/**", "next-env.d.ts"],
  },
];

export default eslintConfig;
