import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRef } from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

const disk = vi.hoisted(() => ({ open: vi.fn(), readFile: vi.fn(), uploadBytes: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: disk.open }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: disk.readFile }));
vi.mock("../../lib/upload", () => ({ uploadBytes: disk.uploadBytes, uploadProblem: String }));

import { MarkdownToolbar } from "./MarkdownToolbar";
import { setCurrentAccount } from "../../lib/currentAccount";

const pick = async (...paths: string[]) => {
  disk.open.mockImplementation(async () => { whileOpen(); return paths; });
  const textarea = createRef<HTMLTextAreaElement>();
  const setContent = vi.fn();
  render(<><textarea ref={textarea} defaultValue="" /><MarkdownToolbar textareaRef={textarea} setContent={setContent} /></>);
  fireEvent.click(screen.getByRole("button", { name: /image/i }));
  await waitFor(() => expect(setContent).toHaveBeenCalled());
  return setContent.mock.calls[0][0] as string;
};

/** What happens while the file picker is open. */
let whileOpen = () => {};

beforeEach(() => {
  whileOpen = () => {};
  setCurrentAccount("me");
  disk.readFile.mockReset().mockResolvedValue(new Uint8Array([1]));
  disk.uploadBytes.mockReset().mockImplementation(async (_b: unknown, name: string) => `https://m.example/${name.length}.png`);
});
afterEach(cleanup);

describe("pictures from the toolbar", () => {
  // Asked for each picture, the account would be the next one's from the moment of the switch.
  it("are all uploaded for the account that chose them", async () => {
    disk.uploadBytes.mockImplementationOnce(async () => { setCurrentAccount("other"); return "https://m.example/1.png"; });
    await pick("/p/a.png", "/p/b.png");
    expect(disk.uploadBytes.mock.calls.map((c) => [c[1], c[3]])).toEqual([["a.png", "me"], ["b.png", "me"]]);
  });

  it("are uploaded for the account that opened the picker, not the one signed in when it closes", async () => {
    whileOpen = () => setCurrentAccount("other");
    await pick("/p/a.png");
    expect(disk.uploadBytes.mock.calls.map((c) => c[3])).toEqual(["me"]);
  });

  it("keep a file's name from ending the picture's markdown early", async () => {
    expect(await pick("/p/a](https://evil.example)[b.png")).toContain("![evil.example) b.png](https://m.example/");
    cleanup();
    expect(await pick("/p/[one] two.png")).toContain("![ one  two.png](https://m.example/");
  });
});
