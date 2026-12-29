---
name: status
description: Show the Codzee account, editor reviews left this month, and settings.
---

Call the Codzee `status` tool with `path` = the absolute path of the current working directory. This does not use a review. Show briefly:
- Signed in as `login` to `workspace` (or that they are not signed in: use `$codzee:login`)
- `reviews_left` (for example "14 of 20 editor reviews left this month, resets 1 January")
- Automatic reviews: on/off (`settings.autoReview`), and whether that's set for this repository, for all, or the default
- Review on finish: on/off (`settings.reviewOnFinish`), the same way
