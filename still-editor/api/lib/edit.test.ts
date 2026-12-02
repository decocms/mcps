import { describe, expect, test } from "bun:test";
import { buildPrompt } from "./edit.ts";

describe("buildPrompt", () => {
  const args = {
    piece: "top" as const,
    request: "igual à referência",
    background: "white" as const,
  };

  test("without a reference Still, the model photos start at image 2", () => {
    const prompt = buildPrompt(args);
    expect(prompt).not.toContain("another garment");
    expect(prompt).toContain("Reference images 2 and later");
    expect(prompt).not.toContain("{{");
  });

  test("a reference Still is image 2 and the model photos move to 3", () => {
    const prompt = buildPrompt({ ...args, withExample: true });
    expect(prompt).toContain("Reference image 2: an approved product photo");
    expect(prompt).toContain("Reference images 3 and later");
    expect(prompt).not.toContain("{{");
  });
});
