// Studio reads and writes through the controller. Only these files, and the
// tests, may import the Supabase client. Take a file off once it no longer does.
const STUDIO_FILES_USING_SUPABASE = [
  // The client, and the session that the rest of Studio reads.
  "lib/supabaseClient.ts",
  "auth/session.ts",
  // Starting and ending a session. auth/pkce.ts, auth/otherAccountLink.ts and
  // providers/authSessionRecovery.ts have a part in it too, but do not import
  // the client: they are given it, or ask Supabase's sign-in service with fetch.
  "providers/AuthProvider.tsx",
  "screens/CliLoginPage.tsx",
  "screens/LoginPage.tsx",
  "screens/login/useNativeGithubAuth.ts",
  // Files in Supabase Storage.
  "lib/chatAttachments.ts",
  "lib/identityImages.ts",
  // Not behind the controller yet: a person's own profile (until every
  // controller has a route for it), the newsletter form, who is typing, and the
  // runs of a Studio without a controller.
  "profile/ProfileProvider.tsx",
  "screens/NewsPage.tsx",
  "screens/studio/components/ChatPanel.tsx",
  "services/runService.ts"
].map((file) => `packages/frontend/src/${file}`);

const USE_THE_CONTROLLER =
  "Studio reads and writes through the controller: use or add a route there. " +
  "The signed-in person's session is in packages/frontend/src/auth/session.ts. " +
  "The files that may import the Supabase client are listed in .eslintrc.cjs. " +
  "Its types are free with `import type`.";

module.exports = {
  root: true,
  env: {
    browser: true,
    es2021: true
  },
  extends: [
    "eslint:recommended",
    "plugin:@typescript-eslint/recommended"
  ],
  parser: "@typescript-eslint/parser",
  parserOptions: {
    ecmaVersion: "latest",
    sourceType: "module"
  },
  plugins: ["@typescript-eslint", "react-hooks"],
  settings: {
    react: {
      version: "detect"
    }
  },
  rules: {
    "react-hooks/rules-of-hooks": "error",
    "react-hooks/exhaustive-deps": "warn"
  },
  overrides: [
    {
      files: ["packages/frontend/src/**/*.{ts,tsx}"],
      excludedFiles: ["**/__tests__/**", "**/*.test.{ts,tsx}", ...STUDIO_FILES_USING_SUPABASE],
      rules: {
        "@typescript-eslint/no-restricted-imports": [
          "error",
          {
            patterns: [
              { group: ["@supabase/*"], message: USE_THE_CONTROLLER, allowTypeImports: true },
              {
                group: ["**/supabaseClient", "**/supabaseClient.*"],
                // Any file may ask whether Studio was built with a sign-in.
                importNamePattern: "^(?!hasSupabaseConfig$)",
                message: USE_THE_CONTROLLER
              }
            ]
          }
        ],
        "no-restricted-syntax": [
          "error",
          {
            selector: "ImportExpression[source.value=/supabaseClient(\\.[a-z]+)?$|^@supabase/]",
            message: USE_THE_CONTROLLER
          },
          {
            // The key from the settings, and the client on window, which is
            // there for the desktop app and the browser tests.
            selector: "Identifier[name=/^(VITE_SUPABASE_ANON_KEY|__INSTAFY_SUPABASE__)$/]",
            message: USE_THE_CONTROLLER
          }
        ]
      }
    }
  ]
};
