"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const promises_1 = __importDefault(require("node:fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const zod_1 = require("zod");
const server_1 = require("@modelcontextprotocol/sdk/server");
// ---- Config from env ----
const ADO_ORG_URL = process.env.ADO_ORG_URL; // e.g. https://dev.azure.com/<org>
const ADO_PROJECT = process.env.ADO_PROJECT; // project name
const ADO_PAT = process.env.ADO_PAT; // PAT
const CODING_STANDARD_PATH = process.env.CODING_STANDARD_PATH; // full path on disk
if (!ADO_ORG_URL || !ADO_PROJECT || !ADO_PAT || !CODING_STANDARD_PATH) {
    console.error("Missing env vars: ADO_ORG_URL, ADO_PROJECT, ADO_PAT, CODING_STANDARD_PATH");
    process.exit(1);
}
function adoAuthHeader(pat) {
    // Basic base64(":PAT")
    const token = Buffer.from(`:${pat}`).toString("base64");
    return { Authorization: `Basic ${token}` };
}
async function adoFetchJson(url) {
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
    return (await res.json());
}
async function adoPostJson(url, body) {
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
    return (await res.json());
}
// ---- MCP server ----
const server = new server_1.McpServer({
    name: "azure-devops-pr-review",
    version: "0.1.0",
});
// Tool: read coding standard from disk
server.tool("read_coding_standard", "Read coding standard markdown from disk.", zod_1.z.object({}), async () => {
    const full = node_path_1.default.resolve(CODING_STANDARD_PATH);
    const content = await promises_1.default.readFile(full, "utf-8");
    return {
        content: [
            { type: "text", text: content },
        ],
    };
});
// Tool: list active PRs for a repository
server.tool("list_active_prs", "List active pull requests for a repository.", zod_1.z.object({
    repositoryId: zod_1.z.string().describe("Repo ID or repo name (works if your org allows name in URL)."),
    top: zod_1.z.number().int().min(1).max(100).default(25),
}), async ({ repositoryId, top }) => {
    // GET .../_apis/git/repositories/{repoId}/pullrequests?searchCriteria.status=active
    const url = `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
        `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
        `/pullrequests?searchCriteria.status=active&$top=${top}&api-version=7.1`;
    const data = await adoFetchJson(url);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
});
// Tool: create PR thread (comment)
server.tool("create_pr_thread", "Create a pull request thread (review comment).", zod_1.z.object({
    repositoryId: zod_1.z.string(),
    pullRequestId: zod_1.z.number().int(),
    comment: zod_1.z.string(),
}), async ({ repositoryId, pullRequestId, comment }) => {
    // POST .../pullRequests/{pullRequestId}/threads
    const url = `${ADO_ORG_URL}/${encodeURIComponent(ADO_PROJECT)}` +
        `/_apis/git/repositories/${encodeURIComponent(repositoryId)}` +
        `/pullRequests/${pullRequestId}/threads?api-version=7.1`;
    // Minimal thread body (non-inline). Inline requires "threadContext"/positions and is more involved.
    const body = {
        comments: [{ parentCommentId: 0, content: comment, commentType: 1 }],
        status: 1,
    };
    const result = await adoPostJson(url, body);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});
// TODO: add get_pr, get_pr_diff, list_pr_threads similarly.
async function main() {
    const transport = new server_1.StdioServerTransport();
    await server.connect(transport);
}
main().catch((e) => {
    console.error(e);
    process.exit(1);
});
//# sourceMappingURL=server.js.map