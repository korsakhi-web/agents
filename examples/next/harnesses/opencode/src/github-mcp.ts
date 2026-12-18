import type { Plugin } from "@opencode/plugin";

const OWNER = "korsakhi-web";
const REPOSITORY = "agents";
const REF = "experiment/opencode-free-runner";
const WORKFLOW = "opencode-harness-build.yml";
const API_VERSION = "2026-03-10";
const COOLDOWN_MS = 60_000;
const MAX_FILE_BYTES = 256 * 1024;
const ALLOWED_PREFIX = "examples/next/harnesses/opencode/";

const DISPATCH_KEY = "github:opencode-build:last-dispatch";
const RUN_ID_KEY = "github:opencode-build:last-run-id";

interface CooldownStorage {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
}

function headers(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": API_VERSION
  };
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function validatePath(path: string): string {
  if (
    !path.startsWith(ALLOWED_PREFIX) ||
    path.length > 240 ||
    path.includes("\\") ||
    /[\u0000-\u001f]/.test(path) ||
    path.split("/").some((part) =>
      part === "" || part === "." || part === ".."
    )
  ) {
    throw new Error(
      `Path is not allowed. Only files under ${ALLOWED_PREFIX} can be changed.`
    );
  }

  return path;
}

async function githubError(response: Response): Promise<never> {
  const detail = (await response.text()).slice(0, 1000);
  throw new Error(`GitHub API error (${response.status}): ${detail}`);
}

export function githubMcpPlugin(
  token: string | undefined,
  storage: CooldownStorage
): Plugin.Plugin {
  let dispatchInFlight = false;
  let writeInFlight = false;

  return {
    id: "example.github-integration",

    async setup(ctx) {
      if (!token) return;

      // Read-only GitHub repository tools.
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
          name: "write_github_file",
          description:
            "Create or update a UTF-8 source file in the fixed experiment branch. Only examples/next/harnesses/opencode/ is writable. Never modify workflow files or other repositories.",

          options: { codemode: false },

          input: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Repository-relative path under examples/next/harnesses/opencode/"
              },
              content: {
                type: "string",
                description: "Complete UTF-8 text content of the file"
              }
            },
            required: ["path", "content"],
            additionalProperties: false
          },

          async execute(input) {
            if (writeInFlight) {
              throw new Error("Another GitHub file update is in progress.");
            }

            if (
              typeof input !== "object" ||
              input === null ||
              Array.isArray(input)
            ) {
              throw new Error("Input must contain a valid path and content.");
            }

            const record = input as Record<string, unknown>;
            const rawPath = record.path;
            const content = record.content;

            if (typeof rawPath !== "string" || typeof content !== "string") {
              throw new Error("Both path and content must be strings.");
            }

            const path = validatePath(rawPath);
            const bytes = new TextEncoder().encode(content);

            if (bytes.byteLength > MAX_FILE_BYTES) {
              throw new Error("File exceeds the 256 KiB safety limit.");
            }

            writeInFlight = true;

            try {
              const encodedPath = path
                .split("/")
                .map(encodeURIComponent)
                .join("/");

              const url =
                `https://api.github.com/repos/${OWNER}/${REPOSITORY}/contents/${encodedPath}`;

              const baseHeaders = headers(token);
              let sha: string | undefined;

              const current = await fetch(
                `${url}?ref=${encodeURIComponent(REF)}`,
                { headers: baseHeaders }
              );

              if (current.status === 200) {
                const existing = await current.json() as { sha?: string };
                if (!existing.sha) {
                  throw new Error("GitHub did not return the existing file SHA.");
                }
                sha = existing.sha;
              } else if (current.status !== 404) {
                await githubError(current);
              }

              const body: Record<string, string> = {
                message: `OpenCode update: ${path}`,
                content: encodeBase64(bytes),
                branch: REF
              };

              if (sha) body.sha = sha;

              const response = await fetch(url, {
                method: "PUT",
                headers: {
                  ...baseHeaders,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify(body)
              });

              if (response.status !== 200 && response.status !== 201) {
                await githubError(response);
              }

              const result = await response.json() as {
                commit?: { sha?: string; html_url?: string };
              };

              return {
                content: [
                  sha ? "File updated." : "File created.",
                  `Path: ${path}`,
                  `Branch: ${REF}`,
                  result.commit?.sha ? `Commit: ${result.commit.sha}` : "",
                  result.commit?.html_url ?? ""
                ].filter(Boolean).join("\n")
              };
            } finally {
              writeInFlight = false;
            }
          }
        });

        editor.add({
          name: "dispatch_opencode_build",
          description:
            "Run only the predefined OpenCode Harness validation workflow on the fixed experiment branch. This workflow does not deploy to Cloudflare.",

          options: { codemode: false },

          input: {
            type: "object",
            properties: {},
            additionalProperties: false
          },

          async execute(_input, context) {
            if (dispatchInFlight) {
              throw new Error("A build dispatch is already in progress.");
            }

            const now = Date.now();
            const last = storage.get<number>(DISPATCH_KEY);

            if (last !== undefined && now - last < COOLDOWN_MS) {
              throw new Error("Build cooldown active. Retry after 60 seconds.");
            }

            dispatchInFlight = true;

            try {
              const response = await fetch(
                `https://api.github.com/repos/${OWNER}/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`,
                {
                  method: "POST",
                  headers: {
                    ...headers(token),
                    "Content-Type": "application/json"
                  },
                  body: JSON.stringify({ ref: REF }),
                  signal: context.signal
                }
              );

              if (response.status !== 200) {
                await githubError(response);
              }

              const result = await response.json() as {
                workflow_run_id?: number;
                html_url?: string;
              };

              if (!result.workflow_run_id) {
                throw new Error("GitHub did not return a workflow run ID.");
              }

              storage.put(DISPATCH_KEY, Date.now());
              storage.put(RUN_ID_KEY, result.workflow_run_id);

              return {
                content:
                  `Build queued. Run ID: ${result.workflow_run_id}. ${result.html_url ?? ""} No Cloudflare deployment was requested.`
              };
            } finally {
              dispatchInFlight = false;
            }
          }
        });

        editor.add({
          name: "get_opencode_build_status",
          description:
            "Get the status and result of the most recently dispatched OpenCode Harness validation workflow.",

          options: { codemode: false },

          input: {
            type: "object",
            properties: {},
            additionalProperties: false
          },

          async execute() {
            const runId = storage.get<number>(RUN_ID_KEY);

            if (runId === undefined) {
              throw new Error("No OpenCode build has been dispatched yet.");
            }

            const response = await fetch(
              `https://api.github.com/repos/${OWNER}/${REPOSITORY}/actions/runs/${runId}`,
              { headers: headers(token) }
            );

            if (!response.ok) {
              await githubError(response);
            }

            const result = await response.json() as {
              status: string;
              conclusion: string | null;
              html_url: string;
              created_at: string;
              updated_at: string;
            };

            return {
              content: [
                `Run ID: ${runId}`,
                `Status: ${result.status}`,
                `Conclusion: ${result.conclusion ?? "not finished"}`,
                `Created: ${result.created_at}`,
                `Updated: ${result.updated_at}`,
                result.html_url
              ].join("\n")
            };
          }
        });
      });
    }
  };
}
