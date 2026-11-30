import { test } from "node:test";
import assert from "node:assert/strict";
import { splitReplyTitle } from "../src/reply-title.ts";

const id = "agent-1";
const marker = "[CASM-TITLE agent-1]";

test("a valid trailing title line is taken out of the reply", () => {
  assert.deepEqual(splitReplyTitle(id, `Done.\n\n${marker} Integracja Cursora z CASM`), { text: "Done.", title: "Integracja Cursora z CASM" });
});

test("a rejected title leaves the reply exactly as written", () => {
  for (const text of [
    `Done.\n${marker} Too short`,
    `Done.\n${marker} One two three four five six seven`,
    `Done.\n${marker} Integracja Cursora z CASM\nMore text after the marker`,
  ]) assert.deepEqual(splitReplyTitle(id, text), { text });
  assert.deepEqual(splitReplyTitle(id, "No marker here"), { text: "No marker here" });
});
