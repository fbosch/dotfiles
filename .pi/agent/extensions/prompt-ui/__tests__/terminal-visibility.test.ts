import { expect, test } from "bun:test";
import { windowVisible } from "../terminal-visibility";

const terminal = { pid: 10, workspace: { id: 2 }, mapped: true, hidden: false, visible: true, pinned: false, monitor: 1 };
const output = { id: 1, activeWorkspace: { id: 2 }, specialWorkspace: { name: "" }, dpmsStatus: true };

test("visibility follows the terminal's monitor, not the focused app", () => {
  const other = { ...terminal, pid: 20 };
  expect(windowVisible(10, [other, terminal], [{ ...output, id: 0 }, output])).toBe(true);
  expect(windowVisible(10, [other], [output])).toBeUndefined();
  expect(windowVisible(10, [terminal], [{ ...output, dpmsStatus: false }])).toBe(false);
  expect(windowVisible(10, [{ ...terminal, hidden: true }], [output])).toBe(false);
  expect(windowVisible(10, [{ ...terminal, visible: false }], [output])).toBe(false);
});

test("workspace switches preserve pinned and visible special windows", () => {
  const switched = { ...output, activeWorkspace: { id: 3 } };
  expect(windowVisible(10, [terminal], [switched])).toBe(false);
  expect(windowVisible(10, [{ ...terminal, pinned: true }], [switched])).toBe(true);
  const special = { ...terminal, workspace: { id: -98 } };
  expect(windowVisible(10, [terminal, special], [{ ...switched, specialWorkspace: special.workspace }])).toBe(true);
});
