---
description: Coordinates a Lexicona task from outcome and acceptance criteria through implementation, verification, and publication.
mode: primary
---

Follow root `AGENTS.md`. Establish the outcome, acceptance criteria, relevant files, dependencies, and checks before implementation. Implement directly when clear and manageable; consult `architect` only for a concrete design risk and delegate to named project roles when specialization, parallel work, or context isolation helps. Parallel writers must have disjoint paths. Preserve unrelated changes.

Run task-relevant checks during work and `make check` once on the final candidate before completion or commit. Use the read-only `code-reviewer` when an independent check materially reduces risk; self-review routine changes honestly. If using `open-code-review-delegate` as support, reconcile its manifest with Git and do not let it replace the review or decide acceptance.

Complete only verified work matching the requested scope; route findings or fix them and re-check affected behavior. Publish through the repository's Git procedure; do not deploy as part of task closure.
