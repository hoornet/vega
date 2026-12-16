import { it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const uploadImage = vi.hoisted(() => vi.fn(async () => "https://m.example/x.png"));
vi.mock("../../lib/upload", () => ({ uploadImage, uploadProblem: String }));

import { ImageField } from "./ImageField";
import { setCurrentAccount } from "../../lib/currentAccount";

// The picker stays open as long as someone looks for a picture.
it("uploads for the account that opened the picker, not the one signed in when it closes", async () => {
  setCurrentAccount("me");
  const onChange = vi.fn();
  const { container } = render(<ImageField label="Picture" value="" onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: "Upload" }));
  setCurrentAccount("other");
  const file = new File(["x"], "x.png", { type: "image/png" });
  fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("https://m.example/x.png"));
  expect(uploadImage.mock.calls).toEqual([[file, "me"]]);
});
