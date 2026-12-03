import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

beforeAll(() => {
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
  vi.stubGlobal("sessionStorage", { getItem: () => null });
});
afterAll(() => vi.unstubAllGlobals());

it.each([false, true])("shows the installation command only when published (%s)", async published => {
  const { InstallStep } = await import("./pages/connect");
  const client = new QueryClient();
  client.setQueryData(["release-installer"], published);
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(InstallStep)));
  expect(html.includes("安装包准备中")).toBe(!published);
  expect(html.includes("curl -fsSL https://tengen.atoma.one/install.sh | sh")).toBe(published);
  expect(html.includes("GitHub 备用下载")).toBe(published);
});
