# greCAPTCHA template JSON

Use **Advanced → Saved templates** to export a saved question configuration as a
UTF-8 `.template.json` file. **Import JSON** saves a copy in your account. If a
test or template already uses its name, enter a different name to save the copy.

## Version 1

The document contains `format`, `version`, `name`, and `config`. Set `format` to
`"grecaptcha-test-template"` and `version` to `1`. The saved name can be up to 120
characters.

`config` contains the saved question configuration:

| Field | Value |
| --- | --- |
| `modelId` | Model identifier. An empty string leaves it unset. |
| `endpoint` | Optional. `openrouter` or an institution endpoint ID the importing account can access. Omission uses OpenRouter. |
| `materialKind` | Optional. `pdf` or `code`. Omission uses PDF. |
| `pdfEngine` | `native`, `cloudflare-ai`, or `mistral-ocr`. |
| `overallTimeLimitSeconds` | An integer from 30 to 21600 seconds, or `null` for unlimited. |
| `randomize` | Boolean. |
| `gradingInstructions` | Optional text passed to the free-response grader. An empty string means no custom instructions. |
| `blocks` | Ordered array of up to 20 question cards. |

Every card has a unique `id`, a `type`, a researcher-facing `name` (which may be
empty), a `count` of selected questions, a `candidatePoolSize` at least as large
as `count`, a `prompt`, and a boolean `warmup`.

| `type` | Meaning of `prompt` | Additional fields |
| --- | --- | --- |
| `fill_blank` | Question generation instructions | `distractorsPerBlank`, an integer from 0 to 10 |
| `multiple_choice` | Question generation instructions | `optionsPerQuestion`, an integer from 2 to 10 |
| `free_response` | Question generation instructions | The rubric fields below |
| `fixed_free_response` | Exact question text, including line breaks | The rubric fields below. Both count fields are 1. |

For both free-response types, `rubricPrompt` is the author's model rubric
generation prompt. If `fixedRubric` is present and `modelWrittenRubric` is omitted
or `false`, the fixed rubric is active. Setting `modelWrittenRubric` to `true`
uses a model-written rubric and keeps any specified `fixedRubric` available to
switch back to. With no `fixedRubric`, the card uses a model-written rubric.

A fixed rubric has a `summary`, a rubric-wide `gradingNote`, ordered `levels`
with `label` and `percent`, and ordered `criteria`. Each criterion has a
`criterion` name, a `description`, its maximum `points`, and a `descriptions`
array in the same order as `levels`. Draft cards can contain unfinished rubric
text or blank fixed question text. They must pass the usual setup checks before
generation.

## Complete example

```json
{
  "format": "grecaptcha-test-template",
  "version": 1,
  "name": "Manuscript understanding",
  "config": {
    "modelId": "",
    "endpoint": "openrouter",
    "materialKind": "pdf",
    "pdfEngine": "native",
    "overallTimeLimitSeconds": 2700,
    "randomize": false,
    "gradingInstructions": "Accept equivalent explanations.\nUse the manuscript to verify claims.",
    "blocks": [
      {
        "id": "terms",
        "type": "fill_blank",
        "name": "Key terms",
        "count": 1,
        "candidatePoolSize": 2,
        "prompt": "Ask about a term the paper introduces.",
        "warmup": true,
        "distractorsPerBlank": 2
      },
      {
        "id": "results",
        "type": "multiple_choice",
        "name": "Results",
        "count": 1,
        "candidatePoolSize": 2,
        "prompt": "Ask which result the authors reported.",
        "warmup": false,
        "optionsPerQuestion": 4
      },
      {
        "id": "method",
        "type": "free_response",
        "name": "Method rationale",
        "count": 1,
        "candidatePoolSize": 2,
        "prompt": "Ask why the authors chose a method.",
        "warmup": false,
        "rubricPrompt": "Credit explanations that connect the choice to the study design.",
        "modelWrittenRubric": false,
        "fixedRubric": {
          "summary": "Name the design constraint and explain how it shaped the choice.",
          "gradingNote": "Accept any defensible constraint supported by the paper.",
          "levels": [
            { "label": "Full", "percent": 100 },
            { "label": "Partial", "percent": 50 },
            { "label": "None", "percent": 0 }
          ],
          "criteria": [
            {
              "criterion": "Design constraint",
              "description": "Identify the relevant constraint.",
              "points": 40,
              "descriptions": ["Specific and supported", "Plausible but vague", "Missing or incorrect"]
            },
            {
              "criterion": "Reasoning",
              "description": "Link the constraint to the method choice.",
              "points": 60,
              "descriptions": ["Clear causal link", "Partial causal link", "Missing or incorrect"]
            }
          ]
        }
      },
      {
        "id": "comparison",
        "type": "fixed_free_response",
        "name": "Controlled comparison",
        "count": 1,
        "candidatePoolSize": 1,
        "prompt": "What was held constant in the main comparison?\nExplain why one of those controls mattered.",
        "warmup": false,
        "rubricPrompt": "Allocate 40 points to identifying a control and 60 to explaining its purpose.",
        "modelWrittenRubric": true,
        "fixedRubric": {
          "summary": "Identify a control and explain its purpose.",
          "gradingNote": "",
          "levels": [
            { "label": "Full", "percent": 100 },
            { "label": "None", "percent": 0 }
          ],
          "criteria": [
            {
              "criterion": "Controlled comparison",
              "description": "Use the comparison described in the paper.",
              "points": 100,
              "descriptions": ["A correct control and explanation", "Missing or incorrect"]
            }
          ]
        }
      }
    ]
  }
}
```
