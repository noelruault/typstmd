// `bun run check:template <template.typ> [document.md]` compiles a template the way the deployed site does, and exits 1 when any compile fails.
// The `typst` CLI is not that check: it is whatever version is installed and it embeds fonts, while the site runs the pinned WASM compiler with only the faces the app loads.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import compilerPackage from "@myriaddreamin/typst-ts-web-compiler/package.json";
import { markdownToTypst } from "../src/pipeline";
import { getCompiler } from "../src/typst-compiler";
import { fetchImages, fetchPackages, scanImageUrls, scanPackageSpecs, WASM_URL } from "../src/resources";
import { EMOJI_FONT, FONT_URLS, LOCAL_FONT_FAMILIES, LOCAL_FONT_FILES, fontUrlsIn, namedFamilies, remoteFontUrls } from "../src/themes/index";

const WEB_ROOT = join(import.meta.dir, "..");
const WASM_FILE = join(WEB_ROOT, "node_modules/@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm");
const APP_ORIGIN = new URL(WASM_URL).origin;

export interface Document {
  name: string;
  markdown: string;
}

export interface CaseResult {
  name: string;
  error?: string;
  warnings: string[];
}

// withAppOrigin answers the requests the app makes to its own origin (the compiler module, the baseline fonts) from disk, so the app's real compiler wrapper runs unchanged outside a browser.
// Every other request (a CDN font, a Universe package, a remote image) goes to the network exactly as it does on the site.
async function withAppOrigin<T>(run: () => Promise<T>): Promise<T> {
  const networkFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== APP_ORIGIN) return networkFetch(input, init);
    const file = url.href === WASM_URL ? WASM_FILE : join(WEB_ROOT, decodeURIComponent(url.pathname));
    if (!existsSync(file)) return new Response(null, { status: 404 });
    return new Response(readFileSync(file), { headers: file === WASM_FILE ? { "content-type": "application/wasm" } : {} });
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = networkFetch;
  }
}

function fontWarnings(template: string): string[] {
  // A `// font-url:` line carries no family name, so a template with one may be loading any of the families it names.
  if (fontUrlsIn(template).length > 0) return [];
  return namedFamilies(template)
    .filter((family) => !LOCAL_FONT_FAMILIES.includes(family) && !(family in FONT_URLS))
    .map((family) => `font "${family}" is not one the site can load; it renders in a fallback face`);
}

async function compileCase(template: string, document: Document): Promise<CaseResult> {
  const images = await fetchImages(scanImageUrls(document.markdown));
  const assets = [...images.values()].filter((asset) => asset !== null);
  const paths = new Map([...images].flatMap(([url, asset]) => (asset ? [[url, asset.path] as const] : [])));

  const { typstSource, warnings, needsEmojiFont } = markdownToTypst(document.markdown, { templateOverride: template, assets: paths });
  const urls = LOCAL_FONT_FILES.map((file) => new URL(`./fonts/${file}`, WASM_URL).href).concat(remoteFontUrls(template));
  if (needsEmojiFont) urls.push(EMOJI_FONT.url);

  const result: CaseResult = { name: document.name, warnings: warnings.map((warning) => warning.message) };
  try {
    // The site's worker fetches packages by synchronous XHR, which exists only in a browser; prefetching them reaches the same registry by the app's other path.
    await fetchPackages(scanPackageSpecs(typstSource));
    const compiler = await getCompiler({ assets: [], urls }, "prefetch");
    compiler.mapAssets(assets);
    await compiler.compileVector(typstSource);
    await compiler.compile(typstSource);
  } catch (error) {
    result.error = (error instanceof Error ? error.message : String(error)).replaceAll("\n", "; ");
  }
  return result;
}

// checkTemplate compiles the template against every document with the site's compiler; a case with `error` set is one the site would refuse.
export async function checkTemplate(template: string, documents: Document[]): Promise<CaseResult[]> {
  return withAppOrigin(async () => {
    const results: CaseResult[] = [];
    for (const document of documents) results.push(await compileCase(template, document));
    return results;
  });
}

// plainTypstError covers the other half of the contract: the same file must compile untouched in upstream `typst`. Returns undefined when it does, or when no `typst` is installed.
function plainTypstError(templatePath: string): string | undefined {
  const fonts = ["--font-path", join(WEB_ROOT, "fonts")];
  const run = spawnSync("typst", ["compile", ...fonts, templatePath, "/dev/null", "--format", "pdf"], { encoding: "utf-8" });
  if (run.error) return undefined;
  return run.status === 0 ? undefined : run.stderr.split("\n").filter((line) => line.startsWith("error")).join("; ");
}

if (import.meta.main) {
  const [templatePath, documentPath] = process.argv.slice(2);
  if (!templatePath) {
    console.error("usage: bun run check:template <template.typ> [document.md]");
    process.exit(2);
  }
  const template = readFileSync(templatePath, "utf-8");
  const documents: Document[] = [
    { name: "test/example.md (every Markdown construct)", markdown: readFileSync(join(WEB_ROOT, "test/example.md"), "utf-8") },
    { name: "no frontmatter", markdown: "# Title\n\nA paragraph.\n" },
  ];
  if (documentPath) documents.unshift({ name: documentPath, markdown: readFileSync(documentPath, "utf-8") });

  console.log(`site compiler: typst-ts-web-compiler ${compilerPackage.version}`);
  let failed = false;
  for (const warning of fontWarnings(template)) console.log(`warn  ${warning}`);

  const plain = plainTypstError(templatePath);
  console.log(plain ? `FAIL  plain typst: ${plain}` : "ok    plain typst (template alone)");
  failed ||= plain !== undefined;

  for (const result of await checkTemplate(template, documents)) {
    console.log(result.error ? `FAIL  ${result.name}: ${result.error}` : `ok    ${result.name}`);
    for (const warning of result.warnings) console.log(`warn  ${result.name}: ${warning}`);
    failed ||= result.error !== undefined;
  }
  process.exit(failed ? 1 : 0);
}
