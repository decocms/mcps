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

  test("recoloring edits the reference Still in this product's color only", () => {
    const prompt = buildPrompt({
      ...args,
      request: " ",
      recolor: true,
      facts: { color: "vermelho", shape: "nó central", fabric: "liso" },
    });
    expect(prompt).toContain(
      "Reference image 1: an approved product photo of ANOTHER swim top",
    );
    expect(prompt).toContain("- COLOR: vermelho\n- FABRIC: liso");
    expect(prompt).not.toContain("nó central");
    expect(prompt).toContain("only the color and print change");
    expect(prompt).not.toContain("{{");
  });
});
