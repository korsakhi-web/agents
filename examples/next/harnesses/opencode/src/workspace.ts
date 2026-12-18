import type { Workspace } from "@cloudflare/computer";
import {
  createPiTools,
  type CreatePiToolsOptions
} from "@cloudflare/computer/tools/pi-ai";
import type { Plugin } from "@opencode/plugin";

const LOCAL_TOOLS = ["read", "write", "edit", "patch", "glob", "grep", "shell"];

const SYSTEM = `You are running inside a Cloudflare Durable Object.
The persistent /workspace filesystem supports reading, writing, editing,
listing, finding and searching files.
This Free deployment has no shell, terminal, npm or command execution.
Do not claim to run builds or tests.`;

export function workspacePlugin(
  workspace: Workspace,
  options: Omit<CreatePiToolsOptions, "workspace" | "exec" | "shell"> = {}
): Plugin.Plugin {
  const { tools, execute } = createPiTools({
    ...options,
    workspace,
    exec: {}
  });

  return {
    id: "example.workspace",
    async setup(ctx) {
      await ctx.agent.transform((editor) => {
        editor.update("build", (agent) => {
          agent.system = SYSTEM;
        });
      });

      await ctx.tool.transform((editor) => {
        for (const id of LOCAL_TOOLS) editor.remove(id);

        for (const tool of tools) {
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.parameters,
            options: { codemode: false },
            async execute(input, context) {
              const { content, isError } = await execute(
                { id: context.id, name: tool.name, arguments: input },
                { abortSignal: context.signal }
              );
              const text = content
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("\n");
              if (isError) throw new Error(text || \`\${tool.name} failed\`);
              return { content: text };
            }
          });
        }
      });
    }
  };
}
