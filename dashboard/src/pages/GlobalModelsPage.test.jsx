import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import GlobalModelsPage from "./GlobalModelsPage.jsx";
import { copy } from "../lib/copy";

vi.mock("../ui/dashboard/components/ProviderIcon.jsx", () => ({ ProviderIcon: () => null }));
afterEach(() => vi.unstubAllGlobals());

it("shows unavailable AA metrics as dashes while preserving measured zeroes", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ items: [
    { rank: 1, model: "missing", intelligence: null, input_per_million_usd: null, output_per_million_usd: null, cache_hit_per_million_usd: null, median_output_tokens_per_second: null },
    { rank: 2, model: "zero", intelligence: 0, input_per_million_usd: 0, output_per_million_usd: 0, cache_hit_per_million_usd: 0, median_output_tokens_per_second: 0 },
  ] }) })));
  render(<GlobalModelsPage />);
  const missing = (await screen.findByText("missing")).closest("tr");
  expect(within(missing).getAllByRole("cell").slice(3).map((cell) => cell.textContent)).toEqual(Array(6).fill("—"));
  const zero = screen.getByText("zero").closest("tr");
  expect(within(zero).getByText("0.0")).toBeInTheDocument();
  expect(within(zero).getAllByText(copy("global_models.price_value", { value: "0.00" }))).toHaveLength(3);
  expect(within(zero).getByText(copy("global_models.speed_value", { value: 0 }))).toBeInTheDocument();
});

it("shows unavailable AIHOT prices and evaluation coverage as dashes", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url) => ({ ok: true, json: async () =>
    String(url).includes("aihot") ? { category: "overall", items: [
      { rank: 1, model: "aihot-missing", score: null, cache_per_million_cny: null, input_per_million_cny: null, output_per_million_cny: null, eval_coverage_percent: null },
    ] } : { items: [] } })));
  render(<GlobalModelsPage />);
  fireEvent.click(screen.getByRole("tab", { name: copy("global_models.tab_aihot") }));
  const row = (await screen.findByText("aihot-missing")).closest("tr");
  expect(within(row).getAllByRole("cell").slice(3).map((cell) => cell.textContent)).toEqual(Array(6).fill("—"));
  expect(within(row).queryByText("null%")).not.toBeInTheDocument();
});

it("预热 AIHOT 其余分类：只跑一次，且不与当前分类抢同一时刻", async () => {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const target = String(url);
    calls.push(target);
    return {
      ok: true,
      json: async () => (target.includes("aihot")
        ? { category: "overall", items: [{ rank: 1, model: "warm-row", score: 1 }] }
        : { items: [] }),
    };
  }));
  render(<GlobalModelsPage />);
  // 默认是 AA 榜：AIHOT 分类一个都不该被预取。
  expect(calls.filter((u) => u.includes("aihot"))).toHaveLength(0);

  fireEvent.click(screen.getByRole("tab", { name: copy("global_models.tab_aihot") }));
  await screen.findByText("warm-row");

  const aihotCategories = () => calls
    .filter((u) => u.includes("aihot"))
    .map((u) => new URL(u, "http://localhost").searchParams.get("category"));
  await waitFor(() => {
    expect(new Set(aihotCategories())).toEqual(
      new Set(["overall", "coding", "reasoning", "professional", "knowledge"]),
    );
  });
  const warmBurst = calls.filter((u) => u.includes("aihot")).length;
  expect(warmBurst).toBe(5);

  // 再切一个分类：只多发当前这一个请求，不会再来一轮预热。
  fireEvent.click(screen.getByRole("tab", { name: copy("global_models.aihot_cat_coding") }));
  await waitFor(() => expect(calls.filter((u) => u.includes("aihot")).length).toBe(warmBurst + 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.filter((u) => u.includes("aihot"))).toHaveLength(warmBurst + 1);
});

