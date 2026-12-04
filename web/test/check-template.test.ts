import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// Run as a subprocess: compile-client.test.ts replaces src/typst-compiler with a fake through mock.module, which is process-wide, and this check exists to run the real one.
function check(templatePath: string) {
  const run = Bun.spawnSync(["bun", "scripts/check-template.ts", templatePath], { cwd: join(import.meta.dir, "..") });
  return { exitCode: run.exitCode, output: run.stdout.toString() };
}

// Each run starts a 28 MB WASM compiler and may wait on the network for the images in example.md; the default 5 s is under that.
const SUBPROCESS_TIMEOUT_MS = 60_000;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "check-template-"));
  writeFileSync(join(dir, "good.typ"), "#let conf(title: none, doc) = {\n  set text(size: 11pt)\n  doc\n}\n");
  writeFileSync(join(dir, "broken.typ"), "#let conf(title: none, doc) = {\n  let pair = (1, 2\n  doc\n}\n");
});
afterAll(() => rmSync(dir, { recursive: true }));

describe("check:template", () => {
  it("exits 0 for a template the site's compiler accepts", () => {
    const { exitCode, output } = check(join(dir, "good.typ"));
    expect(output).toContain("ok    no frontmatter");
    expect(exitCode).toBe(0);
  }, SUBPROCESS_TIMEOUT_MS);

  it("exits 1 with the compiler's own diagnostic for a template it refuses", () => {
    const { exitCode, output } = check(join(dir, "broken.typ"));
    expect(output).toContain("FAIL  no frontmatter: unclosed delimiter");
    expect(exitCode).toBe(1);
  }, SUBPROCESS_TIMEOUT_MS);
});
