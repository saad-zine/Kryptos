import assert from "node:assert/strict";
import test from "node:test";
import { markdownToText } from "./docling.ts";

test("removes Docling image placeholders and markdown image syntax", () => {
  assert.equal(markdownToText("[Image 1]\nHello"), "Hello");
  assert.equal(markdownToText("Image 1\nHello"), "Hello");
  assert.equal(markdownToText("![Image 1](photo.png)\nHello"), "Hello");
  assert.equal(markdownToText("Hello ![Image 2](x.png) world"), "Hello  world");
});

test("keeps ordinary words that merely mention images", () => {
  assert.equal(markdownToText("The image below is missing"), "The image below is missing");
  assert.equal(markdownToText("[Image 1] and [Image 2]"), "and");
});
