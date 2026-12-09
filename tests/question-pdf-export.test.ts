import { unzipSync } from "fflate";
import { eq } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  token: "",
  renderQuestionPdfs: vi.fn(),
  renderPrintPdfs: vi.fn(),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "rc_session" && mocks.token ? { value: mocks.token } : undefined,
  }),
}));
vi.mock("@/lib/question-pdf-renderer", () => ({
  renderQuestionPdfs: mocks.renderQuestionPdfs,
  renderPrintPdfs: mocks.renderPrintPdfs,
}));

import { POST } from "@/app/api/export/questions/route";
import { GET as exportAttemptPdf } from "@/app/api/attempts/[id]/export/pdf/route";
import AttemptReportPrintPage from "@/app/attempt/[id]/report/print/page";
import QuestionSetPrintPage from "@/app/question-sets/[id]/print/page";
import { db } from "@/db";
import { attempts, questionSets, users } from "@/db/schema";
import { createAccountSession, registerAccount } from "@/lib/accounts";
import { attemptReportTitle } from "@/lib/attempt-report-title";
import { serializeBundle } from "@/lib/code-bundle";
import { writeEncryptedFile } from "@/lib/data-encryption";
import { manuscriptPath } from "@/lib/manuscripts";
import { preparePrintCode } from "@/lib/print-code-excerpts";
import { questionPdfFilenames } from "@/lib/question-pdf-filenames";

describe("print comment stripping", () => {
  it.each([
    ["parser.ml", [
      '(* Hint: outer (* nested *) and "*)" and {tag|*)|tag}',
      "   Still a hint *)",
      'let marker = "(* literal *)" (* Hide inline hint *)',
      "let raw = {tag|literal |other} (* still literal *)",
      "|tag}",
    ], [
      { number: 3, text: 'let marker = "(* literal *)"' },
      { number: 4, text: "let raw = {tag|literal |other} (* still literal *)" },
      { number: 5, text: "|tag}" },
    ]],
    ["parser.mli", ["(** Hide documentation *)", "val parse : string -> int"], [
      { number: 2, text: "val parse : string -> int" },
    ]],
    ["parser.rs", [
      "/* Hide outer /* nested */ and remaining */",
      'let marker = r#"/* literal */"#; // Hide inline hint',
    ], [{ number: 2, text: 'let marker = r#"/* literal */"#;' }]],
    ["Parser.java", ["// Hide hint", 'String marker = "/* literal */"; /* Hide inline hint */'], [
      { number: 2, text: 'String marker = "/* literal */";' },
    ]],
    ["parser.c", ["/* Hide hint */", 'const char *s = "// literal"; // Hide inline hint'], [
      { number: 2, text: 'const char *s = "// literal";' },
    ]],
    ["parser.hxx", ["// Hide hint", 'auto s = R"(/* literal */)"; /* Hide inline hint */'], [
      { number: 2, text: 'auto s = R"(/* literal */)";' },
    ]],
    ["Parser.scala", ["/* Hide outer /* nested */ and remaining */", 'val s = "// literal" // Hide inline hint'], [
      { number: 2, text: 'val s = "// literal"' },
    ]],
    ["Parser.hs", ["{- Hide outer {- nested -} and remaining -}", 's = "-- literal" -- Hide inline hint'], [
      { number: 2, text: 's = "-- literal"' },
    ]],
    ["Parser.sml", ['(* Hide outer (* nested *) and remaining *)', 'val s = "(* literal *)" (* Hide inline hint *)'], [
      { number: 2, text: 'val s = "(* literal *)"' },
    ]],
    ["Parser.fs", ["(* Hide outer (* nested *) and remaining *)", 'let s = "// literal" // Hide inline hint'], [
      { number: 2, text: 'let s = "// literal"' },
    ]],
    ["parser.ll", ["; Hide hint", "ret i32 0 ; Hide inline hint"], [
      { number: 2, text: "ret i32 0" },
    ]],
    ["parser.wat", ["(; Hide outer (; nested ;) and remaining ;)", "(i32.const 0) ;; Hide inline hint"], [
      { number: 2, text: "(i32.const 0)" },
    ]],
  ] as const)("preserves code and original line numbers in %s", (path, source, lines) => {
    const location = { path, startLine: 1, endLine: source.length };
    const result = preparePrintCode([{
      id: "q1",
      blockId: "compiler",
      type: "free_response",
      prompt: "Explain the code.",
      sourceLocation: location,
      rubric: { summary: "Explain the code.", criteria: [] },
    }], {
      version: 1,
      name: "Compiler",
      source: { kind: "zip" },
      files: [{ path, text: source.join("\n") + "\n" }],
      skipped: [],
      redactions: 0,
    });
    expect(result.q1).toEqual({ excerpts: [{ ...location, lines }], unavailable: false });
  });
});

