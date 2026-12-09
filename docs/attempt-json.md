# Portable test attempts

The v1 format is UTF-8 JSON. An attempt belongs to an existing generated question set. Use the question IDs from that set, which its owner can read from `GET /api/question-sets/{id}`. Regenerating a test produces different question IDs.

The envelope contains `format: "grecaptcha-test-attempt"`, `version: 1`, `status` (`ungraded` or `graded`), an optional `participantLabel` of up to 120 characters, and an `answers` array. Include each target question ID exactly once. The array order is the attempt order. Each import gets a fresh ID and creates no participant account assignment. A label is display text.

## Answers and grades

| Field | Meaning |
| --- | --- |
| `questionId` | ID of a question on the target set. |
| `disposition` | `answered`, `unanswered`, `skipped`, or `timed_out`. |
| `answer` | A typed answer for `answered`, or `null` for any other disposition. |
| `durationMs` | Optional recorded time spent on this question in whole milliseconds. |
| `firstInteractionMs` | Optional recorded time from the first visit to the first answer interaction in whole milliseconds. |
| `firstInteractionAt` | Optional ISO 8601 timestamp of the recorded first interaction, with a timezone. |
| `grade` | Required on every answer in a graded document. Omit on ungraded attempts. |

Multiple-choice answers use `{"type":"multiple_choice","optionId":"option-id"}`. Free-response answers use `{"type":"free_response","response":"Text with optional line breaks"}`. Fill-in-the-blank answers use `{"type":"fill_blank","selections":{"blank-id":"choice-id","another-blank":null}}`. Unfilled blanks can be omitted or set to `null`. Use a null answer if no blank was filled. Choice and blank IDs must belong to the particular question.

Every grade has a numeric `score` between 0 and 100. For objective questions, the score must agree with the test's answer key. Their report feedback is rebuilt from the target test. For free responses, include `feedback` and `criteria` when recorded. `criteria` contains one entry per rubric criterion, indexed from zero, with `criterionIndex`, `awarded`, `justification`, and `spans`. Each evidence span has a zero-based, inclusive `start` and exclusive `end` in UTF-16 code units of the exact response. Marks must respect each criterion's maximum and any allowed levels. Their sum, rounded to one decimal place, must match the score. Older grades can omit criterion detail. Unanswered questions score zero. Warm-up questions are excluded from the rebuilt overall score.

Free-response grades made with a revised folder rubric can include `folderRubricVersion`. On import, the version must exist for that question on the target test so the app can validate the marks against the applied rubric.

On import, `unanswered` is submitted under the usual skip rules, while explicit `skipped` and `timed_out` are preserved. An active online attempt exports as an ungraded snapshot of its saved answers and recorded timing. Scan imports omit timing.

## Ungraded example

```json
{
  "format": "grecaptcha-test-attempt",
  "version": 1,
  "status": "ungraded",
  "participantLabel": "Participant 012",
  "answers": [
    {
      "questionId": "question-choice",
      "answer": {"type": "multiple_choice", "optionId": "option-b"},
      "disposition": "answered",
      "durationMs": 12340,
      "firstInteractionMs": 715,
      "firstInteractionAt": "2026-11-23T15:04:05.715Z"
    },
    {
      "questionId": "question-fill",
      "answer": {"type": "fill_blank", "selections": {"blank-1": "word-a", "blank-2": null}},
      "disposition": "answered"
    },
    {
      "questionId": "question-response",
      "answer": {"type": "free_response", "response": "Keep the control fixed.\nCompare the outcomes across runs."},
      "disposition": "answered"
    },
    {"questionId": "question-skipped", "answer": null, "disposition": "skipped"},
    {"questionId": "question-timeout", "answer": null, "disposition": "timed_out"},
    {"questionId": "question-unanswered", "answer": null, "disposition": "unanswered"}
  ]
}
```

## Graded example

This example uses a two-blank item with one correct selection, and a one-criterion free-response rubric worth 100 points.

```json
{
  "format": "grecaptcha-test-attempt",
  "version": 1,
  "status": "graded",
  "participantLabel": "Participant 012",
  "answers": [
    {
      "questionId": "question-choice",
      "answer": {"type": "multiple_choice", "optionId": "option-b"},
      "disposition": "answered",
      "durationMs": 12340,
      "firstInteractionMs": 715,
      "firstInteractionAt": "2026-11-23T15:04:05.715Z",
      "grade": {"score": 100}
    },
    {
      "questionId": "question-fill",
      "answer": {"type": "fill_blank", "selections": {"blank-1": "word-a", "blank-2": null}},
      "disposition": "answered",
      "grade": {"score": 50}
    },
    {
      "questionId": "question-response",
      "answer": {"type": "free_response", "response": "Keep the control fixed.\nCompare the outcomes across runs."},
      "disposition": "answered",
      "grade": {
        "score": 75,
        "feedback": "The control is specified. Describe how you would compare the outcomes.",
        "criteria": [
          {
            "criterionIndex": 0,
            "awarded": 75,
            "justification": "Identifies the control and mentions repeated runs.",
            "spans": [{"start": 0, "end": 23}]
          }
        ]
      }
    },
    {"questionId": "question-skipped", "answer": null, "disposition": "skipped", "grade": {"score": 0}},
    {"questionId": "question-timeout", "answer": null, "disposition": "timed_out", "grade": {"score": 0}},
    {"questionId": "question-unanswered", "answer": null, "disposition": "skipped", "grade": {"score": 0}}
  ]
}
```

## HTTP API

Requests use an authenticated test-administrator session cookie. The test owner can access these routes. Supply the app origin in the `Origin` header for POST requests.

| Request | Body | Success |
| --- | --- | --- |
| `GET /api/attempts/{id}/export` | None | `200`, a JSON attachment containing the attempt document. |
| `POST /api/question-sets/{id}/attempt-imports` | The document with `Content-Type: application/json`. | `201 {"attemptId":"..."}`. |
| `POST /api/question-sets/{id}/attempt-imports` | Multipart form with one completed PDF in `file` and optional `participantLabel`. | `202 {"jobId":"..."}`. |
| `GET /api/jobs/{jobId}` | None | `200` with a `job` object containing `status` and, when available, `result` or `error`. |
| `POST /api/question-sets/{id}/attempt-imports/{jobId}/confirm` | `{"answers":[...]}` with all corrected ungraded answers and no timing. | `200 {"attemptId":"..."}`. Repeating confirmation returns the same attempt ID. |
| `POST /api/attempts/{id}/owner-grade` | None. | `202 {"jobId":"...","status":"queued"}` for a new grading job, or `200 {"result":{...}}` if already graded. |

A scan job has type `attempt_ocr`. A successful scan job returns either `result: {"attemptId":"..."}` or `result: {"review":{"document":{...},"issues":["..."]}}`. Review the draft document and send its corrected answer array to the confirmation endpoint. Missing questions, questionable matches, and illegible answers can be corrected or left blank. A scan that belongs to a different test fails without creating an attempt. A failed scan job reports the error and its PDF is cleaned up. Upload the corrected scan again to start over.

Grading jobs have type `grading`. Poll the job status until it is `completed` or `failed`. If grading fails, the imported attempt stays submitted and the explicit grading request can be repeated. Both scan transcription and grading use the test’s configured model and endpoint and the owner’s saved credential. Scan processing requires native PDF input.
