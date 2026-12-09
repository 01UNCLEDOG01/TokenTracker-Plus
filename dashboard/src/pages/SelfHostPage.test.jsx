import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copy, setCopyLocale } from "../lib/copy";
import { SelfHostPage } from "./SelfHostPage.jsx";

beforeEach(() => setCopyLocale("en"));
afterEach(cleanup);

it("explains Supabase self-hosting and links to deployment docs and supabase sources", () => {
  render(<MemoryRouter><SelfHostPage /></MemoryRouter>);
  expect(screen.getByRole("heading", { name: "Deploy your own backend on Supabase." })).toBeInTheDocument();
  expect(screen.getByText("Ready to self-host")).toBeInTheDocument();
  expect(screen.getByText(/One free Supabase project includes Postgres/)).toHaveTextContent(/private leaderboard work end to end/);
  expect(screen.getByText(/tokentracker init --base-url/)).toHaveTextContent(/switch instance in Desktop/);
  expect(screen.getByText(/private Supabase instance keeps its own isolated/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Supabase deploy guide" })).toHaveAttribute("href", "https://github.com/01UNCLEDOG01/TokenTracker-Plus/blob/main/docs/SUPABASE-DEPLOY.md");
  expect(screen.getByRole("link", { name: "Supabase functions & SQL" })).toHaveAttribute("href", "https://github.com/01UNCLEDOG01/TokenTracker-Plus/tree/main/supabase");
  expect(screen.getByRole("link", { name: "Back to Cloud status" })).toHaveAttribute("href", "/cloud");
});

it("opens the deployment guide at the top after following a link below the pricing fold",async()=>{
  render(<div data-testid="page-scroller"><MemoryRouter initialEntries={["/cloud"]}><Routes>
    <Route path="/cloud" element={<Link to="/self-host">{copy("cloud.self_host.cta")}</Link>} />
    <Route path="/self-host" element={<SelfHostPage />} />
  </Routes></MemoryRouter></div>);
  const scroller=screen.getByTestId("page-scroller");
  scroller.scrollTop=795;
  await act(async () => { await userEvent.click(screen.getByRole("link",{name:"Read deployment guidance"})); });
  expect(await screen.findByRole("heading",{name:"Deploy your own backend on Supabase."})).toBeInTheDocument();
  expect(scroller.scrollTop).toBe(0);
});
