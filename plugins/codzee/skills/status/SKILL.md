---
name: status
description: Show the Codzee account, editor reviews left this month, and settings.
---

Call the Codzee `status` tool with `path` = the absolute path of the current working directory. This does not use a review. Show briefly:
- Signed in as `login` to `workspace` (or that they are not signed in: use `$codzee:login`, needed only for Codzee reviews)
- `reviews_left` (for example "14 of 20 editor reviews left this month, resets 1 January")
- Review engine: `settings.engine`, and whether that's set for this repository, for all, or the default. If it is `auto`,
  add what it comes down to now (`settings.resolved_engine`) and why (`settings.engine_reason`)
- Automatic reviews: on/off (`settings.autoReview`), the same way
- Review on finish: on/off (`settings.reviewOnFinish`), the same way
