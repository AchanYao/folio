import { expect, it } from "vitest";
import { isSharePath, pagePath, parsePagePath } from "../client/src/lib/page-route.js";

it.each([
  ["/", "overview"], ["/tasks", "board"], ["/templates", "templates"],
  ["/events", "events"], ["/schedules", "schedules"], ["/model-switch", "modelSwitch"], ["/hosts", "agents"],
  ["/settings", "settings"],
] as const)("round-trips %s and strips a single trailing slash", (pathname, view) => {
  expect(pagePath(view)).toBe(pathname);
  expect(parsePagePath(pathname)).toEqual({ view, taskId: null, pathname });
  if (pathname !== "/") expect(parsePagePath(`${pathname}/`)).toEqual({ view, taskId: null, pathname });
});

it("encodes the ID as a single segment, decoding only once", () => {
  const taskId = "案牍 ?#%2F";
  const pathname = "/tasks/%E6%A1%88%E7%89%8D%20%3F%23%252F";
  expect(pagePath("board", taskId)).toBe(pathname);
  expect(parsePagePath(`${pathname}/`)).toEqual({ view: "board", taskId, pathname });
  expect(parsePagePath("/tasks/%74sk_x")).toEqual({ view: "board", taskId: "tsk_x", pathname: "/tasks/%74sk_x" });
});

it.each(["//", "/unknown", "/hosts//", "/tasks//", "/tasks/a/b", "/tasks/a%2fb", "/tasks/%E0%A4%A", "/tasks/%GG"])("falls back for %s", (pathname) => {
  expect(parsePagePath(pathname)).toEqual({ view: "overview", taskId: null, pathname: "/" });
});

it("recognizes only the fragment share page, not a desk path and not a token in the path", () => {
  expect(isSharePath("/share")).toBe(true);
  expect(isSharePath("/share/")).toBe(true);
  expect(isSharePath("/share/token")).toBe(false);
  expect(isSharePath("/tasks")).toBe(false);
});
