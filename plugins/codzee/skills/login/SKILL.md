---
name: login
description: Sign in to Codzee (opens the browser). Only when the user asks for it.
---

1. Call the Codzee `sign_in` tool. It opens the Codzee sign-in page in the browser.
2. Tell the user, in two short lines: open the `url` (the browser should already be on it),
   check the page shows the code **`user_code`**, and click **Connect**.
   The code expires in `expires_in_minutes` minutes.
   Add the `warning` line as it is: never share this code or link with anyone.
3. Then call `wait_for_sign_in` right away. Don't wait for the user to reply.
   If it returns `status: "waiting"`, call it again, until it signs in or reports an error.
4. When signed in, confirm the workspace and login, and show `reviews_left`.
   Never show or repeat the sign-in token.

If a tool reports an error, show it and stop.
