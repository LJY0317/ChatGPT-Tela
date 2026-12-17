import { expect, test } from "bun:test";
import { ownedPointerPoint } from "./pointer-target";

// The live model menu stacks its views: the toggle keeps its place but is
// inert and covered. Pressing that place worked; pressing outside must not.
test("a covered menu toggle is pressed only inside its own menu and at its own place", () => {
  const cover = {}, outside = {};
  let hit: unknown = cover, left = 10;
  const target = { isConnected: true, getAttribute: () => null, closest: () => ({}), contains: () => false,
    getBoundingClientRect: () => ({ left, top: 10, width: 20, height: 20 }) };
  const menu = { contains: (node: unknown) => node === cover, querySelectorAll: () => [] };
  const document = { elementFromPoint: () => hit };
  const run = new Function("document", "location", "innerWidth", "innerHeight", "target", "recheck", "surface",
    `return (${ownedPointerPoint.toString()})(target, recheck, false, surface);`);
  const point = (recheck?: unknown, surface: unknown = menu) =>
    run(document, { href: "https://chatgpt.com/" }, 800, 600, target, recheck, surface);
  const first = point();
  expect(first).toMatchObject({ x: 20, y: 20 });
  expect(point(first)).toEqual(first);
  expect(() => point(undefined, null)).toThrow("unavailable");
  hit = outside;
  expect(() => point(first)).toThrow("occluded");
  hit = cover; left = 40;
  expect(() => point(first)).toThrow("changed");
});

test("picker hit accepts a container cover but refuses another model, effort tick or view toggle", () => {
  const child = {};
  const target = { isConnected: true, getAttribute: () => null, closest: () => null,
    contains: (node: unknown) => node === target || node === child,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 20, height: 20 }) };
  const modelChild = {}, tickChild = {}, toggleChild = {};
  const model = { contains: (node: unknown) => node === model || node === modelChild };
  const tick = { contains: (node: unknown) => node === tick || node === tickChild };
  const toggle = { contains: (node: unknown) => node === toggle || node === toggleChild };
  const slider = { closest: () => owner };
  // Even a data-selected wrapper around the slider is not another tick.
  const owner = {
    querySelectorAll: () => [sliderWrapper, tick],
    contains: (node: unknown) => node === owner || node === sliderWrapper || node === slider || tick.contains(node),
  };
  const sliderWrapper = { contains: (node: unknown) => node === sliderWrapper || node === slider || tick.contains(node) };
  const menu = {
    contains: (node: unknown) => node === menu || target.contains(node) || model.contains(node) || toggle.contains(node) || owner.contains(node),
    querySelectorAll: (selector: string) => selector.includes('role="slider"') ? [slider] : [target, model, toggle],
  };
  let hit: unknown = child;
  const document = { elementFromPoint: () => hit };
  const run = new Function("document", "location", "innerWidth", "innerHeight", "target", "recheck", "surface",
    `return (${ownedPointerPoint.toString()})(target, recheck, false, surface);`);
  const point = (recheck?: unknown) => run(document, { href: "https://chatgpt.com/" }, 800, 600, target, recheck, menu);
  const first = point();
  for (const cover of [menu, owner, sliderWrapper, slider, child]) {
    hit = cover;
    expect(point(first)).toEqual(first);
  }
  for (const competingAction of [modelChild, tickChild, toggleChild]) {
    hit = competingAction;
    expect(() => point()).toThrow("overlaps another picker action");
    expect(() => point(first)).toThrow("overlaps another picker action");
  }
});
