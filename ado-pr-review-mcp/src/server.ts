import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Diff from "diff";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// ---- Config from env ----
const ADO_ORG_URL = process.env.ADO_ORG_URL!; // e.g. https://dev.azure.com/<org>
const ADO_PROJECT = process.env.ADO_PROJECT!; // project name
const ADO_PAT = process.env.ADO_PAT!;         // PAT
const CODING_STANDARD_PATH = process.env.CODING_STANDARD_PATH!; // full path on disk

// Debug log file (always written - remove when done debugging)
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEBUG_LOG = path.join(__dirname, "..", "mcp-debug.log");
async function debugLog(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  await fs.appendFile(DEBUG_LOG, line).catch(() => {});
}

if (!ADO_ORG_URL || !ADO_PROJECT || !ADO_PAT || !CODING_STANDARD_PATH) {
  const err = "Missing env vars: ADO_ORG_URL, ADO_PROJECT, ADO_PAT, CODING_STANDARD_PATH";
  debugLog(err);
  console.error(err);
  process.exit(1);
}

function adoAuthHeader(pat: string) {
  // Basic base64(":PAT")
  const token = Buffer.from(`:${pat}`).toString("base64");
  return { Authorization: `Basic ${token}` };
}

async function adoFetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      ...adoAuthHeader(ADO_PAT),
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`ADO request failed ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

async function adoPostJson<T>(url: string, body: any): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      ...adoAuthHeader(ADO_PAT),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`ADO POST failed ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

// ---- MCP server ----
const server = new McpServer({
  name: "azure-devops-pr-review",
  version: "0.1.0",
});

// Tool: read coding standard from disk
server.registerTool(
  "read_coding_standard",
  { description: "Read coding standard markdown from disk." },
  async () => {
    const full = path.resolve(CODING_STANDARD_PATH);
    const content = await fs.readFile(full, "utf-8");
    return {
      content: [
        { type: "text", text: content },
      ],
    };
  }
);

// Tool: list active PRs for a repository
server.registerTool(
  "list_active_prs",
  {
    description: "List active pull requests for a repository.",
    inputSchema: {
      repositoryId: z.string().describe("Repo ID or repo name (works if your org allows name in URL)."),
      top: z.number().int().min(1).max(100).default(25),
    },
  },
  async ({ repositoryId, top }) => {
    // GET .../_apis/git/repositories/{repoId}/pullrequests?searchCriteria.status=active
    const url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/pullrequests?searchCriteria.status=active&$top=${top}&api-version=7.1`;

    const data = await adoFetchJson<any>(url);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

// Tool: create PR thread (comment)
server.registerTool(
  "create_pr_thread",
  {
    description: "Create a pull request thread (review comment).",
    inputSchema: {
      repositoryId: z.string(),
      pullRequestId: z.number().int(),
      comment: z.string(),
    },
  },
  async ({ repositoryId, pullRequestId, comment }) => {
    // POST .../pullRequests/{pullRequestId}/threads
    const url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/pullRequests/${pullRequestId}/threads?api-version=7.1`;

    // Minimal thread body (non-inline). Inline requires "threadContext"/positions and is more involved.
    const body = {
      comments: [{ parentCommentId: 0, content: comment, commentType: 1 }],
      status: 1,
    };

    const result = await adoPostJson<any>(url, body);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  }
);

