#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# One-command Harbor benchmark audit runner wrapping harbor_kit utilities.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${1:-.}"
shift || true

REPLAY_ARGS=()
BASE_REF_ARGS=()
LICENSE_EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --replay)
      REPLAY_ARGS=(--replay)
      shift
      ;;
    --base-ref)
      BASE_REF_ARGS=(--base-ref "${2:-}")
      shift 2
      ;;
    --strict-unknown)
      LICENSE_EXTRA_ARGS=(--strict-unknown)
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 <target_repo> [--replay] [--base-ref <ref>] [--strict-unknown]" >&2
      exit 2
      ;;
  esac
done

TARGET_ABS="$(cd "${TARGET_DIR}" && pwd)"
mkdir -p "${TARGET_ABS}/audit"

echo "=== [1/4] License, Secret, and PII Compliance Scan ==="
python3 "${SCRIPT_DIR}/check_licenses.py" "${TARGET_ABS}" \
  --spdx-out "${TARGET_ABS}/audit/spdx_inventory.json" \
  --report-out "${TARGET_ABS}/compliance_scan.txt" \
  "${LICENSE_EXTRA_ARGS[@]}"

if [[ -f "${TARGET_ABS}/milestones/DAG.json" ]]; then
  echo "=== [2/4] Milestone DAG, Checkpoints, and Trace Validation ==="
  python3 "${SCRIPT_DIR}/verify_milestones.py" "${TARGET_ABS}" \
    "${REPLAY_ARGS[@]}" \
    --report-out "${TARGET_ABS}/audit/milestones_report.json" >/dev/null
  echo "Milestones verification: PASS"
else
  echo "=== [2/4] Milestones: skipped (no milestones/DAG.json) ==="
fi

if [[ -f "${TARGET_ABS}/rubric.yaml" ]]; then
  echo "=== [3/4] Rubric and Blocking Criteria Grading ==="
  python3 "${SCRIPT_DIR}/rubric_engine.py" "${TARGET_ABS}" \
    "${BASE_REF_ARGS[@]}" \
    --report-out "${TARGET_ABS}/audit/rubric_report.json" >/dev/null
  echo "Rubric grading: PASS"
else
  echo "=== [3/4] Rubric: skipped (no rubric.yaml) ==="
fi

echo "=== [4/4] Deterministic SHA-256 Manifest Generate & Verify ==="
python3 "${SCRIPT_DIR}/sha256_manifest.py" generate "${TARGET_ABS}" \
  --manifest audit/SHA256SUMS >/dev/null
python3 "${SCRIPT_DIR}/sha256_manifest.py" verify "${TARGET_ABS}" \
  --manifest audit/SHA256SUMS >/dev/null
echo "SHA-256 manifest verification: PASS"
echo "ALL HARBOR AUDIT CHECKS PASSED for ${TARGET_ABS}"
