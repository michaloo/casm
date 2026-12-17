import { testHome } from "./config.ts";
import { readFileSync } from "node:fs";
import type { Agent } from "@casm/protocol";
import { test, expect } from "./fixtures.ts";

test("same-server/project nesting preserves selectable rows and excludes unrelated parents", async ({ page }) => {
  await page.routeWebSocket(/.*/, (socket) => {
    const server = socket.connectToServer();
    const methods = new Map<number, string>();
    let serverId = "";
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      methods.set(message.id, message.method);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (methods.get(message.id) === "server.info" && message.result) serverId = message.result.id;
      if (methods.get(message.id) === "agent.list" && message.result) {
        const agents = message.result.agents;
        const find = (name: string) => agents.find((agent: any) => agent.name === name);
        const parent = (child: string, target: string, identity = serverId) => {
          find(child).parent = { serverId: identity, agentId: find(target).id, host: "misleading display hint" };
        };
        parent("Agent 01", "Agent 00");
        parent("Agent 02", "Agent 01");
        parent("Agent 03", "Agent 00", "different-server");
        parent("Agent 04", "Visual review");
        parent("Agent 05", "Agent 06");
        parent("Agent 06", "Agent 05");
        find("Agent 07").parent = { serverId, agentId: "unknown-parent" };
      }
      socket.send(JSON.stringify(message));
    });
  });
  await page.goto("/");
  await page.getByLabel("Server token").fill(readFileSync(`${testHome}/web-token`, "utf8"));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Show \d+ more chats/ }).click();
  for (let i = 0; i < 8; i++) {
    const name = `Agent ${String(i).padStart(2, "0")}`;
    const row = page.getByRole("button", { name: new RegExp(name) });
    await expect(row).toHaveAttribute("data-depth", String(i === 1 ? 1 : i === 2 ? 2 : 0));
    await expect(row.locator(".provider-icon")).toHaveCount(1);
    await expect(row.locator(".agent-model")).toHaveCount(1);
    await row.click();
    await expect(page.locator("main header strong")).toHaveText(name);
  }
  await expect(page.getByRole("button", { name: /Visual review/ })).toHaveAttribute("data-depth", "0");
  await expect(page.getByText(/\d+ casm agents|from Test host/)).toHaveCount(0);
});

test("recent and attention previews show the ancestors of matching conversations", async ({ page }) => {
  await page.routeWebSocket(/.*/, (socket) => {
    const server = socket.connectToServer();
    const requests = new Map<number, { method: string; params?: { id?: string } }>();
    const times = new Map<string, string>();
    let serverId = "";
    socket.onMessage(raw => {
      const request = JSON.parse(String(raw));
      requests.set(request.id, request);
      server.send(raw);
    });
    server.onMessage(raw => {
      const response = JSON.parse(String(raw));
      const request = requests.get(response.id);
      requests.delete(response.id);
      const method = request?.method;
      if (method === "server.info" && response.result) serverId = response.result.id;
      if (method === "agent.list" && response.result) {
        const agents = (response.result.agents as Agent[])
          .filter(a => /^Agent 0[0-7]$/.test(a.name))
          .sort((a, b) => a.name.localeCompare(b.name));
        const recentDays = [1, 2, 9, 10, 8, 7, 6, 3];
        for (const [i, agent] of agents.entries()) {
          agent.createdAt = new Date(Date.UTC(2026, 11, recentDays[i])).toISOString();
          agent.updatedAt = agent.createdAt;
          times.set(agent.id, agent.createdAt);
        }
        agents[1].parent = { serverId, agentId: agents[0].id };
        agents[2].parent = { serverId, agentId: agents[1].id };
        agents[3].parent = { serverId, agentId: agents[0].id };
        agents[2].status = "waiting";
        response.result.agents = agents;
      }
      if (method === "agent.history" && response.result && request?.params?.id) {
        const at = times.get(request.params.id);
        if (at) for (const item of response.result.items) item.at = at;
      }
      socket.send(JSON.stringify(response));
    });
  });
  await page.goto("/");
  await page.getByLabel("Server token").fill(readFileSync(`${testHome}/web-token`, "utf8"));
  await page.getByRole("button", { name: "Connect", exact: true }).click();

  const rows = page.locator("nav .agent");
  const names = (...indices: number[]) => indices.map(i => `Agent 0${i}`);
  await expect(rows.locator(".agent-name")).toHaveText(names(0, 3, 1, 2, 4, 5, 6));
  await expect(rows.filter({ hasText: "Agent 02" })).toHaveAttribute("data-depth", "2");
  await page.getByRole("button", { name: "Show 1 more chats", exact: true }).click();
  await expect(rows.locator(".agent-name")).toHaveText(names(0, 3, 1, 2, 4, 5, 6, 7));
  await page.getByRole("button", { name: "A-Z", exact: true }).click();
  await expect(rows.locator(".agent-name")).toHaveText(names(0, 1, 2, 3, 4, 5, 6, 7));
  await page.getByRole("button", { name: "Show recent chats", exact: true }).click();
  await expect(rows.locator(".agent-name")).toHaveText(names(0, 3, 1, 2, 4, 5, 6));
  await page.getByRole("button", { name: "Needs attention (1)", exact: true }).click();
  await expect(rows.locator(".agent-name")).toHaveText(names(0, 1, 2));
  await expect(rows.filter({ hasText: "Agent 02" })).toHaveAttribute("data-depth", "2");
  const project = page.getByRole("button", { name: "Toggle Test project", exact: true });
  await project.click();
  await expect(project.locator(".project-count")).toHaveText("1");
});
