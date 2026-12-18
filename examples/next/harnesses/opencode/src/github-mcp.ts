import type { Plugin } from "@opencode/plugin";

const OWNER = "korsakhi-web";
const REPOSITORY = "agents";
const WORKFLOW = "opencode-harness-build.yml";
const REF = "experiment/opencode-free-runner";
const COOLDOWN_MS = 60_000;
const KEY = "github:opencode-build:last-dispatch";

interface CooldownStorage {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
}

export function githubMcpPlugin(
  token: string | undefined,
  storage: CooldownStorage
): Plugin.Plugin {
  let inFlight = false;

  return {
    id: "example.github-integration",

    async setup(ctx) {
      if (!token) return;

      await ctx.mcp.transform((editor) => {
        editor.set("github-repos", {
          type: "remote",
          url: "https://api.githubcopilot.com/mcp/x/repos/readonly",
          oauth: false,
          headers: { Authorization: `Bearer ${token}` }
        });
      });

      await ctx.tool.transform((editor) => {
        editor.add({
          name: "dispatch_opencode_build",
          description:
            "Start only the predefined OpenCode Harness validation workflow on the experiment/opencode-free-runner branch. It does not deploy to Cloudflare.",

          options: { codemode: false },

          input: {
            type: "object",
            properties: {},
            additionalProperties: false
          },

          async execute(_input, context) {
            if (inFlight) {
              throw new Error("A build dispatch is already being processed.");
            }

            const now = Date.now();
            const last = storage.get<number>(KEY);

            if (last !== undefined && now - last < COOLDOWN_MS) {
              throw new Error("Build cooldown active. Retry after 60 seconds.");
            }

            inFlight = true;

            try {
              const response = await fetch(
                `https://api.github.com/repos/${OWNER}/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`,
                {
                  method: "POST",
                  headers: {
                    Accept: "application/vnd.github+json",
                    Authorization: `Bearer ${token}`,
                    "X-GitHub-Api-Version": "2026-03-10",
                    "Content-Type": "application/json"
                  },
                  body: JSON.stringify({ ref: REF }),
                  signal: context.signal
                }
              );

              const responseBody = await response.text();

              if (response.status !== 200 && response.status !== 204) {
                const detail = responseBody.slice(0, 1000);
                throw new Error(
                  `GitHub dispatch failed (${response.status}): ${detail}`
                );
              }

              storage.put(KEY, Date.now());

              let runId: number | undefined;
              let runUrl: string | undefined;

              if (responseBody) {
                try {
                  const payload = JSON.parse(responseBody) as {
                    workflow_run_id?: number;
                    html_url?: string;
                    run_url?: string;
                  };
                  runId = payload.workflow_run_id;
                  runUrl = payload.html_url ?? payload.run_url;
                } catch {
                  // Older API responses may have an empty or non-JSON body.
                }
              }

              return {
                content: [
                  `Build queued for ${OWNER}/${REPOSITORY} on ${REF}.`,
                  runId === undefined ? "" : `Run ID: ${runId}.`,
                  runUrl ?? "",
                  "No Cloudflare deployment was requested."
                ].filter(Boolean).join(" ")
              };
            } finally {
              inFlight = false;
            }
          }
        });
      });
    }
  };
}
