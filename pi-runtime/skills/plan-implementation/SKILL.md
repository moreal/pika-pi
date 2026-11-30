---
name: plan-implementation
description: Plan verifiable outcomes and prerequisites across assigned projects.
---

Name an observable acceptance check for each project. If the request already gives an outcome, constraint, or acceptance criterion, carry it into that project's plan and make the smallest necessary addition.

Record a prerequisite only when the earlier project's result is needed to perform or verify the later task. Leave independent work available to run in parallel.

Before calling `plan_group`, check that every assigned project appears once and that the prerequisites form an acyclic graph. Submit the plan through `plan_group`.
