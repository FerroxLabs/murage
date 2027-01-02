# When an engine needs sign-in

Choose an available option on the card. **Use instantly with Flux Router** switches to Fuigo on Flux Auto and uses your Flux credit. On your computer, connect Flux first if needed. You can also use an available subscription or add a supported API key. A Cloud home shows only the options it can open.

If Codex asks you to sign in, your question stays in the chat. After signing in, check the engine and account, then press **Send again**. This applies even if you sign back in to the same subscription. In a room, send the question again from the message box.

A chat card can send its own waiting message once, for up to 30 minutes. If a routine stops or a message needs sign-in again after a retry, you can still switch to Flux or sign in with your subscription. Neither action runs the routine or sends the message again. The same applies to older cards, cards from before the update and turns where the engine already did work. If you send a newer message, the earlier card can no longer send either message. Check the conversation before sending again.

In Inbox, **Use instantly with Flux Router** can send a waiting message once under the same conditions when the row names a chat. On a bot’s default row it only switches engines. Open the chat to send the message. Changing a bot’s default keeps separate chat choices. Picking a model in a chat changes only that chat.

If you close an account switch in Settings and the previous account still works, waiting messages stay in their chats. Press **Send again** in the chat you want to use.

Choose **Check again** after signing in. If Murage could not check, try again. A missing command needs installation. If the command is present but fails to start, repair it. On Linux without a browser, follow the sign-in window instructions.

Some engines can list models or find local files before you sign in. Murage shows their sign-in as **not checked**. You can still select a model. A real reply during sign-in confirms the login. For other engines, Murage sends a waiting message automatically only when it can confirm the same subscription. If it can’t tell who pays, the message stays in the chat until you press **Send again**. Cancelling leaves the message in the chat. If the card says the message wasn’t sent again, use the message box to send it.

For an OpenAI-compatible connection without a key, only local models are offered.

## When a check cannot confirm an engine

If Codex does not answer its version check, choose **Check again**. If a custom provider refuses a Codex request, check that provider’s API key and retry the message. Signing in to ChatGPT does not retry it.

Fuigo and Muse Code can still use a saved login while its status is unverified. On Windows, Grok checks the login selected by `GROK_AUTH_PATH` when you set it.

For MiniMax, keep the key and server address together in the same account settings. After changing accounts, check the selected model before retrying. The US server does not offer M4 or M4 Highspeed in Murage.

After an install, the card follows the new engine status. A program that cannot start offers repair. If a new install is still missing, restart Murage so it can pick up changes to the program search path.

Antigravity opens its own sign-in window. Its version alone cannot confirm a login. You can still select it and try a message. The Models page leaves out the all-clear when an engine needs repair or its sign-in is still being checked. Fuigo’s setup link opens the Flux Router key field in Models.

## Manage a sign-in on this computer

Open Settings → Engines. When Murage can check the current account, it shows the account name. Choose **Sign out** and confirm to end that engine’s local sign-in. Finish work on that engine first. If the account changes before confirmation, check the account now shown and try again. When Murage can’t verify the account, follow the sign-out instructions in the engine row. If the engine works with a key, the row says so and shows no account and no **Sign out**. Remove the key where you added it to use a signed-in account.

You have up to 25 minutes to sign in. Use the new code if Murage replaces an expired ChatGPT or Grok device code. If you cancel sign-in in Settings, waiting messages stay in their chats until you choose to send them again.
