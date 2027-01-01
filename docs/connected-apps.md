# Connected apps

Open **Settings → Connected apps** to browse the saved app list without a key. Search by name or task, choose a category, or browse A to Z. **Needs you** shows accounts that need attention. If the saved list is old or missing, Murage tells you what it can show.

Apps connect only through Flux Router.

## Set up

1. Choose **Connect Flux Router** and sign in or paste your Flux Router key.
2. Open **Connected apps** and choose an app. Give each account a unique label such as `work` or `personal`, then finish the sign-in in your normal browser.
3. To add another account for the same app, choose **Add account** and give it its own label.

If Outlook says your work account needs administrator approval, press Copy and send the note to your Microsoft 365 administrator. Try connecting again after approval.

The Connected tab lists every account separately. **Disconnect** revokes only the account named on that row, and a new sign-in never silently replaces an existing connection. Each app is capped at five usable accounts.

## Routine decisions

A report uses the accounts selected when it starts. A later report for those accounts replaces unanswered suggestions. If an account couldn’t be read, new suggestions appear alongside the old ones. A check with nothing new leaves the Desk unchanged. Your saved choices and notes stay with the original wording, even if you switch accounts. Choose the original accounts again to see them.

**Follows your earlier decision** shows your earlier choice and note beside a new suggestion. The new suggestion has its own choice. Each new report for the routine marks pending drafts **Changed**, even if you selected different accounts or one couldn’t be read. Review and save a draft again before using **Go**. Go prepares drafts for review and never sends them.

## Morning brief

After setup, connecting Gmail or Google Calendar can start a daily brief at 08:00 in your time zone. If you already have a brief, it keeps its schedule. Press **Stop** in the Chief’s notice to pause future briefs, or open **Routines** to change the schedule. A brief uses your bot’s engine.

New repeating bot routines start with the previous report and default to a 30-minute run limit. Change the limit under **Advanced** or ask for no run limit in chat. Repeating the same request without a limit keeps the existing routine and its saved limit. File watches read locally and use the interval and end date to calculate the maximum checks shown before you confirm.

## If you used a key of your own before

Connected apps no longer use a key you saved yourself. Your saved value is kept, untouched, but nothing reads or sends it. Add your Flux Router key and connect your apps again from the Connected apps page.

## Running from source

A source build uses Flux Router the same way: save the Flux Router key in Models. There is no separate connected-apps key or environment variable.

## When tools are starting

On Fuigo, your bot waits for connected apps at the start of a reply or routine. If only some tools are available, Murage tells the bot which ones are missing. If the required tools are still starting when the startup wait ends, Murage can answer your message without them and names the tools it couldn’t use. If the session finishes starting with no required tools, Murage stops the reply and tells you what was missing. A browser that is still starting can join later. You don’t need to change any settings.
