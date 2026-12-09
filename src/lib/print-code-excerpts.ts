import "server-only";

import hljs from "highlight.js/lib/common";
import fsharp from "highlight.js/lib/languages/fsharp";
import haskell from "highlight.js/lib/languages/haskell";
import llvm from "highlight.js/lib/languages/llvm";
import scala from "highlight.js/lib/languages/scala";
import sml from "highlight.js/lib/languages/sml";

import type { CodeBundle } from "@/lib/code-bundle";
import type { SourceLocation, StoredQuestion } from "@/lib/quiz";

export type PrintCodeExcerpt = SourceLocation & {
  lines: { number: number; text: string }[];
};

export type PrintQuestionCode = {
  excerpts: PrintCodeExcerpt[];
  unavailable: boolean;
};

// Use explicit source grammars. For an unknown file type the exporter prints a note.
const LANGUAGES = new Map(Object.entries({
  bash: "bash", c: "c", cc: "cpp", cpp: "cpp", cs: "csharp", cxx: "cpp",
  cjs: "javascript", css: "css", cts: "typescript", fs: "fsharp", fsi: "fsharp",
  fsx: "fsharp", fun: "sml", go: "go", h: "c", hh: "cpp", hpp: "cpp",
  hs: "haskell", hxx: "cpp", java: "java", js: "javascript", json: "json",
  jsx: "javascript", kt: "kotlin", kts: "kotlin", l1: "grecaptcha-l1", ll: "llvm",
  lua: "lua", m: "objectivec", mjs: "javascript", ml: "grecaptcha-ocaml",
  mli: "grecaptcha-ocaml", mm: "objectivec", mts: "typescript", php: "php",
  py: "python", pyw: "python", r: "r", rb: "ruby", rs: "rust", scala: "scala",
  sc: "scala", sh: "bash", sig: "sml", sml: "sml", sql: "sql", swift: "swift",
  ts: "typescript", tsx: "typescript", wat: "wasm", yaml: "yaml", yml: "yaml",
}));

hljs.registerLanguage("fsharp", fsharp);
hljs.registerLanguage("haskell", haskell);
hljs.registerLanguage("llvm", llvm);
hljs.registerLanguage("scala", (hljs) => scala({
  ...hljs,
  C_BLOCK_COMMENT_MODE: hljs.COMMENT(/\/\*/, /\*\//, { contains: ["self"] }),
}));
hljs.registerLanguage("sml", sml);

hljs.registerLanguage("grecaptcha-l1", (hljs) => ({
  contains: [hljs.C_LINE_COMMENT_MODE, hljs.COMMENT(/\/\*/, /\*\//, { contains: ["self"] })],
}));

hljs.registerLanguage("grecaptcha-ocaml", (hljs) => {
  const string = hljs.inherit(hljs.QUOTE_STRING_MODE, { illegal: null });
  const quoted = hljs.END_SAME_AS_BEGIN({
    begin: /\{(?:%{1,2}[a-z_][\w'.]*[ \t]*)?([a-z_]*)\|/,
    end: /\|([a-z_]*)\}/,
  });
  const character = { match: /'(?:[^'\\\n]|\\(?:\d{3}|x[\da-fA-F]{2}|o[0-7]{3}|[^\n]))'/ };
  // OCaml recognizes string and character literals inside comments too.
  const literals = [string, quoted, character];
  const comment = hljs.COMMENT(/\(\*/, /\*\)/, { contains: ["self", ...literals] });
  return { contains: [...literals, comment] };
});

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'", "&#39;": "'",
};

function printableLines(path: string, text: string): (string | null)[] | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const language = name === "makefile" || name === "gnumakefile"
    ? "makefile"
    : LANGUAGES.get(name.slice(name.lastIndexOf(".") + 1));
  if (!language) return undefined;

  const source = text.replace(/\r\n?/g, "\n");
  const highlighted = hljs.highlight(source, { language, ignoreIllegals: false });
  if (highlighted.illegal || highlighted.errorRaised) return undefined;

  const stack: boolean[] = [];
  let cursor = 0;
  let commentDepth = 0;
  const chunks: string[] = [];
  // The highlighter emits only escaped source text and spans. The stack also tracks spans
  // nested inside comments, such as documentation tags and nested block comments.
  for (const match of highlighted.value.matchAll(/<span class="([^"]*)">|<\/span>|[^<]+/g)) {
    if (match[1] !== undefined) {
      const comment = match[1].split(" ").includes("hljs-comment");
      stack.push(comment);
      if (comment) commentDepth++;
    } else if (match[0] === "</span>") {
      if (!stack.length) return undefined;
      if (stack.pop()) commentDepth--;
    } else {
      const raw = match[0].replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (entity) => ENTITIES[entity]);
      if (!source.startsWith(raw, cursor)) return undefined;
      cursor += raw.length;
      // Spaces keep tokens on either side of an inline comment apart.
      chunks.push(commentDepth ? raw.replace(/[^\n]/g, " ") : raw);
    }
  }
  if (cursor !== source.length || stack.length) return undefined;
  const original = source.replace(/\n$/, "").split("\n");
  return chunks.join("").replace(/^#!(?!\[)[^\n]*/, "").replace(/\n$/, "").split("\n")
    .map((line, index) => line === original[index] ? line : line.trimEnd() || null);
}

export function preparePrintCode(
  questions: StoredQuestion[],
  bundle: CodeBundle | undefined,
): Record<string, PrintQuestionCode> {
  const files = new Map(bundle?.files.map((file) => [file.path, file.text]));
  const cache = new Map<string, (string | null)[] | undefined>();
  return Object.fromEntries(questions.map((question) => {
    const ranges = [question.sourceLocation, ...(question.supportingSourceLocations ?? [])];
    const excerpts: PrintCodeExcerpt[] = [];
    let unavailable = false;
    for (const range of ranges) {
      const text = range ? files.get(range.path) : undefined;
      if (!range || text === undefined) {
        unavailable = true;
        continue;
      }
      if (!cache.has(range.path)) {
        cache.set(range.path, printableLines(range.path, text));
      }
      const source = cache.get(range.path);
      const { startLine, endLine } = range;
      if (!source || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
        || startLine < 1 || endLine < startLine || endLine > source.length) {
        unavailable = true;
        continue;
      }
      const lines = source.slice(startLine - 1, endLine).flatMap((line, index) =>
        line === null ? [] : [{ number: startLine + index, text: line }],
      );
      if (lines.some((line) => line.text.trim())) excerpts.push({ ...range, lines });
      else unavailable = true;
    }
    return [question.id, { excerpts, unavailable }];
  }));
}