// Tool: get a single pull request by ID
server.registerTool(
  "get_pr",
  {
    description: "Get pull request details by ID. Pull request ID is unique within the project.",
    inputSchema: {
      pullRequestId: z.number().int().describe("The pull request ID."),
    },
  },
  async ({ pullRequestId }) => {
    const url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/pullrequests/${pullRequestId}?api-version=7.1`;
    const data = await adoFetchJson<any>(url);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

// Tool: get PR diff (changed files between source and target)
server.registerTool(
  "get_pr_diff",
  {
    description: "Get the diff (list of changed files) for a pull request. Uses lastMergeSourceCommit and lastMergeTargetCommit.",
    inputSchema: {
      repositoryId: z.string().describe("Repo ID or name."),
      pullRequestId: z.number().int(),
    },
  },
  async ({ repositoryId, pullRequestId }) => {
    // First get PR to obtain commit IDs
    const prUrl =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/pullrequests/${pullRequestId}?api-version=7.1`;
    const pr = await adoFetchJson<any>(prUrl);
    const targetCommit = pr?.lastMergeTargetCommit?.commitId;
    const sourceCommit = pr?.lastMergeSourceCommit?.commitId;
    if (!targetCommit || !sourceCommit) {
      return { content: [{ type: "text", text: "PR has no merge commits yet (may be empty or not ready)." }] };
    }
    const diffUrl =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/diffs/commits?baseVersion=${encodeURIComponent(targetCommit)}` +
      `&baseVersionType=commit` +
      `&targetVersion=${encodeURIComponent(sourceCommit)}` +
      `&targetVersionType=commit` +
      `&api-version=7.1`;
    const data = await adoFetchJson<any>(diffUrl);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

// Tool: list PR threads (review comments)
server.registerTool(
  "get_pr_threads",
  {
    description: "List all comment threads for a pull request.",
    inputSchema: {
      repositoryId: z.string(),
      pullRequestId: z.number().int(),
    },
  },
  async ({ repositoryId, pullRequestId }) => {
    const url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/pullRequests/${pullRequestId}/threads?api-version=7.1`;
    const data = await adoFetchJson<any>(url);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

// Tool: list PR iterations
server.registerTool(
  "get_pr_iterations",
  {
    description: "List iterations (pushes) for a pull request. Each push creates a new iteration.",
    inputSchema: {
      repositoryId: z.string(),
      pullRequestId: z.number().int(),
      includeCommits: z.boolean().optional().default(true),
    },
  },
  async ({ repositoryId, pullRequestId, includeCommits }) => {
    const url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/pullRequests/${pullRequestId}/iterations` +
      `?includeCommits=${includeCommits}&api-version=7.1`;
    const data = await adoFetchJson<any>(url);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  }
);

// Tool: get file content from repository
server.registerTool(
  "get_file_content",
  {
    description: "Get file content from a repository. Path is relative to repo root (e.g. src/index.ts).",
    inputSchema: {
      repositoryId: z.string(),
      path: z.string().describe("File path relative to repo root."),
      version: z.string().optional().describe("Branch name, commit SHA, or tag. Omit for default branch."),
      versionType: z.enum(["branch", "commit", "tag"]).optional().describe("Type of version. Default: branch if version looks like branch name, else commit."),
    },
  },
  async ({ repositoryId, path: filePath, version, versionType }) => {
    let url =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
      `/items?path=${encodeURIComponent(filePath)}` +
      `&includeContent=true` +
      `&api-version=7.1`;
    if (version) {
      const vType = versionType ?? (/^[0-9a-fA-F]{40}$/.test(version) ? "commit" : "branch");
      url += `&versionDescriptor.version=${encodeURIComponent(version)}&versionDescriptor.versionType=${vType}`;
    }
    const res = await fetch(url, {
      headers: {
        ...adoAuthHeader(ADO_PAT),
        "Accept": "application/json",
      },
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`ADO request failed ${res.status}: ${errText}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const bodyText = await res.text();
    let actualContent: string;
    if (contentType.includes("application/json")) {
      const data = JSON.parse(bodyText) as Record<string, unknown>;
      const raw = data?.content ?? (Array.isArray(data?.value) ? (data.value as unknown[])[0] : undefined);
      const c = (raw as Record<string, unknown>)?.content ?? raw;
      actualContent = typeof c === "string" ? c : c != null ? String(c) : `(No content in response: ${bodyText})`;
    } else {
      actualContent = bodyText;
    }
    const response: { path: string; content: string; encoding: string } = {
      path: filePath,
      content: actualContent,
      encoding: "utf-8",
    };
    return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
  }
);

// Helper: fetch file content at a specific commit
async function fetchFileAtCommit(repositoryId: string, filePath: string, commitId: string): Promise<string> {
  const url =
    `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
    `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
    `/items?path=${encodeURIComponent(filePath)}` +
    `&includeContent=true` +
    `&versionDescriptor.version=${encodeURIComponent(commitId)}` +
    `&versionDescriptor.versionType=commit` +
    `&api-version=7.1`;
  const res = await fetch(url, {
    headers: { ...adoAuthHeader(ADO_PAT), Accept: "application/json" },
  });
  if (res.status === 404) return "";
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ADO request failed ${res.status}: ${errText}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  const bodyText = await res.text();
  if (contentType.includes("application/json")) {
    const data = JSON.parse(bodyText) as Record<string, unknown>;
    const raw = data?.content ?? (Array.isArray(data?.value) ? (data.value as unknown[])[0] : undefined);
    const c = (raw as Record<string, unknown>)?.content ?? raw;
    return typeof c === "string" ? c : c != null ? String(c) : "";
  }
  return bodyText;
}

// Tool: get unified diff for a specific file in a pull request
server.registerTool(
  "get_file_diff",
  {
    description: "Get the unified diff for a specific file in a pull request. Shows line-by-line changes between target and source branches.",
    inputSchema: {
      repositoryId: z.string(),
      pullRequestId: z.number().int(),
      path: z.string().describe("File path relative to repo root (e.g. src/app.ts)."),
    },
  },
  async ({ repositoryId, pullRequestId, path: filePath }) => {
    const prUrl =
      `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
      `/_apis/git/pullrequests/${pullRequestId}?api-version=7.1`;
    const pr = await adoFetchJson<any>(prUrl);
    const targetCommit = pr?.lastMergeTargetCommit?.commitId;
    const sourceCommit = pr?.lastMergeSourceCommit?.commitId;
    if (!targetCommit || !sourceCommit) {
      return { content: [{ type: "text", text: JSON.stringify({ path: filePath, content: "PR has no merge commits yet.", encoding: "utf-8" }, null, 2) }] };
    }
    let oldContent: string;
    let newContent: string;
    try {
      [oldContent, newContent] = await Promise.all([
        fetchFileAtCommit(repositoryId, filePath, targetCommit),
        fetchFileAtCommit(repositoryId, filePath, sourceCommit),
      ]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: JSON.stringify({ path: filePath, content: `Error: ${msg}`, encoding: "utf-8" }, null, 2) }] };
    }
    const patch = Diff.createTwoFilesPatch(
      `a/${filePath}`,
      `b/${filePath}`,
      oldContent,
      newContent,
      `(target @ ${targetCommit.slice(0, 7)})`,
      `(source @ ${sourceCommit.slice(0, 7)})`
    );
    const response = { path: filePath, content: patch, encoding: "utf-8" };
    return { content: [{ type: "text", text: JSON.stringify(response, null, 2) }] };
  }
);

async function main() {
  await debugLog("Starting MCP server...");
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await debugLog("MCP server connected, listening");
}

main().catch(async (e) => {
  await debugLog(`Fatal error: ${e instanceof Error ? e.message : String(e)}`);
  console.error(e);
  process.exit(1);
});