describe("question PDF export", () => {
  const batchName = "AllQuestionsMattsCourseThird20";
  const testTitle = "f48e8a5f-d07a-4d5a-b1fc-4e57aabbba00";
  let adminToken: string;
  let unverifiedToken: string;

  beforeAll(async () => {
    const owner = await registerAccount({ username: "pdf-owner", password: "some pdf password" });
    const other = await registerAccount({ username: "pdf-other", password: "some pdf password" });
    db.update(users).set({ verifiedEmail: "pdf-owner@example.com", mfaSecret: "test-factor" })
      .where(eq(users.id, owner.id)).run();
    adminToken = await createAccountSession(owner.id, { mfaVerified: true });
    unverifiedToken = await createAccountSession(owner.id);
    const fixture = {
      name: `${batchName} — ${testTitle}`,
      contributions: "",
      modelId: "test",
      pdfEngine: "test",
      configJson: "{}",
      questionsJson: JSON.stringify([{
        id: "q1",
        type: "multiple_choice",
        prompt: "Example",
        options: [{ id: "a", label: "First option" }],
        correctOptionId: "a",
        rationale: "The first option is correct.",
      }]),
      createdAt: new Date().toISOString(),
    };
    db.insert(questionSets).values([
      { ...fixture, id: "own-1", ownerUserId: owner.id, paperName: "Étude.v2.PDF" },
      { ...fixture, id: "own-2", ownerUserId: owner.id, paperName: "Étude.v2.pdf" },
      { ...fixture, id: "other", ownerUserId: other.id, paperName: "Other.pdf" },
      {
        ...fixture,
        id: "own-code",
        ownerUserId: owner.id,
        paperName: "Compiler",
        materialKind: "code",
        questionsJson: JSON.stringify([
          {
            id: "code-1",
            type: "free_response",
            prompt: "Trace the return value.",
            sourceLocation: { path: "src/main.l1", startLine: 2, endLine: 5 },
            supportingSourceLocations: [{ path: "src/helper.py", startLine: 1, endLine: 2 }, null],
            rubric: { summary: "Compare both functions.", criteria: [] },
          },
          {
            id: "code-2",
            type: "free_response",
            prompt: "Explain why the literal matters.",
            sourceLocation: { path: "src/helper.py", startLine: 1, endLine: 2 },
            rubric: { summary: "Explain the value.", criteria: [] },
          },
          {
            id: "code-3",
            type: "free_response",
            prompt: "Explain the configuration.",
            sourceLocation: { path: "src/config.custom", startLine: 1, endLine: 1 },
            rubric: { summary: "Explain the config.", criteria: [] },
          },
          {
            id: "code-4",
            type: "free_response",
            prompt: "Compare the two backends.",
            sourceLocation: { path: "compiler/lab1/x86.ml", startLine: 1, endLine: 2 },
            supportingSourceLocations: [{ path: "compiler/lab1/x86.rs", startLine: 1, endLine: 2 }],
            rubric: { summary: "Compare the implementations.", criteria: [] },
          },
        ]),
      },
    ]).run();
    const snapshot = manuscriptPath("own-code", "code");
    mkdirSync(dirname(snapshot), { recursive: true });
    writeEncryptedFile(snapshot, serializeBundle({
      version: 1,
      name: "Compiler",
      source: { kind: "zip" },
      files: [
        {
          path: "src/main.l1",
          text: "/* Hide outer\r\n   /* Hide nested */\r\n   Hide remaining */\r\nint main() {\r\n    return 7; // Hide answer hint\r\n}\r\n",
        },
        {
          path: "src/helper.py",
          text: 'def label():\n    return "<tag> # literal &amp;" # Hide Python hint\n',
        },
        { path: "src/config.custom", text: "Unknown grammar source" },
        { path: "compiler/lab1/x86.ml", text: "(* Hide OCaml hint *)\nlet allocate code = code\n" },
        { path: "compiler/lab1/x86.rs", text: "// Hide Rust hint\nfn allocate(code: Code) -> Code { code }\n" },
      ],
      skipped: [],
      redactions: 0,
    }), "manuscript");
    db.insert(attempts).values([
      { id: "own-report", questionSetId: "own-1", status: "graded", gradingJson: "{}", questionOrderJson: '["q1"]', createdAt: fixture.createdAt },
      { id: "other-report", questionSetId: "other", status: "graded", gradingJson: "{}", questionOrderJson: '["q1"]', createdAt: fixture.createdAt },
      { id: "ungraded-report", questionSetId: "own-1", status: "submitted", questionOrderJson: '["q1"]', createdAt: fixture.createdAt },
    ]).run();
  });

  beforeEach(() => {
    mocks.token = adminToken;
    mocks.renderQuestionPdfs.mockReset();
    mocks.renderPrintPdfs.mockReset();
    mocks.renderQuestionPdfs.mockImplementation(async (ids: string[]) =>
      ids.map((id) => new TextEncoder().encode("%PDF- " + id)),
    );
  });

  function request(body: unknown) {
    return new Request("http://localhost/api/export/questions", {
      method: "POST",
      headers: { host: "localhost", origin: "http://localhost" },
      body: JSON.stringify(body),
    });
  }

  it("only renders a PDF for an existing graded report owned by the requester", async () => {
    const download = (id: string) => exportAttemptPdf(new Request(`http://localhost/api/attempts/${id}/export/pdf`), {
      params: Promise.resolve({ id }),
    });
    expect((await download("other-report")).status).toBe(404);
    expect((await download("ungraded-report")).status).toBe(409);
    expect(mocks.renderPrintPdfs).not.toHaveBeenCalled();

    mocks.renderPrintPdfs.mockResolvedValue([new TextEncoder().encode("%PDF-report")]);
    const response = await download("own-report");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain(`filename*=UTF-8''${testTitle}_report.pdf`);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.text()).toBe("%PDF-report");
    expect(mocks.renderPrintPdfs).toHaveBeenCalledWith(
      ["/attempt/own-report/report/print"], ".attempt-print-report .neutral-result",
      "rc_session=" + adminToken, expect.any(AbortSignal),
    );
  });

  it("uses the same test title in the printed report as in the download name", async () => {
    const page = await AttemptReportPrintPage({ params: Promise.resolve({ id: "own-report" }) });
    const html = renderToStaticMarkup(page);
    expect(html).toContain(`<h1>${testTitle}</h1>`);
    expect(html).not.toContain(batchName);
    const source = { paperName: "Étude.v2.PDF", materialKind: "pdf" };
    expect(attemptReportTitle({ ...source, name: "Midterm review" })).toBe("Midterm review");
    expect(attemptReportTitle({ ...source, name: null })).toBe("Étude.v2");
  });

  it("deduplicates IDs and exports a named student PDF per set", async () => {
    const response = await POST(request({ format: "zip", ids: ["own-1", "own-1", "own-2"] }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(Object.keys(entries)).toEqual(["Étude.v2_questions.pdf", "Étude.v2 (2)_questions.pdf"]);
    expect(new TextDecoder().decode(entries["Étude.v2 (2)_questions.pdf"])).toBe("%PDF- own-2");
    expect(mocks.renderQuestionPdfs).toHaveBeenCalledWith(
      ["own-1", "own-2"], false, "rc_session=" + adminToken, expect.any(AbortSignal),
    );
  });

  it("uses the source filename for an individual answer key", async () => {
    const response = await POST(request({ format: "pdf", ids: ["own-1"], withKey: true }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("%C3%89tude.v2_answer_key.pdf");
    expect(mocks.renderQuestionPdfs).toHaveBeenCalledWith(
      ["own-1"], true, "rc_session=" + adminToken, expect.any(AbortSignal),
    );
  });

  it("prints the source filename stem as the title on student and keyed copies", async () => {
    for (const key of [undefined, "1"]) {
      const page = await QuestionSetPrintPage({
        params: Promise.resolve({ id: "own-1" }),
        searchParams: Promise.resolve({ key }),
      });
      const html = renderToStaticMarkup(page);
      expect(html).toContain("<h1>Étude.v2</h1>");
      expect(html).not.toContain(batchName);
      expect(html).not.toContain("print-code");
    }
  });

  it("prints saved excerpts in order with comments removed and flags unavailable source", async () => {
    const print = async (key?: string) => renderToStaticMarkup(await QuestionSetPrintPage({
      params: Promise.resolve({ id: "own-code" }),
      searchParams: Promise.resolve({ key }),
    }));
    const html = await print();
    const [first, second, third, fourth] = html.split('<article class="print-question').slice(1);
    expect(first).toMatch(/Trace the return value\.[\s\S]*src\/main\.l1[\s\S]*src\/helper\.py[\s\S]*print-extended-answer/);
    expect(first).toContain("<th>Answer for question 1</th>");
    expect(first.match(/<tr><td><\/td><\/tr>/g)).toHaveLength(31);
    expect(first).toContain('<td class="print-code-line-number">5</td><td><code>    return 7;</code>');
    expect(first).toContain("&lt;tag&gt; # literal &amp;amp;");
    expect(html).not.toContain("Hide ");
    expect(first).toContain("Some source code for this question is unavailable.");
    expect(second).toContain("src/helper.py");
    expect(second).not.toContain("print-code-note");
    expect(third).toContain("Some source code for this question is unavailable.");
    expect(third).not.toContain("Unknown grammar source");
    expect(third).toContain("print-extended-answer");
    expect(fourth).toMatch(/compiler\/lab1\/x86\.ml[\s\S]*let allocate code = code[\s\S]*compiler\/lab1\/x86\.rs[\s\S]*fn allocate/);
    expect(fourth).not.toContain("print-code-note");
    const answerKey = await print("1");
    expect(answerKey).not.toContain("print-code");
    expect(answerKey).not.toContain("print-extended-answer");
  });

  it("rejects non-administrators and mixed-ownership exports before rendering", async () => {
    mocks.token = unverifiedToken;
    const selection = { format: "zip", ids: ["own-1", "other"] };
    expect((await POST(request(selection))).status).toBe(403);
    mocks.token = adminToken;
    expect((await POST(request(selection))).status).toBe(404);
    expect(mocks.renderQuestionPdfs).not.toHaveBeenCalled();
  });

  it("returns an error instead of a partial archive when rendering fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.renderQuestionPdfs.mockRejectedValueOnce(new Error("Internal renderer error"));
      const response = await POST(request({ format: "zip", ids: ["own-1", "own-2"] }));
      expect(response.status).toBe(500);
      expect(response.headers.has("content-disposition")).toBe(false);
      await expect(response.json()).resolves.toEqual({ error: "Unable to prepare the question PDFs." });
    } finally {
      log.mockRestore();
    }
  });

  it("sanitizes unsafe characters and preserves non-PDF source extensions", () => {
    expect(questionPdfFilenames([
      { materialKind: "pdf", paperName: "My study?.pdf" },
      { materialKind: "code", paperName: "owner/project.zip" },
    ], false)).toEqual(["My study__questions.pdf", "owner_project.zip_questions.pdf"]);
  });
});
