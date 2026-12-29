# License and Provenance Statement

## Task Identification

| Field | Value |
| --- | --- |
| Task ID | `{{TASK_ID}}` |
| Track / Category | `{{TASK_TRACK}}` |
| Repository | `{{REPO_NAME}}` |
| Delivery Date (UTC) | `{{DELIVERY_DATE}}` |
| Contributor | `{{AUTHOR_HANDLE}}` |

## Originality and Provenance

All task specifications, starting workspace scaffolds, reference solutions, verifiers, rubrics, blocking criteria, milestone graphs, synthetic datasets, and audit scripts in this repository were authored clean-room by the contributor specifically for this task delivery.

This delivery was not created by stripping implementations from an existing third-party repository or re-packaging confidential employer, client, or proprietary source code. All sample records, identifiers, logs, and fixture data are synthetic and generated solely for deterministic testing and evaluation.

## License Grant and AI Training / Evaluation Rights

All original materials in this repository are licensed under the MIT License (full text below).

In addition to the permissions in the MIT License, the contributor grants the commissioning party, the platform, and their designated licensees a perpetual, irrevocable, worldwide, non-exclusive, royalty-free, transferable, and sublicensable license to use, copy, store, distribute, publicly display, modify, adapt, translate, reformat, and create derivative works from all original materials in this repository for:

- Training, pre-training, post-training, fine-tuning, reinforcement learning, and distillation of artificial intelligence and machine learning models.
- Automated and human benchmark evaluation, scoring, calibration, and safety or anti-cheat auditing.
- Redaction, re-packaging, synthetic augmentation, and incorporation into internal or commercial benchmark datasets.

## Data Hygiene and Compliance Attestation

Before delivery, the repository was scanned with automated license, secret, and PII checks. The contributor attests that this repository contains:

- No real production data, customer records, or internal corporate logs.
- No live credentials, API tokens, cloud access keys, GitHub personal access tokens, or private cryptographic keys.
- No real personal identifying information (including real phone numbers, national ID numbers, physical addresses, or private emails).
- No unauthorized third-party proprietary code, paid assets without redistribution rights, or copyleft dependencies (GPL, AGPL, SSPL, or unknown copyleft).

## Third-Party Dependencies and Assets

All external packages and open-source assets used in this repository are permissive and documented below. See `audit/spdx_inventory.json` for the machine-readable inventory.

| Component | Version | Ecosystem | SPDX License | Source URL | Usage Scope |
| --- | --- | --- | --- | --- | --- |
| `{{DEP_NAME}}` | `{{DEP_VERSION}}` | `{{DEP_ECOSYSTEM}}` | `{{DEP_SPDX}}` | `{{DEP_URL}}` | `{{DEP_SCOPE}}` |

## Verification Artifacts

- `compliance_scan.txt`: automated license policy, secret regex, and PII scan summary.
- `audit/spdx_inventory.json`: structured SPDX dependency inventory across detected ecosystems.
- `audit/SHA256SUMS`: deterministic SHA-256 integrity manifest covering repository files.
- `audit/rubric_report.json`: deterministic rubric and blocking criteria evaluation output (when applicable).
- `milestones/DAG.json` and `milestones/trace.jsonl`: milestone dependency graph and execution telemetry (when applicable).

## MIT License

Copyright (c) {{YEAR}} {{COPYRIGHT_HOLDER}}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
