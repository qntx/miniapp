import { builtinModules } from "node:module";

import { defineConfig } from "vite-plus";
import type { UserConfig } from "vite-plus";

import { fmt } from "@qntx/oxfmt";
import { config as lintConfig, merge } from "@qntx/oxlint";

// Universal layers run on browsers, WebViews, Hermes V1, Node, and Bun:
// Node builtins must not be imported outside validate/ and cli.ts.
const platformNeutralImports = {
  paths: builtinModules.map((name) => ({
    name,
    message: "Node builtin — this layer must stay platform-neutral",
  })),
  patterns: [
    {
      group: ["node:*"],
      message: "Node builtin — this layer must stay platform-neutral",
    },
  ],
};

// One-directional layer graph for packages/miniapp/src (AGENTS.md).
const LAYERS = {
  protocol: [],
  manifest: ["protocol"],
  client: ["protocol"],
  globals: ["protocol", "client"],
  host: ["protocol", "manifest"],
  testing: ["protocol", "client"],
  validate: ["protocol", "manifest"],
} as const;

const LAYER_NAMES = Object.keys(LAYERS).filter(
  (name): name is keyof typeof LAYERS => name in LAYERS,
);

const PACKAGE_ROOT = ["..", "../", "../index", "../index.ts"];

function layerPatterns(layer: keyof typeof LAYERS) {
  const allowed: ReadonlyArray<string> = LAYERS[layer];
  const message =
    allowed.length > 0
      ? `${layer} may only import ${allowed.join(", ")} (AGENTS.md layering)`
      : `${layer} is the leaf layer (AGENTS.md layering)`;
  const forbidden = LAYER_NAMES.filter((name) => name !== layer && !allowed.includes(name));
  return [
    {
      group: [...PACKAGE_ROOT, ...forbidden.flatMap((name) => [`../${name}`, `../${name}/**`])],
      message,
    },
  ];
}

const hermesRestrictedGlobals = [
  { name: "Buffer", message: "Node-only global — use Uint8Array" },
  { name: "process", message: "Node-only global — not available in browsers or Hermes" },
  { name: "global", message: "Node-only global — use globalThis" },
  { name: "require", message: "CJS-only — use import" },
  { name: "module", message: "CJS-only global" },
  { name: "__dirname", message: "CJS-only global" },
  { name: "__filename", message: "CJS-only global" },
  { name: "setImmediate", message: "Node-only global — use setTimeout" },
  { name: "clearImmediate", message: "Node-only global — use clearTimeout" },
  { name: "window", message: "browser-only global — use globalThis" },
  { name: "document", message: "browser-only global — use globalThis" },
  { name: "navigator", message: "browser-only global — use globalThis" },
  { name: "location", message: "browser-only global — use globalThis" },
  { name: "localStorage", message: "browser-only global — inject a store" },
  { name: "sessionStorage", message: "browser-only global — inject a store" },
];

const nodeCliRestrictedGlobals = hermesRestrictedGlobals.filter((item) => item.name !== "process");

const urlRestrictedProperties = [
  {
    object: "URL",
    property: "parse",
    message: "Use parseUrl from protocol (Hermes V1 / iOS < 18)",
  },
  {
    object: "URL",
    property: "canParse",
    message: "Use parseUrl from protocol (Hermes V1 / iOS < 18)",
  },
];

type OxlintOverride = (typeof lintConfig)["overrides"][number];

const layerOverrides: OxlintOverride[] = LAYER_NAMES.filter((layer) => layer !== "validate").map(
  (layer) => ({
    files: [`packages/miniapp/src/${layer}/**`],
    rules: {
      "eslint/no-restricted-imports": [
        "error",
        {
          paths: platformNeutralImports.paths,
          patterns: [...platformNeutralImports.patterns, ...layerPatterns(layer)],
        },
      ],
    },
  }),
);

const config: UserConfig = defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  test: {
    include: ["scripts/**/*.test.ts"],
  },
  lint: merge(lintConfig, {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: ["scripts/**", "packages/miniapp/scripts/**"],
        rules: {
          "eslint/no-console": "off",
          "eslint/no-await-in-loop": "off",
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
          "typescript/non-nullable-type-assertion-style": "off",
        },
      },
      {
        files: ["packages/miniapp/tests/**"],
        rules: {
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
          "typescript/non-nullable-type-assertion-style": "off",
        },
      },
      {
        files: ["packages/*/src/**"],
        rules: {
          // Hermes V1 lacks ES2023 immutable array methods; sort/reverse copies in place.
          "unicorn/no-array-sort": "off",
          "unicorn/no-array-reverse": "off",
          "eslint/no-restricted-globals": ["error", ...hermesRestrictedGlobals],
          "eslint/no-restricted-properties": ["error", ...urlRestrictedProperties],
          "eslint/no-restricted-imports": ["error", platformNeutralImports],
        },
      },
      {
        files: ["packages/miniapp/src/index.ts"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: platformNeutralImports.paths,
              patterns: [
                ...platformNeutralImports.patterns,
                {
                  group: [
                    "./host",
                    "./host/**",
                    "./manifest",
                    "./manifest/**",
                    "./testing",
                    "./testing/**",
                    "./validate",
                    "./validate/**",
                    "./cli",
                    "./cli.ts",
                  ],
                  message: "root entry must only export client and globals (AGENTS.md)",
                },
              ],
            },
          ],
        },
      },
      ...layerOverrides,
      {
        files: ["packages/miniapp/src/validate/**"],
        rules: {
          "eslint/no-restricted-globals": ["error", ...nodeCliRestrictedGlobals],
          "eslint/no-restricted-imports": [
            "error",
            { paths: [], patterns: layerPatterns("validate") },
          ],
        },
      },
      {
        files: ["packages/miniapp/src/cli.ts"],
        rules: {
          "eslint/no-restricted-globals": ["error", ...nodeCliRestrictedGlobals],
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [],
              patterns: [
                {
                  group: [
                    "./protocol",
                    "./protocol/**",
                    "./manifest",
                    "./manifest/**",
                    "./client",
                    "./client/**",
                    "./globals",
                    "./globals/**",
                    "./host",
                    "./host/**",
                    "./testing",
                    "./testing/**",
                  ],
                  message: "cli.ts may only import validate (AGENTS.md layering)",
                },
              ],
            },
          ],
        },
      },
    ],
  }),
  fmt: {
    ...fmt,
    ignorePatterns: [...fmt.ignorePatterns, "bun.lock", "vectors/**", "packages/miniapp/api/**"],
  },
  run: { cache: process.env["CI"] === undefined || process.env["CI"] === "" },
});

export default config;
